//! The Windows half of `compose_screen`: the adapters between the screen sources and the ports of this core.

use std::collections::HashMap;
use std::collections::HashSet;
use std::future::poll_fn;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::OnceLock;
use std::sync::Weak;
use std::task::Poll;
use std::time::Duration;
use std::time::Instant;

use async_trait::async_trait;
use bytes::Bytes;
use futures::StreamExt;
use futures::future::BoxFuture;
use futures::stream::FuturesUnordered;
use mixdog_app_protocol::v2::screen_indicator::ScreenIndicatorParams;
use mixdog_app_protocol::v2::screen_indicator::ScreenIndicatorState;
use mixdog_core::run_host::native_tools::ComputerSessionPool;
use mixdog_core_api::HostCapability;
use mixdog_core_api::HostChannel;
use mixdog_core_api::domain::common::AbsPath;
use mixdog_core_api::domain::computer::ComputerSessions;
use mixdog_core_api::domain::computer::DisplayId;
use mixdog_core_api::domain::computer::ScreenInput as InputOp;
use mixdog_core_api::domain::media::MediaError;
use mixdog_core_api::domain::media::MediaFrameSource;
use mixdog_core_api::domain::media::PixelFormat;
use mixdog_core_api::domain::media::VideoFrame;
use mixdog_core_api::domain::process::ProcessManager;
use mixdog_core_api::ids::ConnectionId;
use mixdog_core_api::ids::Method;
use mixdog_core_domains::domains::host::ScreenEvents;
use mixdog_core_domains::domains::pc_access::CredentialAnswer;
use mixdog_core_domains::domains::pc_access::CredentialOutcome;
use mixdog_core_domains::domains::pc_access::CredentialRequest;
use mixdog_core_domains::domains::pc_access::HelperState;
use mixdog_core_domains::domains::pc_access::PcAccessService;
use mixdog_core_domains::domains::pc_access::PcCredential;
use mixdog_remote::registry::DeviceRegistry;
use mixdog_rt::TaskClass;
use mixdog_tools::desktop::computer_pixels::ComputerBlobs;
use mixdog_tools::desktop::computer_screen_input::ScreenInput;
use mixdog_tools::desktop::computer_screen_input::ScreenInputConfig;
use mixdog_tools::desktop::pc_access_helper::Credential;
use mixdog_tools::desktop::pc_access_helper::InstallState;
use mixdog_tools::desktop::screen_source::AccountAdmin;
use mixdog_tools::desktop::screen_source::DisplayPixels;
use mixdog_tools::desktop::screen_source::HostDisplays;
use mixdog_tools::desktop::screen_source::IndicatorState;
use mixdog_tools::desktop::screen_source::InputDesktop;
use mixdog_tools::desktop::screen_source::PcAccessAnswer;
use mixdog_tools::desktop::screen_source::ScreenAccessEnd;
use mixdog_tools::desktop::screen_source::ScreenFrame;
use mixdog_tools::desktop::screen_source::ScreenIndicatorPort;
use mixdog_tools::desktop::screen_source::ScreenInputHost;
use mixdog_tools::desktop::screen_source::ScreenPcAccessPort;
use mixdog_tools::desktop::screen_source::ScreenSink;
use mixdog_tools::desktop::screen_source::ScreenSources;
use mixdog_tools::desktop::screen_source::ScreenSourcesDeps;
use mixdog_tools::desktop::screen_source::ScreenViewer;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use tokio::sync::mpsc;

use super::PcHelper;
use crate::connection_close::ConnectionOwner;
use crate::live_view::PhoneScreens;
use crate::live_view::ScreenEnd;

/// The widest picture asked of the desktop for the phone's screen, and its JPEG quality.
const PIXELS_MAX_WIDTH: u32 = 1_920;
const PIXELS_QUALITY: u32 = 70;

const INDICATOR: Method = Method("host/screen/indicator");
/// The longest a session goes on while the desktop has not said that it shows its pill: as long as the desktop leaves one without a pill
/// that died (`retryMs` in `remote-screen/screen-indicator-core.ts`).
const SHOW_ANSWER_LIMIT: Duration = Duration::from_secs(5);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The sessions' log: a start that failed is a daemon log line (the phone only sees its screen close), the rest is `tracing`.
/// The line leaves out the screen id, which the phone names, and logs the error as one of this PC's words.
pub(crate) fn screen_log(event: Value) {
    match event["type"].as_str() {
        Some("start-failed") => {
            let error = start_error_word(event["error"].as_str().unwrap_or_default());
            let line = json!({ "type": "start-failed", "clientId": event["clientId"], "error": error });
            mixdog_rt::node_stderr!("[mixdog-remote-screen] start-failed {line}");
        }
        _ => tracing::debug!(%event, "phone screen"),
    }
}

/// A session's start error as a word of this PC's: a known refusal, else `other:<UTF-16 length>`.
fn start_error_word(error: &str) -> String {
    const DENIED: [&str; 8] = ["already-started", "unauthorized", "display-removed", "error", "user", "viewer-left", "revoked", "stopped"];
    if let Some(reason) = error.strip_prefix("remote screen denied: ") {
        return format!("denied:{}", DENIED.iter().find(|known| **known == reason).unwrap_or(&"other"));
    }
    if error == "remote screen display is too small to stream" {
        return "display-too-small".to_owned();
    }
    format!("other:{}", error.encode_utf16().count())
}

pub(super) struct Parts {
    pub host: Arc<dyn HostChannel>,
    pub registry: Arc<DeviceRegistry>,
    pub pool: Arc<ComputerSessionPool>,
    pub binary: PathBuf,
    pub cwd: AbsPath,
    pub manager: Arc<dyn ProcessManager>,
    pub pc_access: Arc<PcAccessService>,
    pub helper: PcHelper,
    pub blobs: Arc<dyn ComputerBlobs>,
}

/// The phone's screen sources with what the live view and the desktop's reports ask of them.
pub(super) struct ScreenService {
    sources: Arc<ScreenSources>,
    registry: Arc<DeviceRegistry>,
    /// The connections granted now: a grant is made once however many screen signals the connection sends.
    granted: Mutex<HashSet<u64>>,
    /// The desktop that shows the pill.
    host: Arc<dyn HostChannel>,
    stops: Arc<IndicatorStops>,
    /// Where the sessions report to the live view, once it binds them.
    sink: Arc<SinkCell>,
}

impl ScreenService {
    pub(super) fn new(parts: Parts) -> Arc<Self> {
        let Parts { host, registry, pool, binary, cwd, manager, pc_access, helper, blobs } = parts;
        let stops = Arc::new(IndicatorStops::default());
        let sink = Arc::new(SinkCell::default());
        let sources = Arc::new(ScreenSources::new(ScreenSourcesDeps {
            backend: pool.backend(""),
            displays: Some(Arc::new(HostDisplays::new(host.clone()))),
            installer: helper,
            input_host: Arc::new(move || {
                Arc::new(InputHost { input: Arc::new(ScreenInput::new(manager.clone(), ScreenInputConfig::new(binary.clone(), cwd.clone()))) })
                    as Arc<dyn ScreenInputHost>
            }),
            indicator: {
                let (host, stops) = (host.clone(), stops.clone());
                Arc::new(move || Arc::new(DesktopIndicator::new(host.clone(), stops.clone())) as Arc<dyn ScreenIndicatorPort>)
            },
            pc_access: Some(Arc::new(CorePcAccess { service: pc_access, admin: Arc::new(AccountAdmin::default()) })),
            pixels: Some(Arc::new(HostPixels { desktop: host.clone(), blobs, origin: Instant::now() })),
            sink: sink.clone(),
            log: Arc::new(screen_log),
        }));
        Arc::new(Self { sources, registry, granted: Mutex::default(), host, stops, sink })
    }

    pub(super) async fn stop_for_quit(&self) {
        self.sources.stop_for_quit().await;
    }

    fn authorized_grants(&self, connection: ConnectionId) -> Result<(MutexGuard<'_, HashSet<u64>>, String), String> {
        let granted = lock(&self.granted);
        let ended = match self.registry.describe(connection.0).filter(|peer| !peer.credential.is_empty()) {
            None => ScreenEnd::ViewerLeft,
            Some(_) if self.registry.screen_revoked(connection.0) => ScreenEnd::Revoked,
            Some(device) => return Ok((granted, device.device)),
        };
        drop(granted);
        self.withdraw(connection, ended);
        Err("remote screen access denied".to_owned())
    }
}

#[async_trait]
impl PhoneScreens for ScreenService {
    async fn displays(&self) -> Result<Value, String> {
        Ok(Value::Array(self.sources.displays().await))
    }

    async fn grant(&self, connection: ConnectionId) -> Result<(), String> {
        {
            let (mut granted, label) = self.authorized_grants(connection)?;
            if granted.contains(&connection.0) {
                return Ok(());
            }
            let id = connection.0.to_string();
            self.sources.grant(&id, &id, &label)?;
            granted.insert(connection.0);
        }
        // The monitors are listed before the phone's `ready` is forwarded: the sources take them from the desktop (a list is not
        // read by the grant), and a session needs its display listed to start.
        self.sources.displays().await;
        let (granted, _) = self.authorized_grants(connection)?;
        if !granted.contains(&connection.0) {
            return Err("remote screen access denied".to_owned());
        }
        Ok(())
    }

    fn withdraw(&self, connection: ConnectionId, ended: ScreenEnd) {
        if lock(&self.granted).remove(&connection.0) {
            self.sources.withdraw(
                &connection.0.to_string(),
                match ended {
                    ScreenEnd::ViewerLeft => ScreenAccessEnd::ViewerLeft,
                    ScreenEnd::Revoked => ScreenAccessEnd::Revoked,
                },
            );
        }
    }

    fn resolve(&self, screen_id: &str, connection: ConnectionId, ready: bool) -> Option<Arc<ScreenViewer>> {
        self.sources.resolve(screen_id, &connection.0.to_string(), ready)
    }

    fn capture(&self, screen_id: &str) -> Result<Box<dyn MediaFrameSource>, String> {
        // A word for the log: the error's text can quote the phone's screen id.
        self.sources.capture(screen_id).map_err(|error| {
            use mixdog_core_api::domain::computer::ComputerError;
            match error {
                ComputerError::Unavailable { .. } => "capture unavailable",
                ComputerError::InvalidInput { .. } => "capture refused the display",
                ComputerError::Denied => "capture denied",
                ComputerError::Cancelled => "capture cancelled",
                ComputerError::Failed { .. } => "capture failed",
            }
            .to_owned()
        })
    }

    fn attach(&self, sink: Arc<dyn ScreenSink>) {
        if self.sink.target.set(sink).is_err() {
            tracing::error!("the screen sessions were bound to the live view twice");
        }
    }
}

impl ScreenEvents for ScreenService {
    fn displays_changed(&self) {
        // Re-reads the monitors and renews every session's geometry.
        let sources = self.sources.clone();
        mixdog_rt::spawn("screen-displays-changed", TaskClass::Work, async move { sources.displays_changed().await });
    }

    fn indicator_stopped(&self, screen_id: &str) {
        self.stops.stopped(screen_id);
    }
}

impl ConnectionOwner for ScreenService {
    /// The desktop closes the pill with its connection: a session it showed there would go on with no Stop at this PC, so it ends.
    fn connection_closed(&self, _connection: ConnectionId) {
        self.stops.detached(self.host.claim_generation(HostCapability::Browser, INDICATOR));
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The pill

type OnStop = Arc<dyn Fn() + Send + Sync>;

struct Place {
    stop: OnStop,
    /// The desktop's claim that shows it, once it said so ([`HostChannel::claim_generation`]).
    claim: Option<Option<u64>>,
}

/// One request to the desktop, a `show` with its session's Stop.
type PillRequest = (ScreenIndicatorParams, Option<OnStop>);

/// The Stop of each session's place on the pill, by the display it shows (one session per display), and the requests of every session:
/// the desktop knows a place by its display only, so they go out in the order made, whichever session made them.
#[derive(Default)]
pub(super) struct IndicatorStops {
    stops: Mutex<HashMap<String, Place>>,
    queue: Mutex<Option<mpsc::UnboundedSender<PillRequest>>>,
}

impl IndicatorStops {
    /// The session of `stop` takes the display's place and has it shown.
    fn show(self: &Arc<Self>, host: &Arc<dyn HostChannel>, params: ScreenIndicatorParams, stop: OnStop) {
        let mut stops = lock(&self.stops);
        stops.insert(params.screen_id.clone(), Place { stop: stop.clone(), claim: None });
        self.send(host, (params, Some(stop)));
    }

    /// `params` of the session of `stop`, dropped once a newer session has the display's place: it would change that one's pill.
    fn change(self: &Arc<Self>, host: &Arc<dyn HostChannel>, params: ScreenIndicatorParams, stop: &OnStop) {
        let mut stops = lock(&self.stops);
        if !stops.get(&params.screen_id).is_some_and(|held| Arc::ptr_eq(&held.stop, stop)) {
            return;
        }
        if matches!(params.state, ScreenIndicatorState::Hide) {
            stops.remove(&params.screen_id);
        }
        self.send(host, (params, None));
    }

    /// Called with `stops` held, so the requests are queued in the order the places changed.
    fn send(self: &Arc<Self>, host: &Arc<dyn HostChannel>, request: PillRequest) {
        let mut queue = lock(&self.queue);
        let sender = queue.get_or_insert_with(|| {
            let (sender, mut requests) = mpsc::unbounded_channel::<PillRequest>();
            // Weak: the queue ends with its owner.
            let (host, places) = (host.clone(), Arc::downgrade(self));
            mixdog_rt::spawn("screen-indicator", TaskClass::Work, async move {
                let mut unanswered = FuturesUnordered::new();
                loop {
                    let request = tokio::select! {
                        request = requests.recv() => request,
                        Some(()) = unanswered.next() => continue,
                    };
                    let Some((params, show)) = request else { return };
                    let mut asked: BoxFuture<'static, ()> = Box::pin(ask_desktop(host.clone(), places.clone(), params, show));
                    // The first poll sends the request: they leave in the order made, and none waits for the answer to another.
                    if poll_fn(|cx| Poll::Ready(asked.as_mut().poll(cx))).await.is_pending() {
                        unanswered.push(asked);
                    }
                }
            });
            sender
        });
        let _ = sender.send(request);
    }

    /// The desktop of `claim` shows `stop`'s place, unless a newer session took the display since.
    fn shown(&self, screen_id: &str, stop: &OnStop, claim: Option<u64>) {
        if let Some(place) = lock(&self.stops).get_mut(screen_id).filter(|place| Arc::ptr_eq(&place.stop, stop)) {
            place.claim = Some(claim);
        }
    }

    /// `serving` is the claim that shows the pill now: every session shown by another ends.
    fn detached(&self, serving: Option<u64>) {
        let gone: Vec<OnStop> =
            lock(&self.stops).values().filter(|place| place.claim.is_some_and(|claim| claim != serving)).map(|place| place.stop.clone()).collect();
        for stop in gone {
            stop();
        }
    }

    /// The pill's Stop for `screen_id`: its session ends. None shown: nothing to end.
    pub(super) fn stopped(&self, screen_id: &str) {
        let stop = lock(&self.stops).get(screen_id).map(|place| place.stop.clone());
        if let Some(stop) = stop {
            stop();
        }
    }
}

/// Sends one request to the desktop. A `show` it refuses, or does not answer in time, ends its session, whose `hide` takes down a pill
/// that still comes.
async fn ask_desktop(host: Arc<dyn HostChannel>, places: Weak<IndicatorStops>, params: ScreenIndicatorParams, show: Option<OnStop>) {
    let Ok(value) = serde_json::to_value(&params) else { return };
    let claim = host.claim_generation(HostCapability::Browser, INDICATOR);
    let request = host.request(HostCapability::Browser, INDICATOR, value);
    let Some(on_stop) = show else {
        if let Err(error) = request.await {
            tracing::debug!(?error, "the desktop did not take the screen indicator");
        }
        return;
    };
    let answer = mixdog_rt::time::timeout(SHOW_ANSWER_LIMIT, request).await;
    let taken = matches!(answer, Ok(Ok(_)));
    if !taken {
        tracing::debug!(?answer, "the desktop does not show the screen indicator");
    }
    let Some(places) = places.upgrade() else { return };
    places.shown(&params.screen_id, &on_stop, claim);
    // Nobody at this PC could see or stop a session that no desktop shows (none connected, one that cannot or does not say, or one that
    // left as it answered): it ends.
    if !taken || host.claim_generation(HostCapability::Browser, INDICATOR) != claim {
        on_stop();
    }
}

struct Shown {
    screen_id: String,
    label: String,
    on_stop: OnStop,
}

/// One session's place on the desktop's pill (`host/screen/indicator`).
pub(super) struct DesktopIndicator {
    host: Arc<dyn HostChannel>,
    stops: Arc<IndicatorStops>,
    shown: Mutex<Option<Shown>>,
}

impl DesktopIndicator {
    pub(super) fn new(host: Arc<dyn HostChannel>, stops: Arc<IndicatorStops>) -> Self {
        Self { host, stops, shown: Mutex::new(None) }
    }
}

impl ScreenIndicatorPort for DesktopIndicator {
    fn show(&self, state: IndicatorState) {
        let IndicatorState { client_label, controlling, screen_id, on_stop } = state;
        *lock(&self.shown) = Some(Shown { screen_id: screen_id.clone(), label: client_label.clone(), on_stop: on_stop.clone() });
        self.stops.show(
            &self.host,
            ScreenIndicatorParams { state: ScreenIndicatorState::Show, screen_id, client_label: Some(client_label), controlling: Some(controlling) },
            on_stop,
        );
    }

    fn update(&self, controlling: bool) {
        let shown = lock(&self.shown);
        let Some(shown) = shown.as_ref() else { return };
        self.stops.change(
            &self.host,
            ScreenIndicatorParams {
                state: ScreenIndicatorState::Update,
                screen_id: shown.screen_id.clone(),
                client_label: Some(shown.label.clone()),
                controlling: Some(controlling),
            },
            &shown.on_stop,
        );
    }

    fn hide(&self) {
        let Some(shown) = lock(&self.shown).take() else { return };
        self.stops.change(
            &self.host,
            ScreenIndicatorParams { state: ScreenIndicatorState::Hide, screen_id: shown.screen_id, client_label: None, controlling: None },
            &shown.on_stop,
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Input

/// One session's input host: its own `mixdog-computer --screen-input` process.
struct InputHost {
    input: Arc<ScreenInput>,
}

impl ScreenInputHost for InputHost {
    fn start(&self) -> BoxFuture<'static, Result<(), String>> {
        let input = self.input.clone();
        Box::pin(async move { input.start().await.map_err(|error| error.code) })
    }

    fn input(&self, op: InputOp) -> BoxFuture<'static, Result<Vec<String>, String>> {
        let input = self.input.clone();
        Box::pin(async move { input.apply(&op).await.map(|()| Vec::new()).map_err(|error| error.code) })
    }

    fn cursor(&self) -> BoxFuture<'static, Result<Vec<String>, String>> {
        let input = self.input.clone();
        Box::pin(async move { input.cursor().await.map(|(x, y)| vec![x.to_string(), y.to_string()]).map_err(|error| error.code) })
    }

    fn desktop(&self) -> Option<InputDesktop> {
        self.input.desktop_watch().borrow().clone()
    }

    fn session(&self) -> Option<u32> {
        self.input.session()
    }

    fn on_desktop(&self, listener: Arc<dyn Fn(&InputDesktop) + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        let mut watch = self.input.desktop_watch();
        let task = mixdog_rt::spawn("screen-input-desktop", TaskClass::Work, async move {
            while watch.changed().await.is_ok() {
                let current = watch.borrow_and_update().clone();
                if let Some(current) = current {
                    listener(&current);
                }
            }
        });
        Box::new(move || task.abort())
    }

    fn on_exit(&self, listener: Arc<dyn Fn(&()) + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        let mut watch = self.input.exit_watch();
        let task = mixdog_rt::spawn("screen-input-exit", TaskClass::Work, async move {
            while watch.changed().await.is_ok() {
                listener(&());
            }
        });
        Box::new(move || task.abort())
    }

    fn stop(&self) -> BoxFuture<'static, ()> {
        let input = self.input.clone();
        Box::pin(async move { input.stop().await })
    }

    fn kill(&self) {
        let input = self.input.clone();
        mixdog_rt::spawn("screen-input-kill", TaskClass::Work, async move { input.kill().await });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// PC access

/// The install state of PC access as the phone's screen control names it.
fn install_state(state: HelperState) -> InstallState {
    match state {
        HelperState::Installed => InstallState::Installed,
        HelperState::Outdated => InstallState::Outdated,
        HelperState::NotInstalled => InstallState::NotInstalled,
        HelperState::NotEnrolled => InstallState::NotEnrolled,
        HelperState::OtherUser => InstallState::OtherUser,
        HelperState::Unavailable => InstallState::Unavailable,
    }
}

/// How a password request ended as the phone is told: `busy`, or the installer's outcome name.
fn answered(answer: CredentialAnswer) -> PcAccessAnswer {
    let outcome = match answer.outcome {
        CredentialOutcome::Busy => "busy".to_owned(),
        CredentialOutcome::Ran(kind) => kind.name().to_owned(),
    };
    PcAccessAnswer { outcome, state: install_state(answer.state), detail: answer.detail }
}

struct CorePcAccess {
    service: Arc<PcAccessService>,
    admin: Arc<AccountAdmin>,
}

impl ScreenPcAccessPort for CorePcAccess {
    fn account_is_admin(&self) -> BoxFuture<'static, Result<Option<bool>, String>> {
        let admin = self.admin.clone();
        Box::pin(async move { Ok(admin.is_admin().await) })
    }

    fn approve_with_credential(
        &self,
        client_id: String,
        public_key: String,
        credential: Credential,
        cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> BoxFuture<'static, Result<PcAccessAnswer, String>> {
        let service = self.service.clone();
        Box::pin(async move {
            let credential = PcCredential { user: credential.user, password: credential.password };
            service.approve_with_credential(CredentialRequest { client_id, public_key, credential, cancelled }).await.map(answered)
        })
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PixelsReply {
    blob: BlobRef,
    capture_width: u32,
    capture_height: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlobRef {
    digest: String,
    byte_length: u64,
    mime_type: String,
}

/// The desktop's capture of one display (`host/computer/pixels`): the JPEG it uploaded to the core's blob store, read back as a
/// frame whose size is the capture's.
struct HostPixels {
    desktop: Arc<dyn HostChannel>,
    blobs: Arc<dyn ComputerBlobs>,
    origin: Instant,
}

impl DisplayPixels for HostPixels {
    fn frame(&self, display: DisplayId) -> BoxFuture<'static, Result<VideoFrame, MediaError>> {
        let (desktop, blobs, origin) = (self.desktop.clone(), self.blobs.clone(), self.origin);
        let unavailable = |reason: String| MediaError::Unavailable { reason };
        Box::pin(async move {
            let request = json!({
                "target": { "kind": "display", "displayId": display.0.to_string(), "index": display.0 },
                "backend": "screen",
                "maxWidth": PIXELS_MAX_WIDTH,
                "format": "jpeg",
                "quality": PIXELS_QUALITY,
            });
            let reply =
                desktop.request(HostCapability::Computer, Method("host/computer/pixels"), request).await.map_err(|error| unavailable(format!("{error:?}")))?;
            let reply: PixelsReply = serde_json::from_value(reply).map_err(|_| unavailable("the desktop's capture reply is malformed".to_owned()))?;
            if reply.capture_width == 0 || reply.capture_height == 0 || reply.blob.mime_type != "image/jpeg" {
                return Err(unavailable("the desktop's capture is not a JPEG with a size".to_owned()));
            }
            let bytes = blobs.read(&reply.blob.digest).await.map_err(|error| unavailable(format!("{error:?}")))?;
            if bytes.is_empty() || bytes.len() as u64 != reply.blob.byte_length {
                return Err(unavailable("the desktop's capture is not the length it stored".to_owned()));
            }
            Ok(VideoFrame {
                width: reply.capture_width,
                height: reply.capture_height,
                stride: 0,
                format: PixelFormat::Jpeg,
                data: Bytes::from(bytes),
                seq: 0,
                captured_at: origin.elapsed(),
            })
        })
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The viewer's side

/// The live view's side of every session, handed to the sources before the live view binds them: what a session reports goes on to
/// it. No session exists before the live view resolved one, so nothing is reported before it is bound.
#[derive(Default)]
struct SinkCell {
    target: OnceLock<Arc<dyn ScreenSink>>,
}

impl ScreenSink for SinkCell {
    fn for_session(&self, id: u64) -> Option<Arc<dyn ScreenSink>> {
        self.target.get()?.for_session(id)
    }

    fn geometry_changed(&self, key: &str, geometry: Option<Value>) {
        if let Some(target) = self.target.get() {
            target.geometry_changed(key, geometry);
        }
    }

    fn capture_changed(&self, key: &str) {
        if let Some(target) = self.target.get() {
            target.capture_changed(key);
        }
    }

    fn channel_push(&self, key: &str, message: Value) {
        if let Some(target) = self.target.get() {
            target.channel_push(key, message);
        }
    }

    fn drawn_track(&self, key: &str, drawn: bool) {
        if let Some(target) = self.target.get() {
            target.drawn_track(key, drawn);
        }
    }

    fn frame(&self, key: &str, frame: ScreenFrame) {
        if let Some(target) = self.target.get() {
            target.frame(key, frame);
        }
    }
}

#[cfg(test)]
#[path = "compose_screen_service_tests.rs"]
mod tests;
