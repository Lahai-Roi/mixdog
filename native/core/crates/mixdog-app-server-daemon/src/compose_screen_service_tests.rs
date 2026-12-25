use std::collections::HashMap;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;

use mixdog_core_api::CoreError;
use mixdog_core_api::HostError;
use mixdog_core_api::domain::computer::ComputerError;
use mixdog_core_domains::domains::pc_access::KeyOutcome;

use super::*;
use crate::compose_screen::ScreenEventsCell;

#[tokio::test]
async fn a_grant_cannot_outlive_revocation_or_disconnect_during_display_lookup() {
    use mixdog_tools::desktop::screen_source::DisplayLister;
    use mixdog_tools::desktop::screen_source::Monitor;
    use tokio_util::sync::CancellationToken;

    #[derive(Default)]
    struct Displays {
        resume: CancellationToken,
        reads: AtomicU32,
    }
    impl DisplayLister for Displays {
        fn read(&self) -> BoxFuture<'static, Result<Vec<Monitor>, ComputerError>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let resume = self.resume.clone();
            Box::pin(async move {
                resume.cancelled().await;
                Ok(Vec::new())
            })
        }
    }

    mixdog_rt::testing::tokens();
    for revoke in [true, false] {
        let registry = Arc::new(DeviceRegistry::default());
        registry.attach_peer_in(1, "peer", "cred", "Phone", "Safari");
        registry.connect_relay_in(7, "peer", 1);
        let displays = Arc::new(Displays::default());
        let sink = Arc::new(SinkCell::default());
        let sources = ScreenSources::new(ScreenSourcesDeps {
            backend: Arc::new(mixdog_core_api::domain::mock::MockComputerBackend::default()),
            displays: Some(displays.clone()),
            installer: Arc::new(mixdog_tools::desktop::pc_access_helper::PcAccessHelper::new(std::env::temp_dir().join("screen-test-no-helper.exe"))),
            input_host: Arc::new(|| panic!("no input host may start")),
            indicator: Arc::new(|| panic!("no indicator may start")),
            pc_access: None,
            pixels: None,
            sink: sink.clone(),
            log: Arc::new(|_| {}),
        });
        let host = Desktop::refusing();
        let service = ScreenService { sources: Arc::new(sources), registry, granted: Mutex::default(), host, stops: Arc::default(), sink };
        let connection = ConnectionId(7);
        let mut grant = service.grant(connection);
        assert!(futures::poll!(&mut grant).is_pending());
        assert!(lock(&service.granted).contains(&7));
        if revoke {
            service.registry.revoke_screen("peer");
        } else {
            service.registry.disconnect(7);
        }
        displays.resume.cancel();
        assert!(grant.await.is_err());
        assert!(lock(&service.granted).is_empty());
        assert!(service.grant(connection).await.is_err(), "a late grant must not recreate access");
        assert_eq!(displays.reads.load(Ordering::SeqCst), 1, "late grants fail before display lookup");
        assert!(service.resolve("0", connection, true).is_none());
    }
}

/// A desktop that keeps every request it is sent and answers each with `reply`.
struct Desktop {
    seen: Mutex<Vec<(String, Value)>>,
    reply: Mutex<Result<Value, ()>>,
    /// A permit for each answer it gives about a screen; none here: it answers at once.
    answers: Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>,
    /// The claim it serves by; 0: none.
    claim: AtomicU64,
}

#[async_trait]
impl HostChannel for Desktop {
    async fn request(&self, _capability: HostCapability, method: Method, params: Value) -> Result<Value, HostError> {
        let answers = params["screenId"].as_str().and_then(|screen| lock(&self.answers).get(screen).cloned());
        lock(&self.seen).push((method.as_str().to_owned(), params));
        if let Some(answers) = answers {
            answers.acquire().await.expect("the permits stay open").forget();
        }
        lock(&self.reply).clone().map_err(|()| HostError::Core(CoreError::Cancelled { by: "test".into() }))
    }

    fn notify(&self, _capability: HostCapability, _method: Method, _params: Value) -> Result<(), CoreError> {
        Ok(())
    }

    fn claim_generation(&self, _: HostCapability, _: Method) -> Option<u64> {
        Some(self.claim.load(Ordering::SeqCst)).filter(|claim| *claim != 0)
    }
}

struct Blobs(HashMap<String, Vec<u8>>);

#[async_trait]
impl ComputerBlobs for Blobs {
    async fn read(&self, digest: &str) -> Result<Vec<u8>, ComputerError> {
        self.0.get(digest).cloned().ok_or_else(|| ComputerError::Failed { code: "blob_missing".into(), message: digest.to_owned() })
    }
}

fn stop_counter() -> (Arc<dyn Fn() + Send + Sync>, Arc<AtomicU32>) {
    let count = Arc::new(AtomicU32::new(0));
    let seen = count.clone();
    (
        Arc::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        }),
        count,
    )
}

fn shown(screen_id: &str, on_stop: Arc<dyn Fn() + Send + Sync>) -> IndicatorState {
    IndicatorState { client_label: "Phone".into(), controlling: false, screen_id: screen_id.into(), on_stop }
}

/// The pill's Stop ends the session of the display it names, only while that session is shown; a later session of the display keeps its
/// Stop when an earlier one hides.
#[tokio::test]
async fn the_pills_stop_ends_the_session_of_its_display() {
    // The pill's requests go out on a task of their own (mixdog_rt::spawn).
    let _ = mixdog_rt::testing::tokens();
    let desktop = Desktop::answering(json!({}));
    let stops = Arc::new(IndicatorStops::default());
    let (earlier, later) = (DesktopIndicator::new(desktop.clone(), stops.clone()), DesktopIndicator::new(desktop, stops.clone()));
    let (first, first_count) = stop_counter();
    let (second, second_count) = stop_counter();
    stops.stopped("1");
    earlier.show(shown("1", first));
    stops.stopped("1");
    stops.stopped("2");
    assert_eq!((first_count.load(Ordering::SeqCst), second_count.load(Ordering::SeqCst)), (1, 0));
    later.show(shown("1", second));
    earlier.hide();
    stops.stopped("1");
    assert_eq!((first_count.load(Ordering::SeqCst), second_count.load(Ordering::SeqCst)), (1, 1), "an older session's hide leaves the newer Stop");
    later.hide();
    stops.stopped("1");
    assert_eq!(second_count.load(Ordering::SeqCst), 1);
}

/// The desktop knows a place by its display only. Whatever the order in which a session ends and the next takes its display, while the
/// first `show` is still unanswered: nothing of the earlier session reaches the desktop after the later one's `show`.
#[tokio::test]
async fn a_session_that_ends_does_not_take_the_next_ones_pill_away() {
    // The pill's requests go out on a task of their own (mixdog_rt::spawn).
    let _ = mixdog_rt::testing::tokens();
    for ends_first in [true, false] {
        let desktop = Desktop::answering(json!({}));
        let answers = desktop.silent("1");
        let stops = Arc::new(IndicatorStops::default());
        let (earlier, later) = (DesktopIndicator::new(desktop.clone(), stops.clone()), DesktopIndicator::new(desktop.clone(), stops));
        let (on_stop, count) = stop_counter();
        earlier.show(shown("1", stop_counter().0));
        desktop.until(1).await;
        if ends_first {
            earlier.hide();
        }
        later.show(shown("1", on_stop));
        earlier.update(true);
        earlier.hide();
        let expected: &[&str] = if ends_first { &["show", "hide", "show"] } else { &["show", "show"] };
        desktop.until(expected.len()).await;
        answers.add_permits(10);
        settle().await;
        assert_eq!(desktop.states(), expected);
        assert_eq!(count.load(Ordering::SeqCst), 0, "the later session is shown and goes on");
    }
}

/// A desktop that is connected and says nothing to a `show`: the session ends as for a refusal when the time is over and not before,
/// and its `hide` follows, which takes down a pill that still comes. An answer after that changes nothing.
#[tokio::test(start_paused = true)]
async fn a_show_the_desktop_does_not_answer_in_time_ends_its_session() {
    let _ = mixdog_rt::testing::tokens();
    let desktop = Desktop::answering(json!({}));
    let answers = desktop.silent("1");
    let indicator = Arc::new(DesktopIndicator::new(desktop.clone(), Arc::default()));
    let (counted, count) = stop_counter();
    let ended = Arc::downgrade(&indicator);
    indicator.show(shown(
        "1",
        Arc::new(move || {
            counted();
            if let Some(indicator) = ended.upgrade() {
                indicator.hide();
            }
        }),
    ));
    settle().await;
    tokio::time::advance(SHOW_ANSWER_LIMIT - Duration::from_millis(1)).await;
    settle().await;
    assert_eq!((count.load(Ordering::SeqCst), desktop.states()), (0, vec!["show".to_owned()]));
    tokio::time::advance(Duration::from_millis(10)).await;
    settle().await;
    assert_eq!(count.load(Ordering::SeqCst), 1, "a silent desktop shows nothing");
    answers.add_permits(10);
    tokio::time::advance(SHOW_ANSWER_LIMIT * 2).await;
    settle().await;
    assert_eq!((count.load(Ordering::SeqCst), desktop.states()), (1, vec!["show".to_owned(), "hide".to_owned()]));
}

#[tokio::test(start_paused = true)]
async fn a_show_the_desktop_answers_just_in_time_keeps_its_session() {
    let _ = mixdog_rt::testing::tokens();
    let desktop = Desktop::answering(json!({}));
    let answers = desktop.silent("1");
    let indicator = DesktopIndicator::new(desktop.clone(), Arc::default());
    let (on_stop, count) = stop_counter();
    indicator.show(shown("1", on_stop));
    settle().await;
    tokio::time::advance(SHOW_ANSWER_LIMIT - Duration::from_millis(1)).await;
    answers.add_permits(1);
    settle().await;
    tokio::time::advance(SHOW_ANSWER_LIMIT * 2).await;
    settle().await;
    assert_eq!((count.load(Ordering::SeqCst), desktop.states()), (0, vec!["show".to_owned()]));
}

/// A second session's pill does not wait for the answer to the first one's, and outlives it.
#[tokio::test(start_paused = true)]
async fn a_silent_show_does_not_hold_up_the_next_sessions_pill() {
    let _ = mixdog_rt::testing::tokens();
    let desktop = Desktop::answering(json!({}));
    let _answers = desktop.silent("1");
    let stops = Arc::new(IndicatorStops::default());
    let (first, second) = (DesktopIndicator::new(desktop.clone(), stops.clone()), DesktopIndicator::new(desktop.clone(), stops.clone()));
    let ((first_stop, first_count), (second_stop, second_count)) = (stop_counter(), stop_counter());
    first.show(shown("1", first_stop));
    second.show(shown("2", second_stop));
    settle().await;
    let claimed = |screen: &str| lock(&stops.stops).get(screen).is_some_and(|place| place.claim.is_some());
    assert_eq!((claimed("1"), claimed("2")), (false, true), "the second is shown at once");
    tokio::time::advance(SHOW_ANSWER_LIMIT + Duration::from_millis(10)).await;
    settle().await;
    assert_eq!((first_count.load(Ordering::SeqCst), second_count.load(Ordering::SeqCst)), (1, 0));
}

#[test]
fn a_screen_session_that_did_not_start_leaves_a_daemon_log_line_and_nothing_else_does() {
    let (lines, guard) = mixdog_rt::node_log::capture();
    screen_log(json!({ "type": "start-failed", "clientId": "7", "screenId": "0", "error": "the display is not listed" }));
    screen_log(json!({ "type": "started", "clientId": "7", "screenId": "0" }));
    drop(guard);
    let lines: Vec<String> = lines.lock().unwrap().iter().map(|(_, _, line)| line.clone()).collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].starts_with("[mixdog-remote-screen] start-failed "), "{lines:?}");
    assert!(lines[0].contains("\"error\":\"other:25\"") && lines[0].contains("\"clientId\":\"7\""), "{lines:?}");
    assert!(!lines[0].contains("screenId"), "{lines:?}");
}

/// The screen id a phone asked for is its own text: a start that failed is logged without it.
#[test]
fn a_failed_start_reaches_the_daemon_log_without_the_phones_screen_id() {
    let (lines, guard) = mixdog_rt::node_log::capture();
    screen_log(
        json!({ "type": "start-failed", "clientId": "7", "screenId": "eyJhbGciOiJIUzI1NiJ9-s3cretToken\n[forged]", "error": "remote screen denied: display-removed" }),
    );
    drop(guard);
    let lines: Vec<String> = lines.lock().unwrap().iter().map(|(_, _, line)| line.clone()).collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("\"error\":\"denied:display-removed\""), "{lines:?}");
    for leaked in ["eyJ", "s3cret", "forged", "\\n", "\n"] {
        assert!(!lines[0].contains(leaked), "leaked {leaked:?}: {lines:?}");
    }
}

#[test]
fn every_install_state_of_pc_access_keeps_its_name_for_the_phone() {
    use HelperState as From;
    use InstallState as To;
    for (from, to) in [
        (From::Installed, To::Installed),
        (From::Outdated, To::Outdated),
        (From::NotInstalled, To::NotInstalled),
        (From::NotEnrolled, To::NotEnrolled),
        (From::OtherUser, To::OtherUser),
        (From::Unavailable, To::Unavailable),
    ] {
        assert_eq!(install_state(from), to);
    }
}

#[test]
fn a_password_request_is_answered_busy_or_by_the_installers_outcome_name() {
    let busy =
        answered(CredentialAnswer { outcome: CredentialOutcome::Busy, state: HelperState::NotInstalled, detail: Some("another request is running".into()) });
    assert_eq!((busy.outcome.as_str(), busy.state, busy.detail.as_deref()), ("busy", InstallState::NotInstalled, Some("another request is running")));
    let ran = answered(CredentialAnswer { outcome: CredentialOutcome::Ran(KeyOutcome::Enrolled), state: HelperState::Installed, detail: None });
    assert_eq!((ran.outcome.as_str(), ran.state, ran.detail), ("enrolled", InstallState::Installed, None));
}

fn pixels(desktop: Arc<Desktop>, stored: &[(&str, &[u8])]) -> HostPixels {
    HostPixels {
        desktop,
        blobs: Arc::new(Blobs(stored.iter().map(|(digest, bytes)| ((*digest).to_owned(), bytes.to_vec())).collect())),
        origin: Instant::now(),
    }
}

fn reply(digest: &str, byte_length: u64, mime: &str, width: u32, height: u32) -> Value {
    json!({ "blob": { "digest": digest, "byteLength": byte_length, "mimeType": mime }, "captureWidth": width, "captureHeight": height, "source": { "x": 0, "y": 0, "width": width, "height": height, "scaleFactor": 1.0 } })
}

/// A display's picture is the JPEG the desktop uploaded, read back with the size of its capture, and asked of the desktop by the
/// display's id and index.
#[tokio::test]
async fn a_display_is_captured_by_the_desktop_and_read_back_from_the_blob_store() {
    let desktop = Desktop::answering(reply("sha256:a", 3, "image/jpeg", 1_920, 1_080));
    let source = pixels(desktop.clone(), &[("sha256:a", &[1, 2, 3])]);
    let frame = source.frame(DisplayId(2)).await.unwrap();
    assert_eq!((frame.width, frame.height, frame.stride, frame.format, frame.data.as_ref()), (1_920, 1_080, 0, PixelFormat::Jpeg, &[1u8, 2, 3][..]));
    let seen = desktop.seen();
    assert_eq!(seen[0].0, "host/computer/pixels");
    assert_eq!(seen[0].1["target"], json!({"kind": "display", "displayId": "2", "index": 2}));
    assert_eq!((seen[0].1["backend"].as_str(), seen[0].1["format"].as_str()), (Some("screen"), Some("jpeg")));
}

/// A reply that is not a sized JPEG of the length the desktop stored, a blob that is gone and a desktop that refuses are each a frame
/// that does not come, never a picture of something else.
#[tokio::test]
async fn a_capture_that_is_not_what_the_desktop_stored_is_no_frame() {
    let stored: &[(&str, &[u8])] = &[("sha256:a", &[1, 2, 3])];
    for (what, answer) in [
        ("a png", reply("sha256:a", 3, "image/png", 10, 10)),
        ("no size", reply("sha256:a", 3, "image/jpeg", 0, 10)),
        ("another length", reply("sha256:a", 4, "image/jpeg", 10, 10)),
        ("a missing blob", reply("sha256:b", 3, "image/jpeg", 10, 10)),
        ("a malformed reply", json!({"blob": 1})),
    ] {
        let refused = pixels(Desktop::answering(answer), stored).frame(DisplayId(0)).await;
        assert!(matches!(refused, Err(MediaError::Unavailable { .. })), "{what}: {refused:?}");
    }
    let refused = pixels(Desktop::refusing(), stored).frame(DisplayId(0)).await;
    assert!(matches!(refused, Err(MediaError::Unavailable { .. })));
}

/// The desktop's reports reach the screen sessions only once they are composed; before that they are dropped.
#[test]
fn the_desktops_screen_reports_wait_for_the_composition() {
    #[derive(Default)]
    struct Told(Mutex<Vec<String>>);

    impl ScreenEvents for Told {
        fn displays_changed(&self) {
            lock(&self.0).push("changed".to_owned());
        }

        fn indicator_stopped(&self, screen_id: &str) {
            lock(&self.0).push(format!("stopped {screen_id}"));
        }
    }

    let cell = ScreenEventsCell::default();
    cell.displays_changed();
    cell.indicator_stopped("1");
    let told = Arc::new(Told::default());
    assert!(cell.target.set(told.clone()).is_ok());
    cell.displays_changed();
    cell.indicator_stopped("2");
    assert_eq!(*lock(&told.0), vec!["changed".to_owned(), "stopped 2".to_owned()]);
}

impl Desktop {
    fn answering(reply: Value) -> Arc<Self> {
        Arc::new(Self { seen: Mutex::default(), reply: Mutex::new(Ok(reply)), answers: Mutex::default(), claim: AtomicU64::new(1) })
    }

    fn refusing() -> Arc<Self> {
        Arc::new(Self { seen: Mutex::default(), reply: Mutex::new(Err(())), answers: Mutex::default(), claim: AtomicU64::new(1) })
    }

    /// Leaves every request about `screen` unanswered until it gets a permit.
    fn silent(&self, screen: &str) -> Arc<tokio::sync::Semaphore> {
        let answers = Arc::new(tokio::sync::Semaphore::new(0));
        lock(&self.answers).insert(screen.to_owned(), answers.clone());
        answers
    }

    fn states(&self) -> Vec<String> {
        self.seen().iter().map(|(_, params)| params["state"].as_str().unwrap_or_default().to_owned()).collect()
    }

    fn seen(&self) -> Vec<(String, Value)> {
        lock(&self.seen).clone()
    }

    /// The requests are sent by a task of their own: waits until `count` have arrived.
    #[allow(clippy::disallowed_methods, reason = "Test-only fixture clock; keep it independent of the product replay-time adapter.")]
    async fn until(&self, count: usize) -> Vec<(String, Value)> {
        while self.seen().len() < count {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        self.seen()
    }
}
/// A session's places on the pill reach the desktop in the order the session made them, each with the label and what the pill needs.
#[tokio::test]
async fn the_pill_is_driven_in_the_order_the_session_made_its_calls() {
    // The pill's requests go out on a task of their own (mixdog_rt::spawn).
    let _ = mixdog_rt::testing::tokens();
    let desktop = Desktop::answering(json!({}));
    let indicator = DesktopIndicator::new(desktop.clone(), Arc::default());
    indicator.show(shown("1", stop_counter().0));
    indicator.update(true);
    indicator.hide();
    let seen = desktop.until(3).await;
    assert_eq!(
        seen,
        vec![
            ("host/screen/indicator".to_owned(), json!({"state": "show", "screenId": "1", "clientLabel": "Phone", "controlling": false})),
            ("host/screen/indicator".to_owned(), json!({"state": "update", "screenId": "1", "clientLabel": "Phone", "controlling": true})),
            ("host/screen/indicator".to_owned(), json!({"state": "hide", "screenId": "1"})),
        ]
    );
}
/// Turns of the runtime enough for the pill's own task to act on an answer it has.
async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

/// An update or a hide of a session that showed nothing asks nothing of the desktop. A desktop that does not show the pill leaves the
/// person at this PC without a sign and a Stop: the session ends, and its later calls are still sent.
#[tokio::test]
async fn a_pill_that_was_never_shown_asks_nothing_and_a_refusing_desktop_ends_the_session() {
    // The pill's requests go out on a task of their own (mixdog_rt::spawn).
    let _ = mixdog_rt::testing::tokens();
    let desktop = Desktop::refusing();
    let indicator = DesktopIndicator::new(desktop.clone(), Arc::default());
    indicator.update(true);
    indicator.hide();
    let (on_stop, count) = stop_counter();
    indicator.show(shown("2", on_stop));
    desktop.until(1).await;
    settle().await;
    assert_eq!(count.load(Ordering::SeqCst), 1, "nothing shows the session: it ends");
    indicator.hide();
    let states: Vec<Value> = desktop.until(2).await.into_iter().map(|(_, params)| params["state"].clone()).collect();
    assert_eq!(states, ["show", "hide"], "the show and the hide were both sent although the first was refused, and nothing before them");
}

/// The desktop's connection ends and with it the pill: the session it showed ends too, also when the desktop is already back under a
/// new claim, which shows nothing of it. Another connection's end changes nothing.
#[tokio::test]
async fn a_session_ends_with_the_desktop_that_showed_it() {
    // The pill's requests go out on a task of their own (mixdog_rt::spawn).
    let _ = mixdog_rt::testing::tokens();
    for back_under in [0, 2] {
        let desktop = Desktop::answering(json!({}));
        let stops = Arc::new(IndicatorStops::default());
        let indicator = DesktopIndicator::new(desktop.clone(), stops.clone());
        let (on_stop, count) = stop_counter();
        indicator.show(shown("4", on_stop));
        desktop.until(1).await;
        settle().await;
        let serving = || desktop.claim_generation(HostCapability::Browser, INDICATOR);
        stops.detached(serving());
        assert_eq!(count.load(Ordering::SeqCst), 0, "the desktop still shows it");
        desktop.claim.store(back_under, Ordering::SeqCst);
        stops.detached(serving());
        assert_eq!(count.load(Ordering::SeqCst), 1, "claim {back_under}");
    }
}
/// The core of a server that only passes a connection's end on, as the composed one does.
struct Closing {
    mock: mixdog_core_api::mock::MockCore,
    owners: crate::connection_close::ConnectionOwners,
}

impl mixdog_core_api::CoreHandle for Closing {
    fn threads(&self) -> &dyn mixdog_core_api::ThreadDirectory {
        self.mock.threads()
    }

    fn app_feed(&self) -> Arc<dyn mixdog_core_api::FeedSource> {
        self.mock.app_feed()
    }

    fn scoped_feed(&self, id: &mixdog_core_api::ids::FeedId) -> Option<Arc<dyn mixdog_core_api::FeedSource>> {
        self.mock.scoped_feed(id)
    }

    fn ops(&self) -> &dyn mixdog_core_api::OpIndex {
        self.mock.ops()
    }

    fn domain_for(&self, method: &str) -> Option<&dyn mixdog_core_api::DomainService> {
        self.mock.domain_for(method)
    }

    fn host_media(&self) -> &dyn mixdog_core_api::HostMediaSink {
        self.mock.host_media()
    }

    fn lifecycle(&self) -> tokio::sync::watch::Receiver<mixdog_core_api::CoreState> {
        self.mock.lifecycle()
    }

    fn connection_closed(&self, connection: ConnectionId) {
        self.owners.connection_closed(connection);
    }

    fn connection_opened(&self, connection: ConnectionId, origin: mixdog_protocol::Origin, device: &str, kind: mixdog_protocol::ConnectionKind) -> String {
        self.mock.connection_opened(connection, origin, device, kind)
    }

    fn request_started(&self, method: &str, params: &Value) -> mixdog_core_api::handle::RequestGuard {
        self.mock.request_started(method, params)
    }
}

/// One client of the real server.
struct Wire {
    handle: mixdog_app_server::ConnectionHandle,
    sink: Arc<mixdog_core_api::mock::MockConnection>,
}

impl Wire {
    fn send(&self, message: Value) {
        let _ = self.handle.on_message(serde_json::from_value(message).expect("a message"));
    }

    /// The next frame the server wrote for which `wanted` holds; the others are passed over.
    async fn frame(&self, wanted: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..5_000 {
            let frames = self.sink.drain().into_iter().map(|written| serde_json::from_slice(&written.frame).unwrap_or(Value::Null));
            if let Some(frame) = frames.into_iter().find(|frame| wanted(frame)) {
                return frame;
            }
            tokio::task::yield_now().await;
            mixdog_rt::time::sleep(Duration::from_millis(1)).await;
        }
        panic!("the frame did not come");
    }
}

/// The desktop's own connection to the server ends, over the composed way from there to the screen service: the session its pill showed
/// ends, and not when another client's connection does.
#[tokio::test]
async fn the_end_of_the_desktops_connection_ends_the_session_its_pill_shows() {
    use mixdog_core_api::mock::MockConnection;
    use mixdog_core_api::mock::MockCore;
    use mixdog_core_api::mock::MockLimits;

    mixdog_rt::testing::tokens();
    let outgoing = mixdog_app_server::Outgoing::new();
    let (stops, sink) = (Arc::new(IndicatorStops::default()), Arc::new(SinkCell::default()));
    let sources = ScreenSources::new(ScreenSourcesDeps {
        backend: Arc::new(mixdog_core_api::domain::mock::MockComputerBackend::default()),
        displays: None,
        installer: Arc::new(mixdog_tools::desktop::pc_access_helper::PcAccessHelper::new(std::env::temp_dir().join("screen-test-no-helper.exe"))),
        input_host: Arc::new(|| panic!("no input host may start")),
        indicator: Arc::new(|| panic!("no indicator may start")),
        pc_access: None,
        pixels: None,
        sink: sink.clone(),
        log: Arc::new(|_| {}),
    });
    let service = Arc::new(ScreenService {
        sources: Arc::new(sources),
        registry: Arc::new(DeviceRegistry::default()),
        granted: Mutex::default(),
        host: outgoing.clone(),
        stops: stops.clone(),
        sink,
    });
    let owner = crate::compose_screen::Screens { service: Some(service) }.connection_owner().expect("the screens are composed");
    let core = Closing { mock: MockCore::new(&[], MockLimits::default()), owners: crate::connection_close::ConnectionOwners::of(vec![owner]) };
    let server = mixdog_app_server::AppServer::new(
        Arc::new(core),
        outgoing.clone(),
        Arc::new(|_| Some(mixdog_protocol::Origin::Local)),
        crate::server::server_config(mixdog_app_protocol::limits::Limits::default(), Default::default()),
    )
    .expect("the default limits are valid");
    let connect = |id: u64, capabilities: Value| {
        let sink = Arc::new(MockConnection::new(ConnectionId(id), MockLimits::default()));
        let wire = Wire { handle: server.open(ConnectionId(id), sink.clone()), sink };
        let client = json!({ "name": "test", "version": mixdog_rt::app_version(), "kind": "desktop" });
        wire.send(json!({ "id": 0, "method": "initialize", "params": { "clientInfo": client, "capabilities": capabilities } }));
        wire
    };
    let desktop = connect(1, json!({ "host": { "browser": true } }));
    desktop.frame(|frame| frame["id"] == json!(0) && frame.get("result").is_some()).await;
    desktop.send(json!({ "id": 1, "method": "host/claim", "params": { "hostId": "pc" } }));
    desktop.frame(|frame| frame["id"] == json!(1) && frame.get("result").is_some()).await;
    let other = connect(2, json!({}));
    other.frame(|frame| frame["id"] == json!(0) && frame.get("result").is_some()).await;

    let indicator = DesktopIndicator::new(outgoing, stops);
    let (on_stop, count) = stop_counter();
    indicator.show(shown("4", on_stop));
    let asked = desktop.frame(|frame| frame["method"] == json!("host/screen/indicator")).await;
    desktop.send(json!({ "id": asked["id"], "result": {} }));
    settle().await;
    drop(other);
    settle().await;
    assert_eq!(count.load(Ordering::SeqCst), 0, "the desktop still shows it");
    drop(desktop);
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

/// The desktop's Stop reaches the session through the same port the session showed its place by.
#[tokio::test]
async fn a_stop_reported_by_the_desktop_ends_the_shown_session() {
    // The pill's requests go out on a task of their own (mixdog_rt::spawn).
    let _ = mixdog_rt::testing::tokens();
    let stops = Arc::new(IndicatorStops::default());
    let indicator = DesktopIndicator::new(Desktop::answering(json!({})), stops.clone());
    let (on_stop, count) = stop_counter();
    indicator.show(shown("3", on_stop));
    stops.stopped("3");
    assert_eq!(count.load(Ordering::SeqCst), 1);
    indicator.hide();
    stops.stopped("3");
    assert_eq!(count.load(Ordering::SeqCst), 1, "a hidden session has no Stop");
}
