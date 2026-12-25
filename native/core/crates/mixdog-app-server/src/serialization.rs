//! Keyed request serialization (P §7.1). Every method row declares its scope in the generated
//! method table; the scope resolved for one request is the key of one FIFO queue.
//!
//! - Exclusive requests of a key run one at a time, in arrival order.
//! - Leading shared reads of a key run together; a read behind an exclusive request waits for
//!   it, and an exclusive request waits for the reads before it.
//! - An exclusive request its owner reports under way (`CallContext::underway`) gives its place
//!   up: the requests behind it start beside it, but for those that wait for its end
//!   ([`Behind::End`]). The same call sent again meanwhile ([`Call`]) waits for nothing and holds
//!   nothing back: its op gate answers it with the outcome of the one under way.
//! - A queue lives only while it holds work, and requests of a connection that closed while
//!   queued are dropped at dequeue.
//!
//! Queues are independent. Each key owns its state behind its own lock; the sharded map only
//! finds or creates a key's cell, an O(1) lookup that runs no foreign code, so keys that share
//! a shard never share a queue lock. A key's lock covers the bookkeeping of that one queue and
//! nothing else: jobs are started, and cancelled jobs dropped, after it is released. Each
//! started request is its own task; there is no per-key driver task.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::Mutex;

use mixdog_app_protocol::SerializationScope;
use mixdog_core_api::ids::OpId;
use mixdog_rt::CancellationToken;
use mixdog_rt::TaskClass;

use crate::sharded::Sharded;
use crate::sharded::lock;

pub(crate) type BoxFuture = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Access {
    Exclusive,
    SharedRead,
}

/// What a request waits for of the exclusive requests before it that are under way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Behind {
    /// Nothing: their place is settled.
    Place,
    /// Their end.
    End,
}

/// A mutation as its client names it: sent again after a lost link, it is the same method under the same op.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Call {
    pub method: &'static str,
    pub op: OpId,
}

/// The queue a request joins. `global(k)` and `shared_read(k)` of one name are one queue, so
/// reads are ordered against writes.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum QueueKey {
    Global(&'static str),
    /// `channel:<client name>` of the calling connection.
    Channel(String),
    Scope(SerializationScope),
}

impl QueueKey {
    pub(crate) fn resolve(scope: SerializationScope, client_name: impl FnOnce() -> String) -> (Self, Access) {
        match scope {
            SerializationScope::Global(key) => (Self::Global(key), Access::Exclusive),
            SerializationScope::GlobalSharedRead(key) => (Self::Global(key), Access::SharedRead),
            SerializationScope::ChannelClient => (Self::Channel(client_name()), Access::Exclusive),
            other => (Self::Scope(other), Access::Exclusive),
        }
    }
}

struct Job {
    access: Access,
    behind: Behind,
    call: Option<Call>,
    cancel: CancellationToken,
    underway: CancellationToken,
    run: BoxFuture,
}

#[derive(Default)]
struct KeyState {
    waiting: VecDeque<Job>,
    running_shared: usize,
    running_exclusive: bool,
    /// Exclusive requests still running that hold no place: those that gave it up, and their repeats.
    underway: Vec<Option<Call>>,
    /// Set, with the removal of the key's map entry, when the key went idle: a caller that
    /// still holds this cell finds a new one instead.
    retired: bool,
}

/// What one pass over a key's queue decided; acted on after the key's lock is released.
struct Step {
    ready: Vec<Job>,
    /// Repeats of requests under way.
    repeats: Vec<Job>,
    /// Jobs of closed connections, dropped unrun.
    cancelled: Vec<Job>,
}

#[derive(Default)]
struct KeyCell {
    state: Mutex<KeyState>,
}

impl KeyState {
    /// Takes every job that may start now and counts it as running.
    fn advance(&mut self) -> Step {
        let mut ready = Vec::new();
        let mut cancelled = Vec::new();
        let mut repeats = Vec::new();
        while let Some(at) = self.waiting.iter().position(|job| job.call.is_some() && self.underway.contains(&job.call)) {
            self.underway.push(self.waiting[at].call.clone());
            repeats.extend(self.waiting.remove(at));
        }
        while let Some(front) = self.waiting.front() {
            if front.cancel.is_cancelled() {
                cancelled.extend(self.waiting.pop_front());
                continue;
            }
            match front.access {
                Access::Exclusive => {
                    if self.running_shared == 0 && !self.running_exclusive && (self.underway.is_empty() || front.behind == Behind::Place) {
                        self.running_exclusive = true;
                        ready.extend(self.waiting.pop_front());
                    }
                    break;
                }
                Access::SharedRead => {
                    if self.running_exclusive || !self.underway.is_empty() {
                        break;
                    }
                    self.running_shared += 1;
                    ready.extend(self.waiting.pop_front());
                }
            }
        }
        Step { ready, repeats, cancelled }
    }

    fn idle(&self) -> bool {
        self.waiting.is_empty() && self.running_shared == 0 && !self.running_exclusive && self.underway.is_empty()
    }
}

#[derive(Clone)]
pub(crate) struct KeyedQueues {
    keys: Arc<Sharded<Arc<QueueKey>, Arc<KeyCell>>>,
}

impl KeyedQueues {
    pub(crate) fn new() -> Self {
        Self { keys: Arc::new(Sharded::new()) }
    }

    /// A map with `shards` shards: with one, every key collides with every other.
    #[cfg(test)]
    pub(crate) fn with_shards(shards: usize) -> Self {
        Self { keys: Arc::new(Sharded::with_shards(shards)) }
    }

    /// [`Self::enqueue_call`] of a job that never reports itself under way and waits for the end of those before it.
    #[cfg(test)]
    pub(crate) fn enqueue(&self, key: QueueKey, access: Access, cancel: CancellationToken, run: BoxFuture) {
        self.enqueue_call(key, access, Behind::End, None, cancel, CancellationToken::new(), run);
    }

    /// Queues `run` under `key`. `cancel` is the owning connection's token: a job whose token
    /// is cancelled before it starts is dropped unrun. An exclusive job gives its place up once
    /// `underway` is cancelled.
    #[allow(clippy::too_many_arguments, reason = "the fields of one queued job")]
    pub(crate) fn enqueue_call(
        &self,
        key: QueueKey,
        access: Access,
        behind: Behind,
        call: Option<Call>,
        cancel: CancellationToken,
        underway: CancellationToken,
        run: BoxFuture,
    ) {
        let key = Arc::new(key);
        let mut job = Some(Job { access, behind, call, cancel, underway, run });
        let (cell, step) = loop {
            let cell = self.cell(&key);
            let mut state = lock(&cell.state);
            if state.retired {
                continue;
            }
            state.waiting.push_back(job.take().expect("a job is queued once"));
            let step = self.advance(&key, &mut state);
            drop(state);
            break (cell, step);
        };
        self.act(&key, &cell, step);
    }

    /// The live cell of `key`, created if the key is idle. The shard lock is held for this
    /// lookup only.
    fn cell(&self, key: &Arc<QueueKey>) -> Arc<KeyCell> {
        Arc::clone(self.keys.shard(key).entry(Arc::clone(key)).or_default())
    }

    /// One pass over the queue, with the key's lock held by the caller. An idle key leaves
    /// the map in the same critical section (key lock, then shard lock; nothing takes them in
    /// the other order).
    fn advance(&self, key: &Arc<QueueKey>, state: &mut KeyState) -> Step {
        let step = state.advance();
        if state.idle() {
            state.retired = true;
            let removed = self.keys.shard(key).remove(key);
            drop(removed);
        }
        step
    }

    /// Runs what the key's lock was released for: drops cancelled jobs and starts the ready
    /// ones.
    fn act(&self, key: &Arc<QueueKey>, cell: &Arc<KeyCell>, step: Step) {
        drop(step.cancelled);
        let started = step.ready.into_iter().map(|job| (job, false)).chain(step.repeats.into_iter().map(|job| (job, true)));
        for (job, underway) in started {
            let mut place = Place { queues: self.clone(), key: Arc::clone(key), cell: Arc::clone(cell), access: job.access, call: job.call, underway };
            mixdog_rt::spawn("serialized_request", TaskClass::Work, async move {
                if job.cancel.is_cancelled() {
                    return;
                }
                let mut run = job.run;
                if job.access == Access::Exclusive && !place.underway {
                    if job.underway.run_until_cancelled(&mut run).await.is_some() {
                        return;
                    }
                    place.give_up();
                }
                run.await;
            });
        }
    }
}

/// The running slot of a job: freed when its task ends, however it ends, or given up before that. Either starts what the slot
/// was blocking.
struct Place {
    queues: KeyedQueues,
    key: Arc<QueueKey>,
    cell: Arc<KeyCell>,
    access: Access,
    call: Option<Call>,
    underway: bool,
}

impl Place {
    fn change(&self, change: impl FnOnce(&mut KeyState)) {
        let step = {
            let mut state = lock(&self.cell.state);
            change(&mut state);
            self.queues.advance(&self.key, &mut state)
        };
        self.queues.act(&self.key, &self.cell, step);
    }

    fn give_up(&mut self) {
        self.underway = true;
        self.change(|state| {
            state.running_exclusive = false;
            state.underway.push(self.call.clone());
        });
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let (access, underway) = (self.access, self.underway);
        self.change(|state| match access {
            _ if underway => {
                let at = state.underway.iter().position(|call| *call == self.call).expect("a request under way is noted until it ends");
                state.underway.swap_remove(at);
            }
            Access::Exclusive => state.running_exclusive = false,
            Access::SharedRead => state.running_shared -= 1,
        });
    }
}
