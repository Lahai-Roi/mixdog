//! A stream as the core's consumer holds it: the items its helper sends, in order. Taking one tells the helper, which gives
//! its room in the engine's queue back; `close` waits for the helper to say nothing of the producer runs; dropping the
//! stream lets go of it.

use std::marker::PhantomData;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering;

use async_trait::async_trait;
use mixdog_core_api::domain::common::EventSource;
use mixdog_core_api::domain::fs::DirEntry;
use mixdog_core_api::domain::fs::FsError;
use mixdog_core_api::domain::fs::FsErrorKind;
use mixdog_core_api::domain::fs::SearchMatch;
use mixdog_core_api::domain::fs::WalkEntry;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::sync::mpsc::UnboundedSender;

use crate::supervisor::Command;
use crate::wire::Found;
use crate::wire::StreamId;

/// The items a stream's consumer took that the helper has not been told of, and whether a [`Command::Taken`] is on its way
/// to the supervisor for them.
#[derive(Default)]
pub(crate) struct TakenNotice {
    taken: AtomicU32,
    notified: AtomicBool,
}

impl TakenNotice {
    /// Counts one item; true when no notice is on its way, so the caller sends one.
    pub(crate) fn note_taken(&self) -> bool {
        self.taken.fetch_add(1, Ordering::SeqCst);
        !self.notified.swap(true, Ordering::SeqCst)
    }

    /// The items counted so far, taken when their notice arrives. The flag goes first: an item counted after it sends a
    /// notice of its own.
    pub(crate) fn clear_and_take(&self) -> u32 {
        self.notified.store(false, Ordering::SeqCst);
        self.taken.swap(0, Ordering::SeqCst)
    }
}

/// What the supervisor tells a stream.
#[derive(Debug)]
pub(crate) enum Event {
    Items(Vec<Result<Found, FsError>>),
    End,
    /// Nothing of the stream's producer runs: its close is done, or its helper is gone.
    Closed,
}

/// The failure a stream answers when its helper is gone or never started: the one a failed read answers.
pub(crate) fn lost(os_code: Option<i32>) -> FsError {
    FsError::new(FsErrorKind::Io { os_code }, None)
}

/// Settles a stream whose helper cannot answer it: after the failure (unless it had ended), it ends and is closed.
pub(crate) fn settle_lost(sink: &UnboundedSender<Event>, ended: bool, os_code: Option<i32>) {
    if !ended {
        let _ = sink.send(Event::Items(vec![Err(lost(os_code))]));
        let _ = sink.send(Event::End);
    }
    let _ = sink.send(Event::Closed);
}

/// The item type of a stream.
pub(crate) trait Yield: Sized + Send + 'static {
    fn of(found: Found) -> Option<Self>;
}

impl Yield for DirEntry {
    fn of(found: Found) -> Option<Self> {
        match found {
            Found::Entry(WalkEntry { path, kind, .. }) => Some(DirEntry { path, kind }),
            Found::Match(_) => None,
        }
    }
}

impl Yield for WalkEntry {
    fn of(found: Found) -> Option<Self> {
        match found {
            Found::Entry(entry) => Some(entry),
            Found::Match(_) => None,
        }
    }
}

impl Yield for SearchMatch {
    fn of(found: Found) -> Option<Self> {
        match found {
            Found::Match(found) => Some(found),
            Found::Entry(_) => None,
        }
    }
}

pub(crate) struct HostStream<T> {
    id: StreamId,
    commands: UnboundedSender<Command>,
    events: UnboundedReceiver<Event>,
    notice: Arc<TakenNotice>,
    pending: std::vec::IntoIter<Result<Found, FsError>>,
    ended: bool,
    /// [`Event::Closed`] came: the supervisor holds nothing of the stream.
    closed: bool,
    item: PhantomData<fn() -> T>,
}

impl<T> HostStream<T> {
    pub(crate) fn new(id: StreamId, commands: UnboundedSender<Command>, events: UnboundedReceiver<Event>, notice: Arc<TakenNotice>) -> Self {
        Self { id, commands, events, notice, pending: Vec::new().into_iter(), ended: false, closed: false, item: PhantomData }
    }
}

#[async_trait]
impl<T: Yield> EventSource<Result<T, FsError>> for HostStream<T> {
    #[allow(clippy::result_large_err, reason = "the item type of the file service's streams, which this stream is one of")]
    async fn next(&mut self) -> Option<Result<T, FsError>> {
        if self.ended {
            return None;
        }
        loop {
            if let Some(item) = self.pending.next() {
                if self.notice.note_taken() {
                    let _ = self.commands.send(Command::Taken { id: self.id });
                }
                // The supervisor checks an item's kind against its stream's before it passes it on.
                return Some(item.and_then(|found| T::of(found).ok_or_else(|| lost(None))));
            }
            match self.events.recv().await {
                Some(Event::Items(items)) => self.pending = items.into_iter(),
                Some(Event::End) => {
                    self.ended = true;
                    return None;
                }
                Some(Event::Closed) | None => {
                    self.ended = true;
                    self.closed = true;
                    return None;
                }
            }
        }
    }

    async fn close(&mut self) {
        self.ended = true;
        self.pending = Vec::new().into_iter();
        if self.closed {
            return;
        }
        let _ = self.commands.send(Command::Close { id: self.id });
        while let Some(event) = self.events.recv().await {
            if matches!(event, Event::Closed) {
                break;
            }
        }
        self.closed = true;
    }
}

impl<T> Drop for HostStream<T> {
    fn drop(&mut self) {
        if !self.closed {
            let _ = self.commands.send(Command::Release { id: self.id });
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use mixdog_core_api::domain::common::AbsPath;
    use tokio::sync::mpsc::unbounded_channel;

    use super::*;

    fn found_match(line: u64) -> Result<Found, FsError> {
        let root = std::env::temp_dir();
        Ok(Found::Match(SearchMatch { path: AbsPath::new(root.join("a.txt")).unwrap(), line, column: 1, text: "needle".into(), count: 1 }))
    }

    #[tokio::test]
    async fn coalesces_taken_notices_while_flag_is_set_and_notifies_on_first_take() {
        let (cmd_tx, mut cmd_rx) = unbounded_channel();
        let (ev_tx, ev_rx) = unbounded_channel();
        let notice = Arc::new(TakenNotice::default());
        let mut stream = HostStream::<SearchMatch>::new(7, cmd_tx, ev_rx, Arc::clone(&notice));

        let batch: Vec<_> = (1..=64u64).map(found_match).collect();
        ev_tx.send(Event::Items(batch)).unwrap();

        assert_eq!(stream.next().await.unwrap().unwrap().line, 1);
        assert!(matches!(cmd_rx.try_recv(), Ok(Command::Taken { id: 7 })));
        for line in 2..=64u64 {
            assert_eq!(stream.next().await.unwrap().unwrap().line, line);
        }
        assert!(cmd_rx.try_recv().is_err(), "takes while a notice is in flight must coalesce into it");
        assert_eq!(notice.clear_and_take(), 64);

        ev_tx.send(Event::Items(vec![found_match(65)])).unwrap();
        assert_eq!(stream.next().await.unwrap().unwrap().line, 65);
        assert!(matches!(cmd_rx.try_recv(), Ok(Command::Taken { id: 7 })));
        assert_eq!(notice.clear_and_take(), 1);
    }

    /// A consumer that takes two items close together and then waits for both to be collected by the notices it sent, over and
    /// over, against a supervisor on another thread: one item counted without a notice leaves it waiting.
    #[test]
    fn an_item_taken_while_a_notice_is_answered_is_not_left_uncollected() {
        const ITEMS: u32 = 100_000;
        let notice = TakenNotice::default();
        let (sent, collected, over) = (AtomicU32::new(0), AtomicU32::new(0), AtomicBool::new(false));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let mut answered = 0;
                while !over.load(Ordering::SeqCst) {
                    if answered < sent.load(Ordering::SeqCst) {
                        answered += 1;
                        collected.fetch_add(notice.clear_and_take(), Ordering::SeqCst);
                    }
                }
            });
            let limit = std::time::Instant::now() + std::time::Duration::from_secs(30);
            'items: for item in 1..=ITEMS {
                sent.fetch_add(u32::from(notice.note_taken()), Ordering::SeqCst);
                if item % 2 == 1 {
                    // The second item meets the answer to the first at another point each time.
                    (0..item / 2 % 64).for_each(|_| std::hint::spin_loop());
                    continue;
                }
                while collected.load(Ordering::SeqCst) < item {
                    if std::time::Instant::now() > limit {
                        break 'items;
                    }
                    std::thread::yield_now();
                }
            }
            over.store(true, Ordering::SeqCst);
        });
        assert_eq!(collected.into_inner(), ITEMS);
    }

    #[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Default)]
    struct State {
        delivered: u8,
        taken: u8,
        /// [`TakenNotice`] and the notices on their way to the supervisor.
        count: u8,
        notified: bool,
        notices: u8,
        /// Items the helper was told of, and those whose room it has given back.
        credited: u8,
        released: u8,
        /// Between the two steps of `note_taken`, and of `clear_and_take`.
        noting: bool,
        collecting: bool,
        paused: bool,
    }

    /// Every state a five-row stream over a queue of 3 rows and 10 bytes reaches when each atomic step of the consumer, the
    /// supervisor, the helper and the producer interleaves with every other, and the consumer may pause for good anywhere.
    /// The states at rest that owe the helper credit.
    fn at_rest_owing_credit(sizes: [u8; 5], clear_first: bool) -> Vec<State> {
        let mut seen = HashSet::from([State::default()]);
        let mut open = vec![State::default()];
        let mut owing = Vec::new();
        while let Some(st) = open.pop() {
            assert!(st.released <= st.credited && st.credited + st.count <= st.taken && st.taken <= st.delivered, "{st:?}");
            let mut next = Vec::new();
            if let Some(&size) = sizes.get(usize::from(st.delivered)) {
                let queued: u8 = sizes[usize::from(st.released)..usize::from(st.delivered)].iter().sum();
                if st.delivered - st.released < 3 && (queued == 0 || queued + size <= 10) {
                    next.push(State { delivered: st.delivered + 1, ..st });
                }
            }
            if st.released < st.credited {
                next.push(State { released: st.released + 1, ..st });
            }
            if st.noting {
                next.push(State { noting: false, notified: true, notices: st.notices + u8::from(!st.notified), ..st });
            } else if !st.paused && st.taken < st.delivered {
                next.push(State { noting: true, taken: st.taken + 1, count: st.count + 1, ..st });
            }
            if st.collecting || st.notices > 0 {
                let step = State { collecting: !st.collecting, notices: st.notices - u8::from(!st.collecting), ..st };
                next.push(if clear_first != st.collecting {
                    State { notified: false, ..step }
                } else {
                    State { count: 0, credited: st.credited + st.count, ..step }
                });
            }
            if next.is_empty() {
                if st.credited < st.taken {
                    owing.push(st);
                } else {
                    assert!(st.paused || usize::from(st.taken) == sizes.len(), "a consumer that goes on gets every row: {st:?}");
                }
            }
            if !st.paused {
                next.push(State { paused: true, ..st });
            }
            open.extend(next.into_iter().filter(|&next| seen.insert(next)));
        }
        owing
    }

    #[test]
    fn all_interleavings_never_leave_credit_owed_with_no_notice_in_flight() {
        for sizes in [[2, 2, 2, 2, 2], [2, 12, 2, 12, 2], [2, 8, 9, 2, 12]] {
            assert_eq!(at_rest_owing_credit(sizes, true), [], "{sizes:?}");
            assert_ne!(at_rest_owing_credit(sizes, false), [], "the model reaches the credit lost by taking the count before the flag: {sizes:?}");
        }
    }
}
