//! Video on the `openrouter` and `nano-gpt` gateway lanes, a submit + poll job on each. OpenRouter takes
//! the clip at POST `{base}/videos` and reports it at `{base}/videos/{id}` until it is `completed`, read
//! from `{base}/videos/{id}/content` with the same bearer, or `failed`, `cancelled` or `expired`. NanoGPT
//! takes it at POST `/api/generate-video` and reports it at `/api/video/status` until it is completed, at
//! a public address, or failed or canceled.

use std::time::Duration;

use mixdog_js::{js_trim, slice_utf16, to_number_of, value_to_string};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::adapter_http::{JsonPost, PostReply};
use super::catalog_fetch::Auth;
use super::download::{AdapterError, Limits, PublicFetch, download_bearer_media, download_public_media, parse_json_body};
use super::gemini_image::encode_uri_component;
use super::image_api::truthy;
use super::lanes::LaneError;
use super::provider_run::{ProviderRun, StatusChecks};
use super::references::{References, Target, account_of};
use super::upstream::upstream_error;
use super::usage::{reported_usage, video_job_usage};
use super::xai::{GeneratedVideo, Pacer};

const POLL_INTERVAL_MS: u64 = 4_000;
const START_TIMEOUT: Duration = Duration::from_secs(60);
const TOTAL_TIMEOUT_MS: i64 = 900_000;
/// Each poll needs its own ceiling: one hung request would otherwise keep the loop from its deadline check.
const POLL_REQUEST_TIMEOUT_MS: i64 = 60_000;

fn media(message: String, code: &'static str, status: u16) -> AdapterError {
    LaneError { message, code, status }.into()
}

fn is_ok(reply: &PostReply) -> bool {
    (200..300).contains(&reply.status)
}

fn read_error(reply: &PostReply) -> String {
    slice_utf16(&reply.body, 400)
}

/// The value picked for a setting the model offers; Auto and nothing leave it to the model.
fn picked(options: &Value, controls: &Value, option: &str) -> Option<String> {
    controls.get(option)?;
    let value = options.get(option).filter(|value| truthy(Some(value))).map(value_to_string)?;
    let value = js_trim(&value);
    (!value.is_empty() && value != "auto").then(|| value.to_owned())
}

fn seconds(options: &Value, controls: &Value) -> Option<i64> {
    controls.get("durations").or_else(|| controls.get("durationRange"))?;
    let wanted = to_number_of(options.get("duration"));
    (wanted.is_finite() && wanted >= 1.0).then(|| wanted.trunc() as i64)
}

fn sound(options: &Value, controls: &Value) -> Option<bool> {
    controls.get("audio")?;
    match options.get("audio").and_then(Value::as_str) {
        Some("on") => Some(true),
        Some("off") => Some(false),
        _ => None,
    }
}

/// What a failed job says of itself, in its own words.
fn reason(value: Option<&Value>) -> Option<String> {
    let value = value.filter(|value| truthy(Some(value)))?;
    let text = match value {
        Value::Object(object) => object.get("message").filter(|message| truthy(Some(message))).map_or_else(|| value.to_string(), value_to_string),
        other => value_to_string(other),
    };
    Some(slice_utf16(&text, 400))
}

fn with_usage(mut error: AdapterError, usage: &Value) -> AdapterError {
    error.usage = reported_usage(Some(usage.clone())).map(Box::new);
    error
}

#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
fn parse_poll_body(poll: &PostReply, label: &str) -> Result<Value, AdapterError> {
    parse_json_body(&poll.body).map_err(|_| {
        let snippet = read_error(poll);
        let suffix = if snippet.is_empty() { String::new() } else { format!(": {snippet}") };
        media(format!("{label} poll returned invalid JSON{suffix}"), "MEDIA_UPSTREAM_FAILED", 502)
    })
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status.to_ascii_lowercase().as_str(), "failed" | "cancelled" | "canceled" | "expired" | "error" | "rejected")
}

/// A reply that ends the run without a result, or one that names no terminal state of it: only a documented terminal
/// status ends the run, while an ambiguous reply or unknown state is retried within the poll budget.
fn poll_failure(label: &str, status: Option<&str>, said: Option<String>, cost: Option<&Value>) -> AdapterError {
    let run_ended = status.is_some_and(is_terminal_status);
    let message = match (status, said) {
        (Some(status), Some(said)) => format!("{label} {status}: {said}"),
        (Some(status), None) => format!("{label} {status}"),
        (None, Some(said)) => format!("{label} poll failed: {said}"),
        (None, None) => format!("{label} poll returned no status"),
    };
    AdapterError { run_ended, ..with_usage(media(message, "MEDIA_UPSTREAM_FAILED", 502), &video_job_usage(cost, None, None)) }
}

/// Waits for the next poll: a canceled job or a spent budget ends the wait instead.
#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
async fn next_turn(pacer: &dyn Pacer, deadline: i64, label: &str, checks: &StatusChecks, cancel: &CancellationToken) -> Result<Duration, AdapterError> {
    if cancel.is_cancelled() {
        return Err(media("canceled".to_owned(), "MEDIA_CANCELED", 499));
    }
    if pacer.now() > deadline {
        return Err(checks.over(label));
    }
    pacer.sleep(POLL_INTERVAL_MS).await;
    let remaining = (deadline - pacer.now()).max(1);
    Ok(Duration::from_millis(remaining.min(POLL_REQUEST_TIMEOUT_MS) as u64))
}

/// Starts one video and follows it to its end, for a caller that keeps no record of the run between the two.
#[allow(clippy::too_many_arguments, reason = "the adapter's own parameters, one per field of the lane's call")]
#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
pub async fn generate_video(
    http: &dyn JsonPost,
    public: &dyn PublicFetch,
    pacer: &dyn Pacer,
    auth: &Auth,
    lane: &str,
    model: (&str, &Value),
    prompt: &str,
    options: &Value,
    references: &References,
    cancel: &CancellationToken,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<GeneratedVideo, AdapterError> {
    let run = start_video(http, auth, lane, model, prompt, options, references, cancel).await?;
    collect_video(http, public, pacer, auth, lane, &run, cancel, on_progress).await
}

/// Starts one video on a gateway lane and answers the run. `controls` is what the model renders: only the settings it
/// names are sent, and its frames bound the pictures, which are refused before any is read.
#[allow(clippy::too_many_arguments, reason = "the adapter's own parameters, one per field of the lane's call")]
#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
pub async fn start_video(
    http: &dyn JsonPost,
    auth: &Auth,
    lane: &str,
    (model, controls): (&str, &Value),
    prompt: &str,
    options: &Value,
    references: &References,
    cancel: &CancellationToken,
) -> Result<ProviderRun, AdapterError> {
    let frames = controls["maxReferences"].as_u64().unwrap_or(0) as usize;
    if references.len() > frames {
        let message = match frames {
            0 => "This model makes a video from words alone. Remove the pictures and try again.".to_owned(),
            1 => format!("This model takes one picture, its first frame; {} were given. Remove {} and try again.", references.len(), references.len() - 1),
            _ => format!(
                "This model takes a first and a last frame; {} pictures were given. Remove {} and try again.",
                references.len(),
                references.len() - frames
            ),
        };
        return Err(media(message, "MEDIA_TOO_MANY_REFERENCES", 400));
    }
    if references.len() < controls["minReferences"].as_u64().unwrap_or(0) as usize {
        return Err(media("This model starts from a picture. Attach one as its first frame and try again.".to_owned(), "MEDIA_OPTION_UNSUPPORTED", 400));
    }
    if lane == "openrouter" {
        start_openrouter(http, auth, (model, controls), prompt, options, references, cancel).await
    } else {
        start_nano_gpt(http, auth, (model, controls), prompt, options, references, cancel).await
    }
}

/// Follows a started run to its end and downloads what it made.
#[allow(clippy::too_many_arguments, reason = "one poll loop's whole input")]
#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
pub async fn collect_video(
    http: &dyn JsonPost,
    public: &dyn PublicFetch,
    pacer: &dyn Pacer,
    auth: &Auth,
    lane: &str,
    run: &ProviderRun,
    cancel: &CancellationToken,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<GeneratedVideo, AdapterError> {
    if lane == "openrouter" {
        collect_openrouter(http, public, pacer, auth, run, cancel, on_progress).await
    } else {
        collect_nano_gpt(http, public, pacer, auth, run, cancel, on_progress).await
    }
}

const OPENROUTER: &str = "OpenRouter video";
const NANO_GPT: &str = "NanoGPT video";

fn openrouter_headers(auth: &Auth) -> [(String, String); 2] {
    [("Content-Type".to_owned(), "application/json".to_owned()), ("Authorization".to_owned(), format!("Bearer {}", auth.token))]
}

fn nano_gpt_headers(auth: &Auth) -> [(String, String); 2] {
    [("Content-Type".to_owned(), "application/json".to_owned()), ("x-api-key".to_owned(), auth.token.clone())]
}

/// NanoGPT's video routes sit beside the versioned API the catalog and images use.
fn nano_gpt_api(auth: &Auth) -> &str {
    auth.base_url.strip_suffix("/v1").unwrap_or(&auth.base_url)
}

#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
async fn start_openrouter(
    http: &dyn JsonPost,
    auth: &Auth,
    (model, controls): (&str, &Value),
    prompt: &str,
    options: &Value,
    references: &References,
    cancel: &CancellationToken,
) -> Result<ProviderRun, AdapterError> {
    const LABEL: &str = OPENROUTER;
    let endpoint = format!("{}/videos", auth.base_url);
    let account = account_of(auth);
    let pictures = references.prepare(&Target { endpoint: &endpoint, account: &account, model, operation: "video-reference" }).await?;
    let duration = seconds(options, controls);
    let resolution = picked(options, controls, "resolution");
    let mut body = Map::new();
    body.insert("model".into(), json!(model));
    body.insert("prompt".into(), json!(prompt));
    if let Some(duration) = duration {
        body.insert("duration".into(), json!(duration));
    }
    if let Some(resolution) = &resolution {
        body.insert("resolution".into(), json!(resolution));
    }
    if let Some(aspect) = picked(options, controls, "aspectRatio") {
        body.insert("aspect_ratio".into(), json!(aspect));
    }
    if let Some(on) = sound(options, controls) {
        body.insert("generate_audio".into(), json!(on));
    }
    if !pictures.is_empty() {
        let frames: Vec<Value> = pictures
            .iter()
            .zip(["first_frame", "last_frame"])
            .map(|(picture, frame)| json!({ "type": "image_url", "image_url": { "url": picture.data_url() }, "frame_type": frame }))
            .collect();
        body.insert("frame_images".into(), Value::Array(frames));
    }
    let started = http.post(&endpoint, &openrouter_headers(auth), &Value::Object(body), START_TIMEOUT, cancel).await.map_err(AdapterError::from_http)?;
    if !is_ok(&started) {
        return Err(upstream_error(LABEL, started.status, &read_error(&started)).into());
    }
    let id = parse_json_body(&started.body)?
        .get("id")
        .filter(|id| truthy(Some(id)))
        .map(value_to_string)
        .ok_or_else(|| media(format!("{LABEL} start returned no job id"), "MEDIA_UPSTREAM_FAILED", 502))?;
    Ok(ProviderRun { id, seconds: duration.map(|seconds| seconds as f64), resolution, paid_in_usd: true })
}

#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
async fn collect_openrouter(
    http: &dyn JsonPost,
    public: &dyn PublicFetch,
    pacer: &dyn Pacer,
    auth: &Auth,
    run: &ProviderRun,
    cancel: &CancellationToken,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<GeneratedVideo, AdapterError> {
    const LABEL: &str = OPENROUTER;
    let headers = openrouter_headers(auth);
    let duration = run.seconds.map(|seconds| seconds as i64);
    let job_url = format!("{}/videos/{}", auth.base_url, encode_uri_component(&run.id));
    let deadline = pacer.now() + TOTAL_TIMEOUT_MS;
    let mut checks = StatusChecks::default();
    loop {
        let timeout = next_turn(pacer, deadline, LABEL, &checks, cancel).await?;
        let Some(poll) = checks.reply("OpenRouter video poll", http.get(&job_url, &headers, timeout, cancel).await)? else { continue };
        let data = match parse_poll_body(&poll, LABEL) {
            Ok(data) => data,
            Err(error) => {
                checks.unread(error);
                continue;
            }
        };
        if let Some(progress) = data.get("progress").and_then(Value::as_f64) {
            on_progress(progress);
        }
        let cost = data.pointer("/usage/cost");
        match data.get("status").and_then(Value::as_str).map(js_trim).filter(|status| !status.is_empty()) {
            Some("completed") => {
                let usage = video_job_usage(cost, duration, run.resolution.as_deref());
                let limits = Limits { label: LABEL, ..Limits::default() };
                let bytes = download_bearer_media(public, &format!("{job_url}/content?index=0"), &auth.token, &limits, cancel)
                    .await
                    .map_err(|error| with_usage(error, &usage))?;
                return Ok(GeneratedVideo { bytes, mime: "video/mp4", duration_seconds: duration.map_or(Value::Null, |seconds| json!(seconds)), usage });
            }
            // Only a documented in-flight state waits silently; a terminal state ends the run, and anything ambiguous retries.
            Some("pending" | "in_progress") => {}
            Some(status) if is_terminal_status(status) => {
                let said = reason(data.get("error")).or_else(|| reason(data.get("message")));
                return Err(poll_failure(LABEL, Some(status), said, cost));
            }
            status => {
                let said = reason(data.get("error")).or_else(|| reason(data.get("message")));
                checks.unread(poll_failure(LABEL, status, said, cost));
            }
        }
    }
}

#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
async fn start_nano_gpt(
    http: &dyn JsonPost,
    auth: &Auth,
    (model, controls): (&str, &Value),
    prompt: &str,
    options: &Value,
    references: &References,
    cancel: &CancellationToken,
) -> Result<ProviderRun, AdapterError> {
    const LABEL: &str = NANO_GPT;
    let endpoint = format!("{}/generate-video", nano_gpt_api(auth));
    let account = account_of(auth);
    let pictures = references.prepare(&Target { endpoint: &endpoint, account: &account, model, operation: "video-reference" }).await?;
    let duration = seconds(options, controls);
    let resolution = picked(options, controls, "resolution");
    let mut body = Map::new();
    body.insert("model".into(), json!(model));
    body.insert("prompt".into(), json!(prompt));
    if let Some(duration) = duration {
        body.insert("duration".into(), json!(duration.to_string()));
    }
    if let Some(resolution) = &resolution {
        body.insert("resolution".into(), json!(resolution));
    }
    if let Some(aspect) = picked(options, controls, "aspectRatio") {
        body.insert("aspect_ratio".into(), json!(aspect));
    }
    if let Some(on) = sound(options, controls) {
        body.insert("generateAudio".into(), json!(on));
    }
    if let Some(first) = pictures.first() {
        body.insert("imageDataUrl".into(), json!(first.data_url()));
    }
    let started = http.post(&endpoint, &nano_gpt_headers(auth), &Value::Object(body), START_TIMEOUT, cancel).await.map_err(AdapterError::from_http)?;
    if !is_ok(&started) {
        return Err(upstream_error(LABEL, started.status, &read_error(&started)).into());
    }
    let start = parse_json_body(&started.body)?;
    let id = [start.get("runId"), start.get("id")]
        .into_iter()
        .flatten()
        .find(|id| truthy(Some(id)))
        .map(value_to_string)
        .ok_or_else(|| media(format!("{LABEL} start returned no run id"), "MEDIA_UPSTREAM_FAILED", 502))?;
    let paid_in_usd = start.get("paymentSource").and_then(Value::as_str).is_some_and(|source| source.eq_ignore_ascii_case("USD"));
    Ok(ProviderRun { id, seconds: duration.map(|seconds| seconds as f64), resolution, paid_in_usd })
}

#[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
async fn collect_nano_gpt(
    http: &dyn JsonPost,
    public: &dyn PublicFetch,
    pacer: &dyn Pacer,
    auth: &Auth,
    run: &ProviderRun,
    cancel: &CancellationToken,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<GeneratedVideo, AdapterError> {
    const LABEL: &str = NANO_GPT;
    let headers = nano_gpt_headers(auth);
    let duration = run.seconds.map(|seconds| seconds as i64);
    let status_url = format!("{}/video/status?requestId={}", nano_gpt_api(auth), encode_uri_component(&run.id));
    let deadline = pacer.now() + TOTAL_TIMEOUT_MS;
    let mut checks = StatusChecks::default();
    loop {
        let timeout = next_turn(pacer, deadline, LABEL, &checks, cancel).await?;
        let Some(poll) = checks.reply("NanoGPT video poll", http.get(&status_url, &headers, timeout, cancel).await)? else { continue };
        let reply = match parse_poll_body(&poll, LABEL) {
            Ok(reply) => reply,
            Err(error) => {
                checks.unread(error);
                continue;
            }
        };
        // The run is reported under `data`, or on the reply itself.
        let run_state = reply.get("data").filter(|data| data.is_object()).unwrap_or(&reply);
        if let Some(progress) = run_state.get("progress").and_then(Value::as_f64) {
            on_progress(progress);
        }
        let cost = if run.paid_in_usd { run_state.get("cost") } else { None };
        let status = run_state.get("status").and_then(Value::as_str).map(js_trim).filter(|status| !status.is_empty()).map(str::to_ascii_lowercase);
        match status.as_deref() {
            Some("completed") => {
                let usage = video_job_usage(cost, duration, run.resolution.as_deref());
                let address = [run_state.pointer("/output/video/url"), run_state.get("videoUrl")].into_iter().flatten().find(|url| truthy(Some(url)));
                let Some(address) = address.map(value_to_string) else {
                    let error = with_usage(media(format!("{LABEL} finished without an address"), "MEDIA_EMPTY_RESULT", 502), &usage);
                    return Err(AdapterError { run_ended: true, ..error });
                };
                let limits = Limits { label: LABEL, ..Limits::default() };
                let bytes = download_public_media(public, &address, &limits, cancel).await.map_err(|error| with_usage(error, &usage))?;
                return Ok(GeneratedVideo { bytes, mime: "video/mp4", duration_seconds: duration.map_or(Value::Null, |seconds| json!(seconds)), usage });
            }
            // Only a documented in-flight state waits silently; a terminal state ends the run, and anything ambiguous retries.
            Some("in_queue" | "in_progress" | "pending" | "processing") => {}
            Some(status) if is_terminal_status(status) => {
                let said = reason(run_state.get("userFriendlyError")).or_else(|| reason(run_state.get("error"))).or_else(|| reason(run_state.get("message")));
                return Err(poll_failure(LABEL, Some(status), said, cost));
            }
            status => {
                let said = reason(run_state.get("userFriendlyError"))
                    .or_else(|| reason(run_state.get("error")))
                    .or_else(|| reason(reply.get("userFriendlyError")))
                    .or_else(|| reason(reply.get("error")))
                    .or_else(|| reason(reply.get("message")));
                checks.unread(poll_failure(LABEL, status, said, cost));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

    use async_trait::async_trait;

    use super::*;
    use crate::media::adapter_http::BytesReply;
    use crate::media::catalog_fetch::HttpFailure;
    use crate::media::download::PublicResponse;

    struct StubHttp {
        replies: Mutex<VecDeque<PostReply>>,
        gets: AtomicUsize,
    }

    impl StubHttp {
        fn with(replies: Vec<PostReply>) -> Self {
            Self { replies: Mutex::new(replies.into()), gets: AtomicUsize::new(0) }
        }
    }

    #[async_trait]
    impl JsonPost for StubHttp {
        async fn post(&self, _: &str, _: &[(String, String)], _: &Value, _: Duration, _: &CancellationToken) -> Result<PostReply, HttpFailure> {
            Ok(self.replies.lock().unwrap().pop_front().expect("post reply"))
        }
        async fn post_for_bytes(&self, _: &str, _: &[(String, String)], _: &Value, _: Duration, _: &CancellationToken) -> Result<BytesReply, HttpFailure> {
            unreachable!()
        }
        async fn get(&self, _: &str, _: &[(String, String)], _: Duration, _: &CancellationToken) -> Result<PostReply, HttpFailure> {
            self.gets.fetch_add(1, Ordering::SeqCst);
            Ok(self.replies.lock().unwrap().pop_front().expect("get reply"))
        }
    }

    struct NoPublic;

    #[async_trait]
    impl PublicFetch for NoPublic {
        async fn get(&self, _: &str, _: &[(String, String)], _: &CancellationToken) -> Result<Box<dyn PublicResponse>, AdapterError> {
            unreachable!()
        }
    }

    struct FastPacer(AtomicI64);

    #[async_trait]
    impl Pacer for FastPacer {
        fn now(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
        async fn sleep(&self, ms: u64) {
            self.0.fetch_add(ms as i64, Ordering::SeqCst);
        }
    }

    fn reply(status: u16, body: impl Into<String>) -> PostReply {
        PostReply { status, headers: Vec::new(), body: body.into() }
    }

    fn auth() -> Auth {
        Auth { token: "tok".into(), base_url: "https://gw.example/v1".into(), ..Auth::default() }
    }

    #[tokio::test]
    async fn poll_replies_with_terminal_status_fail_immediately() {
        let cancel = CancellationToken::new();
        let none = References::new(Vec::new(), 0);

        for (lane, start, poll, expected) in [
            (
                "openrouter",
                json!({"id": "j1"}).to_string(),
                json!({"status": "error", "error": "permission denied"}).to_string(),
                "OpenRouter video error: permission denied",
            ),
            (
                "nano-gpt",
                json!({"runId": "r1"}).to_string(),
                json!({"data": {"status": "REJECTED", "message": "quota"}}).to_string(),
                "NanoGPT video rejected: quota",
            ),
        ] {
            let http = StubHttp::with(vec![reply(200, start), reply(200, poll)]);
            let pacer = FastPacer(AtomicI64::new(0));
            let error = generate_video(&http, &NoPublic, &pacer, &auth(), lane, ("m", &json!({})), "p", &json!({}), &none, &cancel, &|_| {}).await.unwrap_err();
            assert_eq!(error.message, expected);
            assert_eq!(error.code.as_deref(), Some("MEDIA_UPSTREAM_FAILED"));
            assert!(error.run_ended, "a documented terminal status ends the paid run");
            assert_eq!(http.gets.load(Ordering::SeqCst), 1, "fails on the first terminal poll");
        }
    }

    #[tokio::test]
    async fn ambiguous_poll_replies_are_retried_and_keep_the_paid_run() {
        let cancel = CancellationToken::new();
        let none = References::new(Vec::new(), 0);

        for (lane, start, poll, expected) in [
            (
                "openrouter",
                json!({"id": "j1"}).to_string(),
                json!({"message": "temporarily unavailable"}).to_string(),
                "OpenRouter video poll failed: temporarily unavailable",
            ),
            (
                "openrouter",
                json!({"id": "j1"}).to_string(),
                json!({"error": {"message": "job vanished"}}).to_string(),
                "OpenRouter video poll failed: job vanished",
            ),
            ("openrouter", json!({"id": "j1"}).to_string(), json!({}).to_string(), "OpenRouter video poll returned no status"),
            ("nano-gpt", json!({"runId": "r1"}).to_string(), json!({"error": "run expired"}).to_string(), "NanoGPT video poll failed: run expired"),
            ("nano-gpt", json!({"runId": "r1"}).to_string(), json!({"data": {}}).to_string(), "NanoGPT video poll returned no status"),
            ("openrouter", json!({"id": "j1"}).to_string(), json!({"status": "warming"}).to_string(), "OpenRouter video warming"),
        ] {
            let mut replies = vec![reply(200, start)];
            replies.extend((0..4).map(|_| reply(200, poll.clone())));
            let http = StubHttp::with(replies);
            let pacer = StepPacer(AtomicI64::new(0), 400_000);
            let error = generate_video(&http, &NoPublic, &pacer, &auth(), lane, ("m", &json!({})), "p", &json!({}), &none, &cancel, &|_| {}).await.unwrap_err();
            assert_eq!(error.message, expected);
            assert_eq!(error.code.as_deref(), Some("MEDIA_UPSTREAM_FAILED"));
            assert!(!error.run_ended, "an ambiguous poll must never drop the paid run");
            assert!(http.gets.load(Ordering::SeqCst) > 1, "ambiguous replies are retried");
        }
    }

    struct StepPacer(AtomicI64, i64);

    #[async_trait]
    impl Pacer for StepPacer {
        fn now(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
        async fn sleep(&self, _: u64) {
            self.0.fetch_add(self.1, Ordering::SeqCst);
        }
    }
}
