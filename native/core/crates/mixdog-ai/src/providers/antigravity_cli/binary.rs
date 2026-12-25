//! Managed `agy` binary installation, version resolution, SHA-512 verification,
//! pure-Rust `.tar.gz` extraction, and the user's update policy, idle-only switch and rollback.

use std::collections::BTreeSet;
use std::collections::HashMap;
use std::io::Cursor;
use std::io::Read;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::sync::PoisonError;
use std::time::Duration;

use flate2::read::GzDecoder;
use mixdog_fsio::ReadProof;
use mixdog_fsio::Unlaned;
use mixdog_fsio::WriteProof;
use mixdog_js::hex_encode as encode_hex;
use rand::RngCore;
use serde::Deserialize;
use serde::Serialize;
use sha2::Digest;
use sha2::Sha512;
use tokio::sync::watch;

use crate::oauth::CredentialIo;

use super::acp_wire::AcpClient;
use super::acp_wire::AcpLaunchConfig;
use super::acp_wire::AgentDefConfig;
use super::acp_wire::write_agent_definition;
use super::acp_wire::write_agent_definition_on_lane;
use super::credentials::sanitize_diagnostic;
use super::host::STARTUP_TIMEOUT;
use super::host::binary_hosts_idle;
use super::host::running_binaries;
use super::host::with_binary_switch_gate;

macro_rules! on_read_lane {
    ($io:expr, |$lane:ident| $body:expr) => {
        match $io {
            Some(io) => io.read_job(move |$lane| Ok($body)).await.map_err(|e| sanitize_diagnostic(&e.to_string())),
            None => {
                let $lane = &Unlaned;
                Ok::<_, String>($body)
            }
        }
    };
}

macro_rules! on_write_lane {
    ($io:expr, |$lane:ident| $body:expr) => {
        match $io {
            Some(io) => io.write_required(move |$lane| $body.map_err(std::io::Error::other)).await.map_err(|e| sanitize_diagnostic(&e.to_string())),
            None => {
                let $lane = &Unlaned;
                $body
            }
        }
    };
}

/// Base URL for Antigravity CLI release manifests.
pub const MANIFEST_BASE_URL: &str = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

/// Interval between background update checks (24 hours).
pub const UPDATE_INTERVAL_MS: u64 = 24 * 60 * 60 * 1000;

/// Per-chunk stall timeout for binary downloads (no total transfer deadline).
pub const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// Timeout for fetching the small JSON release manifest.
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Environment variable that overrides the managed `agy` binary path.
pub const BIN_ENV_OVERRIDE: &str = "MIXDOG_AGY_BIN";

/// Maximum extracted executable size accepted from a `.tar.gz` archive (512 MiB).
const MAX_TAR_ENTRY_BYTES: u64 = 512 * 1024 * 1024;

/// Maximum size of a release manifest JSON payload (64 KiB).
const MAX_MANIFEST_BYTES: usize = 64 * 1024;

const TAR_BLOCK_SIZE: usize = 512;

type InFlightResult = Result<(PathBuf, String), String>;
type InFlightTx = watch::Sender<Option<InFlightResult>>;

static IN_FLIGHT: LazyLock<Mutex<HashMap<PathBuf, InFlightTx>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Validated release manifest entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseManifest {
    pub version: String,
    pub url: String,
    pub sha512: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct InstallRecord {
    version: String,
    #[serde(rename = "checkedAt")]
    checked_at: u64,
    /// The build active before this one: the rollback target, published in the same rename as the active build.
    #[serde(rename = "previousVersion", default, skip_serializing_if = "Option::is_none")]
    previous_version: Option<String>,
}

const CONTROL_FILE: &str = "control.json";

const VERIFIED_FILE: &str = "verified.json";

const VALIDATE_AGENT_NAME: &str = "mixdog-binary-check";

const HELD: &str = "Antigravity CLI is held on its current build; release the hold before updating";

/// When the managed `agy` build may change without an explicit update.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdatePolicy {
    /// Background checks stage, verify and switch to a newer build once the hosts are idle.
    #[default]
    Auto,
    /// Only an explicit update installs a newer build.
    Manual,
    /// The active build stays until the user releases the hold.
    Hold,
}

impl UpdatePolicy {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "auto" => Some(Self::Auto),
            "manual" => Some(Self::Manual),
            "hold" => Some(Self::Hold),
            _ => None,
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// The user's control state for the managed binary, `<bin_dir>/control.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BinaryControl {
    #[serde(default)]
    policy: UpdatePolicy,
    /// Changes with every policy change and rollback; an update started under another generation is not committed.
    #[serde(default)]
    generation: u64,
    /// A verified build waiting for every host to be idle before it becomes active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_version: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pending_rollback: bool,
    /// The user asked for the pending build, so the manual policy does not stop it.
    #[serde(default, skip_serializing_if = "is_false")]
    pending_by_user: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latest_checked_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
    /// Why an existing `control.json` could not be read. Such a state holds the build and is never written back; only
    /// a policy choice or a rollback replaces it.
    #[serde(skip)]
    damaged: Option<String>,
}

impl BinaryControl {
    fn damaged(cause: impl std::fmt::Display) -> Self {
        let reason = format!("Antigravity CLI update settings are unreadable ({cause}); updates are held until a policy is chosen");
        Self { policy: UpdatePolicy::Hold, damaged: Some(reason), ..Self::default() }
    }
}

fn next_generation(current: u64) -> u64 {
    loop {
        let next = rand::rng().next_u64();
        if next != current {
            return next;
        }
    }
}

/// A change of the managed binary the user asked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgyBinaryAction {
    /// Reads the release manifest; switches a pending build if every host is idle.
    Check,
    /// Stages, verifies and switches to the manifest's build (pending until idle); refused on hold.
    Update,
    /// Switches back to the previous build (pending until idle) and holds it.
    Rollback,
    SetPolicy(UpdatePolicy),
}

impl AgyBinaryAction {
    /// The wire action: `check`, `update` or `rollback` without a policy, or `setPolicy` with `auto`, `manual` or `hold`.
    pub fn parse(action: &str, policy: Option<&str>) -> Option<Self> {
        match (action, policy) {
            ("check", None) => Some(Self::Check),
            ("update", None) => Some(Self::Update),
            ("rollback", None) => Some(Self::Rollback),
            ("setPolicy", Some(policy)) => UpdatePolicy::parse(policy).map(Self::SetPolicy),
            _ => None,
        }
    }
}

/// The managed binary as Settings › Providers shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyBinaryStatus {
    /// `MIXDOG_AGY_BIN` names the binary: nothing below describes what runs.
    pub external: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<u64>,
    pub policy: UpdatePolicy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_checked_at: Option<u64>,
    /// The manifest's build when it is newer than the installed one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_available: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_version: Option<String>,
    pub pending_rollback: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollback_version: Option<String>,
    /// Managed builds the in-process Antigravity hosts run now.
    pub running_versions: Vec<String>,
    pub hosts_idle: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Environment variables applied exclusively to `agy` subprocesses:
/// - `AGY_CLI_DISABLE_AUTO_UPDATE="true"` prevents detached `--bg-updater` spawning.
/// - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE="1"` forces isolated file-only OAuth storage even when macOS Keychain is unlocked (`agy` >= 1.5.16).
/// - `SSH_TTY="mixdog-agy-file-auth"` preserves isolated file-only OAuth storage on older `agy` versions.
pub fn agy_base_env() -> Vec<(&'static str, &'static str)> {
    vec![("AGY_CLI_DISABLE_AUTO_UPDATE", "true"), ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1"), ("SSH_TTY", "mixdog-agy-file-auth")]
}

/// Root directory for managed `agy` binary versions under `data_dir`.
pub fn agy_bin_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("acp-agents").join("bin").join("antigravity-cli")
}

/// Maps the current host OS, architecture, and Linux libc to the manifest platform key.
pub fn agy_platform_key() -> Result<String, String> {
    agy_platform_key_with_proof(&Unlaned)
}

fn agy_platform_key_with_proof<P: ReadProof>(proof: &P) -> Result<String, String> {
    let musl = detect_linux_musl_with_proof(proof, std::env::consts::OS, std::env::consts::ARCH);
    agy_platform_key_for(std::env::consts::OS, std::env::consts::ARCH, musl)
}

/// Maps an explicit `(os, arch, musl)` tuple to the release manifest platform key.
pub fn agy_platform_key_for(os: &str, arch: &str, musl: bool) -> Result<String, String> {
    let cpu = match arch {
        "x86_64" | "amd64" | "x64" => "amd64",
        "aarch64" | "arm64" => "arm64",
        _ => return Err(format!("Antigravity CLI has no release for {os}/{arch}")),
    };
    match os {
        "windows" | "win32" => Ok(format!("windows_{cpu}")),
        "macos" | "darwin" => Ok(format!("darwin_{cpu}")),
        "linux" if musl => Ok(format!("linux_{cpu}_musl")),
        "linux" => Ok(format!("linux_{cpu}")),
        _ => Err(format!("Antigravity CLI has no release for {os}/{arch}")),
    }
}

fn detect_linux_musl_with_proof<P: ReadProof>(proof: &P, os: &str, arch: &str) -> bool {
    if os != "linux" {
        return false;
    }
    let loader = match arch {
        "x86_64" | "amd64" | "x64" => "/lib/libc.musl-x86_64.so.1",
        "aarch64" | "arm64" => "/lib/libc.musl-aarch64.so.1",
        _ => return false,
    };
    mixdog_fsio::exists(proof, loader).unwrap_or(false)
}

fn binary_filename() -> &'static str {
    if cfg!(windows) { "agy.exe" } else { "agy" }
}

fn release_binary_path(bin_dir: &Path, version: &str) -> PathBuf {
    bin_dir.join(version).join(binary_filename())
}

/// Validates a release version string (`^[0-9][a-zA-Z0-9._-]*$`).
pub fn is_valid_version(version: &str) -> bool {
    let bytes = version.as_bytes();
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    first.is_ascii_digit() && rest.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Parses and validates a release manifest JSON document.
pub fn validate_manifest(raw: &str) -> Result<ReleaseManifest, String> {
    parse_manifest(raw).map(|(manifest, _)| manifest)
}

fn parse_manifest(raw: &str) -> Result<(ReleaseManifest, url::Url), String> {
    if raw.len() > MAX_MANIFEST_BYTES {
        return Err("Antigravity CLI manifest payload exceeds size limit".to_owned());
    }
    let manifest: ReleaseManifest = serde_json::from_str(raw).map_err(|e| format!("malformed Antigravity CLI release manifest: {e}"))?;
    if !is_valid_version(&manifest.version) {
        return Err(format!("invalid Antigravity CLI release version: {:?}", manifest.version));
    }
    let parsed_url = url::Url::parse(&manifest.url).map_err(|e| format!("invalid Antigravity CLI release URL: {e}"))?;
    if parsed_url.scheme() != "https"
        || parsed_url.host_str() != Some("storage.googleapis.com")
        || parsed_url.port().is_some()
        || !parsed_url.username().is_empty()
        || parsed_url.password().is_some()
    {
        return Err("Antigravity CLI manifest URL must use HTTPS on storage.googleapis.com".to_owned());
    }
    if manifest.sha512.len() != 128 || !manifest.sha512.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Antigravity CLI manifest sha512 must be 128 hexadecimal characters".to_owned());
    }
    Ok((manifest, parsed_url))
}

/// Non-blocking disk check returning `(version, binary_path)` when a valid managed
/// installation is already present under `data_dir`.
pub fn installed_agy_binary(data_dir: &Path) -> Option<(String, PathBuf)> {
    let bin_dir = agy_bin_dir(data_dir);
    let (record, binary) = read_installed_record_with_proof(&Unlaned, &bin_dir)?;
    Some((record.version, binary))
}

fn read_install_record_with_proof<P: ReadProof>(proof: &P, bin_dir: &Path) -> Option<InstallRecord> {
    let raw = mixdog_fsio::read_to_string(proof, bin_dir.join("install.json")).ok()?;
    let mut record: InstallRecord = serde_json::from_str(&raw).ok()?;
    if record.previous_version.as_deref().is_some_and(|previous| !is_valid_version(previous)) {
        record.previous_version = None;
    }
    is_valid_version(&record.version).then_some(record)
}

fn read_installed_record_with_proof<P: ReadProof>(proof: &P, bin_dir: &Path) -> Option<(InstallRecord, PathBuf)> {
    let record = read_install_record_with_proof(proof, bin_dir)?;
    let binary = release_binary_path(bin_dir, &record.version);
    mixdog_fsio::is_file(proof, &binary).then_some((record, binary))
}

/// Resolves the `agy` binary path, honoring `MIXDOG_AGY_BIN` or installing/updating the
/// managed release under `<data_dir>/acp-agents/bin/antigravity-cli`.
pub async fn resolve_agy_binary(data_dir: &Path, http: &reqwest::Client) -> Result<PathBuf, String> {
    resolve_agy_binary_with_version_inner(data_dir, http, None).await.map(|(path, _)| path)
}

/// Lane-safe variant of [`resolve_agy_binary`] running all blocking filesystem, archive
/// extraction, `install.json`, and cleanup work on `io`'s read/durability lanes.
pub async fn resolve_agy_binary_on_lane(data_dir: &Path, http: &reqwest::Client, io: CredentialIo) -> Result<PathBuf, String> {
    resolve_agy_binary_with_version_on_lane(data_dir, http, io).await.map(|(path, _)| path)
}

/// Lane-safe resolver returning `(binary_path, managed_version)` where `managed_version` is
/// `None` when `MIXDOG_AGY_BIN` overrides the managed release.
pub async fn resolve_agy_binary_with_version_on_lane(data_dir: &Path, http: &reqwest::Client, io: CredentialIo) -> Result<(PathBuf, Option<String>), String> {
    resolve_agy_binary_with_version_inner(data_dir, http, Some(io)).await
}

async fn resolve_agy_binary_with_version_inner(data_dir: &Path, http: &reqwest::Client, io: Option<CredentialIo>) -> Result<(PathBuf, Option<String>), String> {
    if let Ok(override_path) = std::env::var(BIN_ENV_OVERRIDE) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return Ok((PathBuf::from(trimmed), None));
        }
    }
    let (path, version) = resolve_managed_binary(&agy_bin_dir(data_dir), http, io).await?;
    Ok((path, Some(version)))
}

async fn resolve_managed_binary(bin_dir: &Path, http: &reqwest::Client, io: Option<CredentialIo>) -> InFlightResult {
    let dir = bin_dir.to_path_buf();
    let installed = on_read_lane!(io, |lane| read_installed_record_with_proof(lane, &dir)
        .map(|(record, binary)| (record, binary, read_control_with_proof(lane, &dir))))
    .map_err(|e| format!("failed to inspect Antigravity CLI bin directory: {e}"))?;

    if let Some((record, binary, control)) = installed {
        if control.pending_version.is_some() && binary_hosts_idle() {
            let dir = bin_dir.to_path_buf();
            match on_write_lane!(io, |lane| apply_pending_gated(lane, &dir)) {
                Ok(Some(switched)) => return Ok(switched),
                Ok(None) => {}
                Err(err) => tracing::warn!(error = %err, "Antigravity CLI pending build switch failed; keeping the active build"),
            }
        }
        if background_update_due(control.policy, record.checked_at, mixdog_rt::time::now_ms_u64()) {
            spawn_background_update(bin_dir.to_path_buf(), http.clone(), io);
        }
        return Ok((binary, record.version));
    }
    coalesced_install(bin_dir, http, io).await
}

/// Only the `auto` policy checks for a newer build on its own, once per [`UPDATE_INTERVAL_MS`].
fn background_update_due(policy: UpdatePolicy, checked_at: u64, now: u64) -> bool {
    policy == UpdatePolicy::Auto && now.saturating_sub(checked_at) >= UPDATE_INTERVAL_MS
}

fn spawn_background_update(bin_dir: PathBuf, http: reqwest::Client, io: Option<CredentialIo>) {
    if IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner).contains_key(&bin_dir) {
        return;
    }
    drop(tokio::spawn(async move {
        if let Err(err) = coalesced_update(&bin_dir, &http, io, UpdateIntent::Automatic).await {
            tracing::warn!(error = %err, "Antigravity CLI background update failed; retaining installed version");
        }
    }));
}

struct InFlightGuard {
    key: PathBuf,
    tx: InFlightTx,
    completed: bool,
}

impl InFlightGuard {
    fn finish(mut self, result: InFlightResult) -> InFlightResult {
        self.completed = true;
        remove_in_flight(&self.key);
        let _ = self.tx.send(Some(result.clone()));
        result
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            remove_in_flight(&self.key);
            let _ = self.tx.send(Some(Err("Antigravity CLI installation cancelled".to_owned())));
        }
    }
}

fn remove_in_flight(key: &Path) {
    let mut map = IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner);
    map.remove(key);
}

enum CoalesceRole {
    Leader(InFlightGuard),
    Follower(watch::Receiver<Option<InFlightResult>>),
}

fn claim_in_flight(bin_dir: &Path) -> CoalesceRole {
    let mut map = IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(existing) = map.get(bin_dir) {
        CoalesceRole::Follower(existing.subscribe())
    } else {
        let (tx, _rx) = watch::channel(None);
        map.insert(bin_dir.to_path_buf(), tx.clone());
        CoalesceRole::Leader(InFlightGuard { key: bin_dir.to_path_buf(), tx, completed: false })
    }
}

async fn coalesced_install(bin_dir: &Path, http: &reqwest::Client, io: Option<CredentialIo>) -> InFlightResult {
    match claim_in_flight(bin_dir) {
        CoalesceRole::Leader(guard) => {
            let result = install_from_manifest(bin_dir, http, io).await;
            guard.finish(result)
        }
        CoalesceRole::Follower(rx) => follow_in_flight(rx).await,
    }
}

async fn coalesced_update(bin_dir: &Path, http: &reqwest::Client, io: Option<CredentialIo>, intent: UpdateIntent) -> InFlightResult {
    match claim_in_flight(bin_dir) {
        CoalesceRole::Leader(guard) => {
            let result = update_from_manifest(bin_dir, http, io, intent).await;
            guard.finish(result)
        }
        CoalesceRole::Follower(rx) => follow_in_flight(rx).await,
    }
}

async fn follow_in_flight(mut rx: watch::Receiver<Option<InFlightResult>>) -> InFlightResult {
    match rx.wait_for(Option::is_some).await {
        Ok(guard) => guard.clone().unwrap_or_else(|| Err("Antigravity CLI installation did not yield a result".to_owned())),
        Err(_) => Err("Antigravity CLI installation ended unexpectedly".to_owned()),
    }
}

async fn fetch_release(http: &reqwest::Client, io: Option<CredentialIo>) -> Result<(ReleaseManifest, url::Url), String> {
    let platform = match io {
        Some(io) => {
            io.read_job(|lane| agy_platform_key_with_proof(lane).map_err(std::io::Error::other)).await.map_err(|e| sanitize_diagnostic(&e.to_string()))?
        }
        None => agy_platform_key()?,
    };
    let manifest_url = format!("{MANIFEST_BASE_URL}/{platform}.json");
    let manifest_raw = fetch_manifest_text(http, &manifest_url).await?;
    parse_manifest(&manifest_raw)
}

async fn install_from_manifest(bin_dir: &Path, http: &reqwest::Client, io: Option<CredentialIo>) -> InFlightResult {
    let (manifest, download_url) = fetch_release(http, io).await?;

    let target_binary = release_binary_path(bin_dir, &manifest.version);
    let (check, expected, version) = (target_binary.clone(), manifest.sha512.clone(), manifest.version.clone());
    let already_present = on_read_lane!(io, |lane| reusable_first_install(lane, &check, &expected, &version))??;

    let payload = if already_present { None } else { Some(download_verified(http, &manifest.url, &manifest.sha512).await?) };
    let is_tar_gz = download_url.path().ends_with(".tar.gz");
    let (version, sha512) = (manifest.version, manifest.sha512);

    let dir = bin_dir.to_path_buf();
    on_write_lane!(io, |lane| finalize_install_with_proof(lane, &dir, &version, &target_binary, payload, is_tar_gz, &sha512))
}

/// A first install reuses a build already on disk only while its bytes are the ones that passed their ACP check for this
/// manifest; a build that failed it is never installed, and anything else is downloaded and verified again.
fn reusable_first_install<P: ReadProof>(proof: &P, binary: &Path, manifest_sha512: &str, version: &str) -> Result<bool, String> {
    match read_verified(proof, binary) {
        Some(verified) if verified.manifest_sha512.eq_ignore_ascii_case(manifest_sha512) => match verified.handshake {
            Handshake::Passed => Ok(true),
            Handshake::Failed => Err(format!("Antigravity CLI {version} failed its ACP check and is not installed")),
            Handshake::Unchecked => Ok(false),
        },
        _ => Ok(false),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateIntent {
    Automatic,
    User,
}

/// The state an update started from: its build is committed only while that state still holds.
#[derive(Clone, Debug, PartialEq, Eq)]
struct UpdateBasis {
    active: Option<String>,
    generation: u64,
    intent: UpdateIntent,
}

impl UpdateBasis {
    fn start(control: &BinaryControl, active: Option<String>, intent: UpdateIntent) -> Result<Self, String> {
        let basis = Self { active, generation: control.generation, intent };
        match basis.refusal(control, basis.active.as_deref()) {
            Some(reason) => Err(reason),
            None => Ok(basis),
        }
    }

    /// Why the update may not switch builds while `control` holds and `active` is the active build.
    fn refusal(&self, control: &BinaryControl, active: Option<&str>) -> Option<String> {
        if let Some(damaged) = &control.damaged {
            return Some(damaged.clone());
        }
        if control.policy == UpdatePolicy::Hold {
            return Some(HELD.to_owned());
        }
        if self.intent == UpdateIntent::Automatic && (control.policy != UpdatePolicy::Auto || control.pending_rollback) {
            return Some("The Antigravity CLI update policy no longer allows an automatic update".to_owned());
        }
        if control.generation != self.generation || active != self.active.as_deref() {
            return Some("A policy change, rollback or switch superseded this Antigravity CLI update; nothing was changed".to_owned());
        }
        None
    }
}

/// Checks the manifest and moves the managed binary to its build: the build is staged, verified and pre-validated with
/// an ACP handshake, then committed under the switch gate only if nothing superseded the update, switched while every
/// host is idle and recorded as pending otherwise.
async fn update_from_manifest(bin_dir: &Path, http: &reqwest::Client, io: Option<CredentialIo>, intent: UpdateIntent) -> InFlightResult {
    let dir = bin_dir.to_path_buf();
    let (installed, control) = on_read_lane!(io, |lane| (read_installed_record_with_proof(lane, &dir), read_control_with_proof(lane, &dir)))?;
    let basis = UpdateBasis::start(&control, installed.as_ref().map(|(record, _)| record.version.clone()), intent)?;

    let (manifest, download_url) = match fetch_release(http, io).await {
        Ok(release) => release,
        Err(err) => {
            let (dir, note) = (bin_dir.to_path_buf(), err.clone());
            let _ = on_write_lane!(io, |lane| with_binary_switch_gate(|_| record_check_with_proof(lane, &dir, None, Some(note))));
            return Err(err);
        }
    };
    let version = manifest.version.clone();
    let (dir, latest) = (bin_dir.to_path_buf(), version.clone());
    on_write_lane!(io, |lane| with_binary_switch_gate(|_| record_check_with_proof(lane, &dir, Some(latest.as_str()), None)))?;

    if let Some((record, active_binary)) = &installed
        && version == record.version
    {
        let dir = bin_dir.to_path_buf();
        on_write_lane!(io, |lane| decide_under_gate(lane, &dir, |_| confirm_current_with_proof(lane, &dir), |_| true))?;
        return Ok((active_binary.clone(), record.version.clone()));
    }
    prepare_and_commit(bin_dir, http, io, installed, &basis, manifest, download_url).await
}

/// The part of [`update_from_manifest`] behind the manifest: gets the build it names, checks it and commits the switch.
async fn prepare_and_commit(
    bin_dir: &Path,
    http: &reqwest::Client,
    io: Option<CredentialIo>,
    installed: Option<(InstallRecord, PathBuf)>,
    basis: &UpdateBasis,
    manifest: ReleaseManifest,
    download_url: url::Url,
) -> InFlightResult {
    let version = manifest.version.clone();
    let target_binary = release_binary_path(bin_dir, &version);
    let (check, expected) = (target_binary.clone(), manifest.sha512.clone());
    if !on_read_lane!(io, |lane| staged_build_verified(lane, &check, &expected))? {
        let staged = match download_verified(http, &manifest.url, &manifest.sha512).await {
            Ok(payload) => {
                let is_tar_gz = download_url.path().ends_with(".tar.gz");
                let (staged, sha512) = (target_binary.clone(), manifest.sha512.clone());
                on_write_lane!(io, |lane| stage_payload_with_proof(lane, &staged, payload, is_tar_gz, &sha512))
            }
            Err(err) => Err(err),
        };
        if let Err(err) = staged {
            let (dir, note) = (bin_dir.to_path_buf(), err.clone());
            let _ = on_write_lane!(io, |lane| with_binary_switch_gate(|_| reject_candidate_with_proof(lane, &dir, note)));
            return Err(err);
        }
    }

    if let Err(err) = validate_candidate(&target_binary, bin_dir, io).await {
        let (dir, note, staged) = (bin_dir.to_path_buf(), err.clone(), target_binary.clone());
        let _ = on_write_lane!(io, |lane| reject_staged_with_proof(lane, &dir, &staged, note));
        return Err(err);
    }
    let staged = target_binary.clone();
    on_write_lane!(io, |lane| record_handshake_with_proof(lane, &staged, Handshake::Passed))?;

    let (dir, staged_version) = (bin_dir.to_path_buf(), version.clone());
    let basis = basis.clone();
    let outcome = on_write_lane!(io, |lane| commit_update_gated(lane, &dir, &staged_version, &basis))?;
    match (outcome, installed) {
        (SwitchOutcome::Activated, _) => Ok((target_binary, version)),
        (SwitchOutcome::Pending, Some((record, active_binary))) => Ok((active_binary, record.version)),
        (SwitchOutcome::Pending, None) => Err(format!("Antigravity CLI {version} is verified and becomes active once every Antigravity session is idle")),
    }
}

/// A staged build is reused only while its bytes still hash to what was verified for this manifest's download.
fn staged_build_verified<P: ReadProof>(proof: &P, binary: &Path, manifest_sha512: &str) -> bool {
    read_verified(proof, binary).is_some_and(|verified| verified.manifest_sha512.eq_ignore_ascii_case(manifest_sha512))
}

/// The verification record of `binary`, only while the bytes on disk still hash to it.
fn read_verified<P: ReadProof>(proof: &P, binary: &Path) -> Option<VerifiedBuild> {
    let raw = mixdog_fsio::read_to_string(proof, binary.parent()?.join(VERIFIED_FILE)).ok()?;
    let verified = serde_json::from_str::<VerifiedBuild>(&raw).ok()?;
    let intact = mixdog_fsio::read(proof, binary).is_ok_and(|bytes| verify_sha512(&bytes, &verified.binary_sha512).is_ok());
    intact.then_some(verified)
}

/// Whether `binary` is the very build that passed its ACP check.
fn candidate_passed<P: ReadProof>(proof: &P, binary: &Path) -> bool {
    read_verified(proof, binary).is_some_and(|verified| verified.handshake == Handshake::Passed)
}

fn record_handshake_with_proof<P: WriteProof>(proof: &P, binary: &Path, handshake: Handshake) -> Result<(), String> {
    let mut verified = read_verified(proof, binary).ok_or("The staged Antigravity CLI build no longer matches its verification record")?;
    verified.handshake = handshake;
    let record = serde_json::to_vec(&verified).map_err(|e| format!("failed to serialize Antigravity CLI verification record: {e}"))?;
    let version_dir = binary.parent().ok_or("invalid Antigravity CLI binary destination")?;
    write_install_file(proof, &version_dir.join(VERIFIED_FILE), &record, InstallFile::Verified)
}

/// The outcome of a build's ACP check, kept with its verification record: a pending switch or a later reuse adopts only
/// a build whose check passed on these exact bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Handshake {
    #[default]
    Unchecked,
    Passed,
    Failed,
}

/// What a staged build was verified against, `<version>/verified.json`.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifiedBuild {
    manifest_sha512: String,
    binary_sha512: String,
    #[serde(default)]
    handshake: Handshake,
}

fn validation_gemini_dir(bin_dir: &Path) -> PathBuf {
    bin_dir.with_file_name("antigravity-cli-validate")
}

/// Starts `binary` as `agy acp` in a gemini directory of its own and completes the ACP `initialize` handshake.
async fn validate_candidate(binary: &Path, bin_dir: &Path, io: Option<CredentialIo>) -> Result<(), String> {
    let gemini_dir = validation_gemini_dir(bin_dir);
    let agent = AgentDefConfig {
        name: VALIDATE_AGENT_NAME.to_owned(),
        description: "Mixdog binary check".to_owned(),
        builtin_tools: Vec::new(),
        mcp_server: None,
        body: String::new(),
    };
    match io {
        Some(io) => write_agent_definition_on_lane(&gemini_dir, &agent, io).await?,
        None => write_agent_definition(&gemini_dir, &agent)?,
    };
    let launch = AcpLaunchConfig {
        binary: binary.to_path_buf(),
        agent_name: agent.name,
        gemini_dir: gemini_dir.clone(),
        cwd: gemini_dir,
        env: agy_base_env().into_iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect(),
        extra_args: Vec::new(),
    };
    let (client, _incoming) = AcpClient::spawn(&launch).map_err(|e| sanitize_diagnostic(&format!("Antigravity CLI build failed to start: {e}")))?;
    let handshake = client.initialize(STARTUP_TIMEOUT).await;
    client.shutdown().await;
    handshake.map(|_| ()).map_err(|e| sanitize_diagnostic(&format!("Antigravity CLI build failed the ACP handshake: {e}")))
}

fn finalize_install_with_proof<P: WriteProof>(
    proof: &P,
    bin_dir: &Path,
    version: &str,
    target_binary: &Path,
    payload: Option<Vec<u8>>,
    is_tar_gz: bool,
    manifest_sha512: &str,
) -> InFlightResult {
    mixdog_fsio::create_dir_all(proof, bin_dir).map_err(|e| format!("failed to create Antigravity CLI bin directory: {e}"))?;
    let previous_version = read_install_record_with_proof(proof, bin_dir).map(|r| r.version).filter(|prev| prev != version);
    if let Some(payload) = payload {
        stage_payload_with_proof(proof, target_binary, payload, is_tar_gz, manifest_sha512)?;
    }
    let activated = with_binary_switch_gate(|_| activate_with_proof(proof, bin_dir, read_control_with_proof(proof, bin_dir), version))?;
    let _ = cleanup_old_versions_with_proof(proof, bin_dir, previous_version.as_deref());
    Ok(activated)
}

fn stage_payload_with_proof<P: WriteProof>(proof: &P, target_binary: &Path, payload: Vec<u8>, is_tar_gz: bool, manifest_sha512: &str) -> Result<(), String> {
    let binary_bytes = if is_tar_gz { extract_tar_gz_entry(&payload, "antigravity")? } else { payload };
    write_install_file(proof, target_binary, &binary_bytes, InstallFile::Binary)?;
    let verified = VerifiedBuild {
        manifest_sha512: manifest_sha512.to_ascii_lowercase(),
        binary_sha512: encode_hex(&Sha512::digest(&binary_bytes)),
        handshake: Handshake::Unchecked,
    };
    let record = serde_json::to_vec(&verified).map_err(|e| format!("failed to serialize Antigravity CLI verification record: {e}"))?;
    let version_dir = target_binary.parent().ok_or("invalid Antigravity CLI binary destination")?;
    write_install_file(proof, &version_dir.join(VERIFIED_FILE), &record, InstallFile::Verified)
}

/// `control.json`, the default `auto` state when it does not exist. Any other failure reads as a damaged state that
/// holds the active build.
fn read_control_with_proof<P: ReadProof>(proof: &P, bin_dir: &Path) -> BinaryControl {
    let raw = match mixdog_fsio::read_to_string(proof, bin_dir.join(CONTROL_FILE)) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return BinaryControl::default(),
        Err(err) => return BinaryControl::damaged(err),
    };
    let mut control: BinaryControl = match serde_json::from_str(&raw) {
        Ok(control) => control,
        Err(err) => return BinaryControl::damaged(err),
    };
    for version in [&mut control.pending_version, &mut control.latest_version] {
        if version.as_deref().is_some_and(|v| !is_valid_version(v)) {
            *version = None;
        }
    }
    if control.pending_version.is_none() {
        control.pending_rollback = false;
        control.pending_by_user = false;
    }
    control
}

fn write_control_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, control: &BinaryControl) -> Result<(), String> {
    if let Some(damaged) = &control.damaged {
        return Err(damaged.clone());
    }
    mixdog_fsio::create_dir_all(proof, bin_dir).map_err(|e| format!("failed to create Antigravity CLI bin directory: {e}"))?;
    let payload = serde_json::to_vec(control).map_err(|e| format!("failed to serialize Antigravity CLI control state: {e}"))?;
    write_install_file(proof, &bin_dir.join(CONTROL_FILE), &payload, InstallFile::Control)
}

fn touch_install_record_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path) -> Result<(), String> {
    match read_install_record_with_proof(proof, bin_dir) {
        Some(record) => write_install_record_atomic_with_proof(proof, bin_dir, &InstallRecord { checked_at: mixdog_rt::time::now_ms_u64(), ..record }),
        None => Ok(()),
    }
}

fn record_check_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, latest: Option<&str>, error: Option<String>) -> Result<(), String> {
    let mut control = read_control_with_proof(proof, bin_dir);
    if let Some(latest) = latest {
        control.latest_version = Some(latest.to_owned());
        control.latest_checked_at = Some(mixdog_rt::time::now_ms_u64());
    }
    control.last_error = error;
    write_control_with_proof(proof, bin_dir, &control)
}

/// The manifest names the active build: the check is recorded and a pending upgrade is dropped.
fn confirm_current_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path) -> Result<(), String> {
    let mut control = read_control_with_proof(proof, bin_dir);
    if control.pending_version.is_some() && !control.pending_rollback {
        control.pending_version = None;
        control.pending_by_user = false;
        write_control_with_proof(proof, bin_dir, &control)?;
    }
    touch_install_record_with_proof(proof, bin_dir)
}

/// A build that could not be had, or failed its handshake, stays inactive; the check counts as done so it is not retried on
/// every launch.
fn reject_candidate_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, error: String) -> Result<(), String> {
    let mut control = read_control_with_proof(proof, bin_dir);
    control.last_error = Some(error);
    write_control_with_proof(proof, bin_dir, &control)?;
    touch_install_record_with_proof(proof, bin_dir)
}

/// Marks the staged bytes as failed, so no pending switch or later first install adopts them, then rejects the build.
fn reject_staged_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, staged: &Path, error: String) -> Result<(), String> {
    let _ = record_handshake_with_proof(proof, staged, Handshake::Failed);
    with_binary_switch_gate(|_| reject_candidate_with_proof(proof, bin_dir, error))
}

/// Runs `decide` under the switch gate with whether every host is idle, then the pre-existing cleanup outside the gate
/// when `switched` says `decide` changed the active build.
fn decide_under_gate<P: WriteProof, R>(
    proof: &P,
    bin_dir: &Path,
    decide: impl FnOnce(bool) -> Result<R, String>,
    switched: impl FnOnce(&R) -> bool,
) -> Result<R, String> {
    let decided = with_binary_switch_gate(decide)?;
    if switched(&decided) {
        let _ = cleanup_old_versions_with_proof(proof, bin_dir, None);
    }
    Ok(decided)
}

/// Makes the staged `version` the active build under `control`. The new `install.json` names the build it replaces as
/// the rollback target in the same rename, after `control.json` drops the pending switch, so a failure in between
/// leaves the active build and its rollback target as they were.
fn activate_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, mut control: BinaryControl, version: &str) -> InFlightResult {
    let target = release_binary_path(bin_dir, version);
    if !mixdog_fsio::is_file(proof, &target) {
        return Err(format!("Antigravity CLI {version} is not on disk"));
    }
    let previous_version = match read_install_record_with_proof(proof, bin_dir) {
        Some(record) if record.version != version => Some(record.version),
        Some(record) => record.previous_version,
        None => None,
    };
    let unchanged = control.clone();
    control.pending_version = None;
    control.pending_rollback = false;
    control.pending_by_user = false;
    control.last_error = None;
    if control.damaged.is_none() && control != unchanged {
        write_control_with_proof(proof, bin_dir, &control)?;
    }
    let record = InstallRecord { version: version.to_owned(), checked_at: mixdog_rt::time::now_ms_u64(), previous_version };
    write_install_record_atomic_with_proof(proof, bin_dir, &record)?;
    Ok((target, version.to_owned()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SwitchOutcome {
    Activated,
    Pending,
}

/// Switches to the staged `version` when every host is `idle`; otherwise it waits as the pending build.
fn switch_or_defer_with_proof<P: WriteProof>(
    proof: &P,
    bin_dir: &Path,
    mut control: BinaryControl,
    version: &str,
    idle: bool,
    rollback: bool,
    by_user: bool,
) -> Result<SwitchOutcome, String> {
    if idle {
        activate_with_proof(proof, bin_dir, control, version)?;
        return Ok(SwitchOutcome::Activated);
    }
    control.pending_version = Some(version.to_owned());
    control.pending_rollback = rollback;
    control.pending_by_user = by_user;
    write_control_with_proof(proof, bin_dir, &control)?;
    touch_install_record_with_proof(proof, bin_dir)?;
    Ok(SwitchOutcome::Pending)
}

/// Commits the verified `version` an update prepared from `basis`, re-reading the state it must still match.
fn commit_update_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, version: &str, basis: &UpdateBasis, idle: bool) -> Result<SwitchOutcome, String> {
    let control = read_control_with_proof(proof, bin_dir);
    let active = read_installed_record_with_proof(proof, bin_dir).map(|(record, _)| record.version);
    if let Some(reason) = basis.refusal(&control, active.as_deref()) {
        return Err(reason);
    }
    switch_or_defer_with_proof(proof, bin_dir, control, version, idle, false, basis.intent == UpdateIntent::User)
}

fn commit_update_gated<P: WriteProof>(proof: &P, bin_dir: &Path, version: &str, basis: &UpdateBasis) -> Result<SwitchOutcome, String> {
    decide_under_gate(proof, bin_dir, |idle| commit_update_with_proof(proof, bin_dir, version, basis, idle), |outcome| *outcome == SwitchOutcome::Activated)
}

/// Switches to the pending build when every host is `idle`. A pending upgrade the policy no longer allows, or a
/// pending build gone from disk, is dropped instead.
fn apply_pending_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, idle: bool) -> Result<Option<(PathBuf, String)>, String> {
    if !idle {
        return Ok(None);
    }
    let mut control = read_control_with_proof(proof, bin_dir);
    let Some(pending) = control.pending_version.clone() else {
        return Ok(None);
    };
    let active = read_install_record_with_proof(proof, bin_dir).map(|record| record.version);
    let allowed = control.pending_rollback
        || match control.policy {
            UpdatePolicy::Auto => true,
            UpdatePolicy::Manual => control.pending_by_user,
            UpdatePolicy::Hold => false,
        };
    let dropped = if active.as_deref() == Some(pending.as_str()) {
        Some(None)
    } else if !allowed {
        Some(Some(format!("The pending Antigravity CLI {pending} was dropped: the update policy does not allow it")))
    } else if !mixdog_fsio::is_file(proof, &release_binary_path(bin_dir, &pending)) {
        Some(Some(format!("Antigravity CLI {pending} is no longer on disk; the pending switch was dropped")))
    } else if !control.pending_rollback && !candidate_passed(proof, &release_binary_path(bin_dir, &pending)) {
        Some(Some(format!("Antigravity CLI {pending} no longer matches the build that passed its check; the pending switch was dropped")))
    } else {
        None
    };
    if let Some(note) = dropped {
        control.pending_version = None;
        control.pending_rollback = false;
        control.pending_by_user = false;
        if note.is_some() {
            control.last_error = note;
        }
        write_control_with_proof(proof, bin_dir, &control)?;
        return Ok(None);
    }
    activate_with_proof(proof, bin_dir, control, &pending).map(Some)
}

fn apply_pending_gated<P: WriteProof>(proof: &P, bin_dir: &Path) -> Result<Option<(PathBuf, String)>, String> {
    decide_under_gate(proof, bin_dir, |idle| apply_pending_with_proof(proof, bin_dir, idle), Option::is_some)
}

/// Holds the previous build and switches back to it (pending until every host is idle). A damaged control state is
/// replaced, since the rollback holds the build either way.
fn rollback_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, idle: bool) -> Result<SwitchOutcome, String> {
    let (record, _) = read_installed_record_with_proof(proof, bin_dir).ok_or_else(|| "No managed Antigravity CLI build is active".to_owned())?;
    let target = record.previous_version.clone().filter(|v| *v != record.version).ok_or_else(|| "No previous Antigravity CLI build is kept".to_owned())?;
    if !mixdog_fsio::is_file(proof, &release_binary_path(bin_dir, &target)) {
        return Err(format!("The previous Antigravity CLI build {target} is no longer on disk"));
    }
    let mut control = read_control_with_proof(proof, bin_dir);
    if control.damaged.is_some() {
        control = BinaryControl::default();
    }
    control.policy = UpdatePolicy::Hold;
    control.generation = next_generation(control.generation);
    write_control_with_proof(proof, bin_dir, &control)?;
    switch_or_defer_with_proof(proof, bin_dir, control, &target, idle, true, true)
}

fn rollback_gated<P: WriteProof>(proof: &P, bin_dir: &Path) -> Result<SwitchOutcome, String> {
    decide_under_gate(proof, bin_dir, |idle| rollback_with_proof(proof, bin_dir, idle), |outcome| *outcome == SwitchOutcome::Activated)
}

/// A policy change supersedes updates in flight and drops a pending upgrade the new policy does not allow; a pending
/// rollback stays. Choosing a policy also replaces a damaged control state.
fn set_policy_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, policy: UpdatePolicy) -> Result<(), String> {
    let mut control = read_control_with_proof(proof, bin_dir);
    if control.damaged.is_some() {
        control = BinaryControl::default();
    } else if control.policy == policy {
        return Ok(());
    }
    let keeps_pending = control.pending_rollback
        || match policy {
            UpdatePolicy::Auto => true,
            UpdatePolicy::Manual => control.pending_by_user,
            UpdatePolicy::Hold => false,
        };
    if !keeps_pending {
        control.pending_version = None;
        control.pending_by_user = false;
    }
    control.policy = policy;
    control.generation = next_generation(control.generation);
    write_control_with_proof(proof, bin_dir, &control)
}

fn is_newer_version(candidate: &str, current: &str) -> bool {
    match (parse_managed_version(candidate), parse_managed_version(current)) {
        (Some(candidate), Some(current)) => candidate > current,
        _ => candidate != current,
    }
}

/// The managed build a running binary path belongs to, `None` for anything outside `bin_dir`.
fn managed_version_of(bin_dir: &Path, binary: &Path) -> Option<String> {
    let version_dir = binary.parent()?;
    if version_dir.parent()? != bin_dir {
        return None;
    }
    let version = version_dir.file_name()?.to_str()?;
    is_valid_version(version).then(|| version.to_owned())
}

fn read_status_with_proof<P: ReadProof>(proof: &P, bin_dir: &Path, external: bool, running: &[PathBuf], hosts_idle: bool) -> AgyBinaryStatus {
    let control = read_control_with_proof(proof, bin_dir);
    let last_error = control.damaged.clone().or_else(|| control.last_error.clone());
    let running_versions: BTreeSet<String> = running.iter().filter_map(|path| managed_version_of(bin_dir, path)).collect();
    let running_versions = running_versions.into_iter().collect();
    if external {
        return AgyBinaryStatus { external: true, policy: control.policy, running_versions, hosts_idle, ..AgyBinaryStatus::default() };
    }
    let installed = read_installed_record_with_proof(proof, bin_dir).map(|(record, _)| record);
    let active = installed.as_ref().map(|record| record.version.clone());
    let update_available = control.latest_version.clone().filter(|latest| active.as_deref().is_none_or(|current| is_newer_version(latest, current)));
    let pending_version = control.pending_version.clone().filter(|pending| Some(pending) != active.as_ref());
    let rollback_version = installed
        .as_ref()
        .and_then(|record| record.previous_version.clone())
        .filter(|previous| Some(previous) != active.as_ref() && mixdog_fsio::is_file(proof, &release_binary_path(bin_dir, previous)));
    AgyBinaryStatus {
        external: false,
        checked_at: installed.map(|record| record.checked_at),
        installed_version: active,
        policy: control.policy,
        latest_version: control.latest_version,
        latest_checked_at: control.latest_checked_at,
        update_available,
        pending_rollback: control.pending_rollback && pending_version.is_some(),
        pending_version,
        rollback_version,
        running_versions,
        hosts_idle,
        last_error,
    }
}

fn external_binary() -> bool {
    std::env::var(BIN_ENV_OVERRIDE).is_ok_and(|path| !path.trim().is_empty())
}

/// The managed binary under `data_dir`, with the builds the in-process hosts run.
pub async fn binary_status(data_dir: &Path, io: CredentialIo) -> Result<AgyBinaryStatus, String> {
    let dir = agy_bin_dir(data_dir);
    let (external, running, idle) = (external_binary(), running_binaries(), binary_hosts_idle());
    on_read_lane!(Some(io), |lane| read_status_with_proof(lane, &dir, external, &running, idle))
}

/// Runs `action` on the managed binary under `data_dir` and returns its state afterwards. An external
/// `MIXDOG_AGY_BIN` binary is not Mixdog's to change.
pub async fn control_binary(data_dir: &Path, io: CredentialIo, action: AgyBinaryAction) -> Result<AgyBinaryStatus, String> {
    if external_binary() {
        return Err(format!("Antigravity CLI runs the external binary {BIN_ENV_OVERRIDE} names; Mixdog does not manage its build"));
    }
    let bin_dir = agy_bin_dir(data_dir);
    let lane = Some(io);
    match action {
        AgyBinaryAction::Check => {
            let release = fetch_release(&reqwest::Client::new(), lane).await;
            let (latest, error) = match &release {
                Ok((manifest, _)) => (Some(manifest.version.clone()), None),
                Err(err) => (None, Some(err.clone())),
            };
            let dir = bin_dir.clone();
            on_write_lane!(lane, |proof| with_binary_switch_gate(|_| record_check_with_proof(proof, &dir, latest.as_deref(), error)))?;
            release?;
            let dir = bin_dir.clone();
            on_write_lane!(lane, |proof| apply_pending_gated(proof, &dir))?;
        }
        AgyBinaryAction::Update => {
            coalesced_update(&bin_dir, &reqwest::Client::new(), lane, UpdateIntent::User).await?;
        }
        AgyBinaryAction::Rollback => {
            let dir = bin_dir.clone();
            on_write_lane!(lane, |proof| rollback_gated(proof, &dir))?;
        }
        AgyBinaryAction::SetPolicy(policy) => {
            let dir = bin_dir.clone();
            on_write_lane!(lane, |proof| with_binary_switch_gate(|_| set_policy_with_proof(proof, &dir, policy)))?;
        }
    }
    binary_status(data_dir, io).await
}

async fn fetch_manifest_text(http: &reqwest::Client, url: &str) -> Result<String, String> {
    let response = mixdog_rt::time::timeout(MANIFEST_TIMEOUT, http.get(url).send())
        .await
        .map_err(|_| "Antigravity CLI manifest request timed out".to_owned())?
        .map_err(|e| format!("Antigravity CLI manifest request failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Antigravity CLI manifest request failed: HTTP {}", status.as_u16()));
    }
    let bytes = mixdog_rt::time::timeout(MANIFEST_TIMEOUT, response.bytes())
        .await
        .map_err(|_| "Antigravity CLI manifest read timed out".to_owned())?
        .map_err(|e| format!("failed to read Antigravity CLI manifest body: {e}"))?;
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("Antigravity CLI manifest payload exceeds size limit".to_owned());
    }
    String::from_utf8(bytes.to_vec()).map_err(|e| format!("Antigravity CLI manifest is not valid UTF-8: {e}"))
}

/// Downloads `url` with a per-chunk stall timeout (`DOWNLOAD_STALL_TIMEOUT`) and no total
/// transfer deadline, verifying its streaming SHA-512 digest against `expected_sha512`.
pub async fn download_verified(http: &reqwest::Client, url: &str, expected_sha512: &str) -> Result<Vec<u8>, String> {
    let mut response = mixdog_rt::time::timeout(DOWNLOAD_STALL_TIMEOUT, http.get(url).send())
        .await
        .map_err(|_| format!("Antigravity CLI download stalled before response headers ({}s)", DOWNLOAD_STALL_TIMEOUT.as_secs()))?
        .map_err(|e| format!("Antigravity CLI download request failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Antigravity CLI download failed: HTTP {}", status.as_u16()));
    }

    let mut hasher = Sha512::new();
    let mut payload = Vec::new();
    loop {
        let next = mixdog_rt::time::timeout(DOWNLOAD_STALL_TIMEOUT, response.chunk())
            .await
            .map_err(|_| format!("Antigravity CLI download stalled: no data for {}s after {} bytes", DOWNLOAD_STALL_TIMEOUT.as_secs(), payload.len()))?
            .map_err(|e| format!("Antigravity CLI download failed mid-stream: {e}"))?;
        let Some(chunk) = next else {
            break;
        };
        hasher.update(&chunk);
        payload.extend_from_slice(&chunk);
    }

    let actual_hex = encode_hex(&hasher.finalize());
    if !actual_hex.eq_ignore_ascii_case(expected_sha512) {
        return Err("Antigravity CLI download failed SHA-512 verification".to_owned());
    }
    Ok(payload)
}

/// Computes and verifies the SHA-512 digest of `bytes` against `expected_hex`.
pub fn verify_sha512(bytes: &[u8], expected_hex: &str) -> Result<(), String> {
    let actual_hex = encode_hex(&Sha512::digest(bytes));
    if !actual_hex.eq_ignore_ascii_case(expected_hex) {
        return Err("Antigravity CLI payload failed SHA-512 verification".to_owned());
    }
    Ok(())
}

/// Extracts a regular file entry matching `target_name` from a `.tar.gz` archive using
/// a pure-Rust POSIX ustar / PAX / GNU-longname reader.
pub fn extract_tar_gz_entry(archive: &[u8], target_name: &str) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(Cursor::new(archive));
    let mut header = [0u8; TAR_BLOCK_SIZE];
    let mut pax_global = PaxAttributes::default();
    let mut pax_next: Option<PaxAttributes> = None;
    let mut gnu_long_name: Option<String> = None;

    while read_tar_block(&mut decoder, &mut header)? {
        if header.iter().all(|&b| b == 0) {
            break;
        }
        verify_tar_checksum(&header)?;

        let typeflag = header[156];
        let header_size = parse_tar_size(&header[124..136])?;
        let entry_size = pax_next.as_ref().and_then(|p| p.size).or(pax_global.size).unwrap_or(header_size);
        let padded_size = pad_tar_size(entry_size)?;

        match typeflag {
            b'x' => {
                let data = read_tar_data(&mut decoder, header_size, pad_tar_size(header_size)?)?;
                pax_next = Some(parse_pax_records(&data)?);
            }
            b'g' => {
                let data = read_tar_data(&mut decoder, header_size, pad_tar_size(header_size)?)?;
                let parsed = parse_pax_records(&data)?;
                if parsed.path.is_some() {
                    pax_global.path = parsed.path;
                }
                if parsed.size.is_some() {
                    pax_global.size = parsed.size;
                }
            }
            b'L' => {
                let data = read_tar_data(&mut decoder, header_size, pad_tar_size(header_size)?)?;
                let end = data.iter().position(|&b| b == 0).unwrap_or(data.len());
                let name = String::from_utf8(data[..end].to_vec()).map_err(|e| format!("invalid UTF-8 in GNU tar longname: {e}"))?;
                gnu_long_name = Some(name);
            }
            b'0' | b'\0' => {
                let next_pax = pax_next.take();
                let next_long = gnu_long_name.take();
                let raw_name = next_pax.and_then(|p| p.path).or(next_long).or_else(|| pax_global.path.clone()).unwrap_or_else(|| parse_ustar_name(&header));
                if tar_entry_matches(&raw_name, target_name) {
                    if entry_size > MAX_TAR_ENTRY_BYTES {
                        return Err(format!("archive entry {target_name:?} exceeds size limit"));
                    }
                    return read_tar_data(&mut decoder, entry_size, padded_size);
                }
                skip_tar_bytes(&mut decoder, padded_size)?;
            }
            _ => {
                pax_next = None;
                gnu_long_name = None;
                skip_tar_bytes(&mut decoder, padded_size)?;
            }
        }
    }

    Err(format!("Antigravity CLI archive has no {target_name:?} executable"))
}

#[derive(Default)]
struct PaxAttributes {
    path: Option<String>,
    size: Option<u64>,
}

fn read_tar_block(reader: &mut impl Read, buf: &mut [u8; TAR_BLOCK_SIZE]) -> Result<bool, String> {
    let mut read_total = 0;
    while read_total < TAR_BLOCK_SIZE {
        match reader.read(&mut buf[read_total..]) {
            Ok(0) => {
                if read_total == 0 {
                    return Ok(false);
                }
                return Err("unexpected EOF inside tar header".to_owned());
            }
            Ok(n) => read_total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("failed to read tar header: {e}")),
        }
    }
    Ok(true)
}

fn verify_tar_checksum(header: &[u8; TAR_BLOCK_SIZE]) -> Result<(), String> {
    let expected = parse_tar_octal(&header[148..156])?;
    let mut unsigned_sum: u64 = 0;
    let mut signed_sum: i64 = 0;
    for (idx, &byte) in header.iter().enumerate() {
        let effective = if (148..156).contains(&idx) { b' ' } else { byte };
        unsigned_sum += u64::from(effective);
        signed_sum += i64::from(effective as i8);
    }
    if unsigned_sum == expected || (signed_sum >= 0 && signed_sum as u64 == expected) { Ok(()) } else { Err("corrupt tar header checksum".to_owned()) }
}

fn parse_tar_octal(field: &[u8]) -> Result<u64, String> {
    let trimmed = field.split(|&b| b == 0).next().unwrap_or(&[]);
    let text = std::str::from_utf8(trimmed).map_err(|_| "non-UTF-8 tar numeric field".to_owned())?.trim();
    if text.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(text, 8).map_err(|_| format!("invalid octal tar field: {text:?}"))
}

fn parse_tar_size(field: &[u8]) -> Result<u64, String> {
    if let Some(&first) = field.first()
        && (first & 0x80) != 0
    {
        // GNU base-256 unsigned size encoding.
        let mut value: u64 = u64::from(first & 0x7f);
        for &byte in &field[1..] {
            value = value.checked_shl(8).and_then(|v| v.checked_add(u64::from(byte))).ok_or_else(|| "tar entry size overflow".to_owned())?;
        }
        return Ok(value);
    }
    parse_tar_octal(field)
}

fn pad_tar_size(size: u64) -> Result<u64, String> {
    let rem = size % (TAR_BLOCK_SIZE as u64);
    if rem == 0 { Ok(size) } else { size.checked_add((TAR_BLOCK_SIZE as u64) - rem).ok_or_else(|| "tar padded size overflow".to_owned()) }
}

fn read_tar_data(reader: &mut impl Read, size: u64, padded_size: u64) -> Result<Vec<u8>, String> {
    let len = usize::try_from(size).map_err(|_| "tar entry too large for host memory".to_owned())?;
    let mut data = vec![0u8; len];
    reader.read_exact(&mut data).map_err(|e| format!("failed to read tar entry payload: {e}"))?;
    let padding = padded_size.saturating_sub(size);
    if padding > 0 {
        skip_tar_bytes(reader, padding)?;
    }
    Ok(data)
}

fn skip_tar_bytes(reader: &mut impl Read, count: u64) -> Result<(), String> {
    let copied = std::io::copy(&mut reader.by_ref().take(count), &mut std::io::sink()).map_err(|e| format!("failed to skip tar entry payload: {e}"))?;
    if copied < count {
        return Err("unexpected EOF while skipping tar entry payload".to_owned());
    }
    Ok(())
}

fn parse_pax_records(data: &[u8]) -> Result<PaxAttributes, String> {
    let mut attrs = PaxAttributes::default();
    let mut rest = data;
    while !rest.is_empty() {
        let Some(space_idx) = rest.iter().position(|&b| b == b' ') else {
            return Err("malformed PAX extended header record".to_owned());
        };
        let len_str = std::str::from_utf8(&rest[..space_idx]).map_err(|_| "invalid PAX record length".to_owned())?;
        let record_len: usize = len_str.parse().map_err(|_| "invalid PAX record length".to_owned())?;
        if record_len <= space_idx + 1 || record_len > rest.len() {
            return Err("out-of-bounds PAX extended header record".to_owned());
        }
        let body = &rest[space_idx + 1..record_len];
        let body = body.strip_suffix(b"\n").unwrap_or(body);
        if let Some(eq_idx) = body.iter().position(|&b| b == b'=') {
            let key = &body[..eq_idx];
            let val = &body[eq_idx + 1..];
            if key == b"path" {
                attrs.path = Some(String::from_utf8(val.to_vec()).map_err(|_| "invalid UTF-8 in PAX path".to_owned())?);
            } else if key == b"size" {
                let s = std::str::from_utf8(val).map_err(|_| "invalid UTF-8 in PAX size".to_owned())?;
                attrs.size = Some(s.parse().map_err(|_| "invalid PAX size value".to_owned())?);
            }
        }
        rest = &rest[record_len..];
    }
    Ok(attrs)
}

fn parse_ustar_name(header: &[u8; TAR_BLOCK_SIZE]) -> String {
    let name_bytes = header[0..100].split(|&b| b == 0).next().unwrap_or(&[]);
    let name = String::from_utf8_lossy(name_bytes);
    if header[257..262] == *b"ustar" {
        let prefix_bytes = header[345..500].split(|&b| b == 0).next().unwrap_or(&[]);
        if !prefix_bytes.is_empty() {
            let prefix = String::from_utf8_lossy(prefix_bytes);
            return format!("{prefix}/{name}");
        }
    }
    name.into_owned()
}

fn tar_entry_matches(raw_name: &str, target_name: &str) -> bool {
    let normalized = raw_name.replace('\\', "/");
    let normalized = normalized.trim_start_matches("./").trim_start_matches('/');
    if normalized.split('/').any(|seg| seg == "..") {
        return false;
    }
    normalized == target_name || (cfg!(windows) && normalized == format!("{target_name}.exe"))
}

enum InstallFile {
    Binary,
    Record,
    Control,
    Verified,
}

fn write_install_file<P: WriteProof>(proof: &P, target: &Path, bytes: &[u8], kind: InstallFile) -> Result<(), String> {
    let (stem, label) = match kind {
        InstallFile::Binary => {
            let parent = target.parent().ok_or("invalid Antigravity CLI binary destination")?;
            mixdog_fsio::create_dir_all(proof, parent).map_err(|e| format!("failed to create version directory: {e}"))?;
            (binary_filename(), "binary")
        }
        InstallFile::Record => ("install", "install.json"),
        InstallFile::Control => ("control", CONTROL_FILE),
        InstallFile::Verified => ("verified", VERIFIED_FILE),
    };
    let mut suffix = [0u8; 8];
    rand::rng().fill_bytes(&mut suffix);
    let staging = target.with_file_name(format!("{stem}.{}.tmp", encode_hex(&suffix)));
    let publish = || {
        let mut file = mixdog_fsio::OpenOptions::new().write(true).create_new(true).open(proof, &staging)?;
        file.write_all(bytes)?;
        file.flush()?;
        file.sync_all(proof)?;
        drop(file);
        #[cfg(unix)]
        if matches!(kind, InstallFile::Binary) {
            use std::os::unix::fs::PermissionsExt;
            mixdog_fsio::set_permissions(proof, &staging, std::fs::Permissions::from_mode(0o755))?;
        }
        mixdog_fsio::rename(proof, &staging, target)
    };
    publish().map_err(|err| {
        let _ = mixdog_fsio::remove_file(proof, &staging);
        format!("failed to write Antigravity CLI {label}: {err}")
    })
}

fn write_install_record_atomic_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, record: &InstallRecord) -> Result<(), String> {
    let payload = serde_json::to_vec(record).map_err(|e| format!("failed to serialize install record: {e}"))?;
    write_install_file(proof, &bin_dir.join("install.json"), &payload, InstallFile::Record)
}

/// Parses a recognized managed-version directory name (`<major>.<minor>[.<patch>...][-<pre>]`)
/// into a sortable key `(numeric_segments, is_stable_release, prerelease_suffix)`.
fn parse_managed_version(name: &str) -> Option<(Vec<u64>, bool, String)> {
    if !is_valid_version(name) || name.contains("..") {
        return None;
    }
    let split_idx = name.find(['-', '_']);
    let (core, suffix) = match split_idx {
        Some(idx) => (&name[..idx], Some(&name[idx + 1..])),
        None => (name, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    let mut nums = Vec::with_capacity(parts.len());
    for part in parts {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        nums.push(part.parse::<u64>().ok()?);
    }
    Some((nums, suffix.is_none(), suffix.unwrap_or_default().to_owned()))
}

/// Returns `true` if `name` is a recognized managed release version directory name.
pub fn is_managed_version_dir_name(name: &str) -> bool {
    parse_managed_version(name).is_some()
}

/// Safely cleans up stale staging artifacts and old managed version directories under `bin_dir`.
///
/// Old version directories are removed ONLY when `install.json` is readable, valid, and its active
/// version binary exists on disk, and cleanup ALWAYS retains at least the active version and the
/// previous active version (at least the 2 newest managed versions). Unrecognized sibling
/// directories are never deleted or modified.
pub fn cleanup_old_versions(bin_dir: &Path) -> Result<usize, String> {
    cleanup_old_versions_with_proof(&Unlaned, bin_dir, None)
}

fn cleanup_old_versions_with_proof<P: WriteProof>(proof: &P, bin_dir: &Path, previous_active: Option<&str>) -> Result<usize, String> {
    cleanup_except_running(proof, bin_dir, previous_active, &running_binaries())
}

fn cleanup_except_running<P: WriteProof>(proof: &P, bin_dir: &Path, previous_active: Option<&str>, running: &[PathBuf]) -> Result<usize, String> {
    let entries = match mixdog_fsio::read_dir(proof, bin_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(format!("failed to read Antigravity CLI bin directory: {e}")),
    };

    let control = read_control_with_proof(proof, bin_dir);
    // A damaged control state may name a pending build nobody can see, so nothing at all is removed.
    if control.damaged.is_some() {
        return Ok(0);
    }
    let installed = read_installed_record_with_proof(proof, bin_dir).map(|(record, _)| record);
    let active_version = installed.as_ref().map(|record| record.version.clone());
    let kept_previous = installed.and_then(|record| record.previous_version);
    let retained = |name: &str| {
        Some(name) == previous_active || Some(name) == kept_previous.as_deref() || Some(name) == control.pending_version.as_deref()
    };

    let mut removed = 0usize;
    let mut managed_dirs = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let Ok(file_type) = entry.file_type(proof) else {
            continue;
        };

        if file_type.is_file() {
            if name_str.ends_with(".tmp") && mixdog_fsio::remove_file(proof, &path).is_ok() {
                removed += 1;
            }
            continue;
        }

        if file_type.is_dir()
            && let Some(ver_key) = parse_managed_version(&name_str)
        {
            managed_dirs.push((name_str.into_owned(), path, ver_key));
        }
    }

    managed_dirs.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.0.cmp(&a.0)));
    for (index, (name, path, _)) in managed_dirs.into_iter().enumerate() {
        if running.iter().any(|binary| binary.parent() == Some(path.as_path())) {
            continue;
        }
        if index >= 2
            && let Some(active) = active_version.as_deref()
            && name != active
            && !retained(name.as_str())
        {
            if mixdog_fsio::remove_dir_all(proof, &path).is_ok() {
                removed += 1;
            }
            continue;
        }

        // Retained managed version dir (or unreadable install.json): remove only stray `.tmp` files inside.
        if let Ok(sub_entries) = mixdog_fsio::read_dir(proof, &path) {
            for sub in sub_entries.flatten() {
                let sub_name = sub.file_name();
                if sub_name.to_string_lossy().ends_with(".tmp")
                    && sub.file_type(proof).is_ok_and(|t| t.is_file())
                    && mixdog_fsio::remove_file(proof, sub.path()).is_ok()
                {
                    removed += 1;
                }
            }
        }
    }

    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    fn build_tar_header(name: &str, size: u64, typeflag: u8) -> [u8; TAR_BLOCK_SIZE] {
        let mut header = [0u8; TAR_BLOCK_SIZE];
        let name_bytes = name.as_bytes();
        let copy_len = name_bytes.len().min(100);
        header[..copy_len].copy_from_slice(&name_bytes[..copy_len]);
        header[100..108].copy_from_slice(b"0000755\0");
        header[108..116].copy_from_slice(b"0000000\0");
        header[116..124].copy_from_slice(b"0000000\0");
        let size_octal = format!("{size:011o}\0");
        header[124..136].copy_from_slice(size_octal.as_bytes());
        header[136..148].copy_from_slice(b"00000000000\0");
        header[148..156].fill(b' ');
        header[156] = typeflag;
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        let sum: u64 = header.iter().map(|&b| u64::from(b)).sum();
        let chk = format!("{sum:06o}\0 ");
        header[148..156].copy_from_slice(chk.as_bytes());
        header
    }

    fn append_tar_entry(tar: &mut Vec<u8>, name: &str, typeflag: u8, data: &[u8]) {
        tar.extend_from_slice(&build_tar_header(name, data.len() as u64, typeflag));
        tar.extend_from_slice(data);
        let rem = data.len() % TAR_BLOCK_SIZE;
        if rem != 0 {
            tar.resize(tar.len() + (TAR_BLOCK_SIZE - rem), 0);
        }
    }

    fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(raw).expect("gzip write");
        encoder.finish().expect("gzip finish")
    }

    #[test]
    fn platform_key_formatting_covers_os_arch_and_musl() {
        assert_eq!(agy_platform_key_for("windows", "x86_64", false).unwrap(), "windows_amd64");
        assert_eq!(agy_platform_key_for("windows", "aarch64", false).unwrap(), "windows_arm64");
        assert_eq!(agy_platform_key_for("macos", "aarch64", false).unwrap(), "darwin_arm64");
        assert_eq!(agy_platform_key_for("macos", "x86_64", false).unwrap(), "darwin_amd64");
        assert_eq!(agy_platform_key_for("linux", "x86_64", false).unwrap(), "linux_amd64");
        assert_eq!(agy_platform_key_for("linux", "aarch64", false).unwrap(), "linux_arm64");
        assert_eq!(agy_platform_key_for("linux", "x86_64", true).unwrap(), "linux_amd64_musl");
        assert_eq!(agy_platform_key_for("linux", "aarch64", true).unwrap(), "linux_arm64_musl");
        assert!(agy_platform_key_for("freebsd", "x86_64", false).is_err());
        assert!(agy_platform_key_for("linux", "riscv64", false).is_err());
    }

    #[test]
    fn base_env_disables_auto_update_and_sets_file_auth_marker() {
        assert_eq!(
            agy_base_env(),
            vec![("AGY_CLI_DISABLE_AUTO_UPDATE", "true"), ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1"), ("SSH_TTY", "mixdog-agy-file-auth")]
        );
    }

    #[test]
    fn manifest_validation_accepts_valid_and_rejects_untrusted() {
        let sha = "a".repeat(128);
        let valid = serde_json::json!({
            "version": "1.5.9-rc.1",
            "url": "https://storage.googleapis.com/antigravity-releases/1.5.9/agy.tar.gz",
            "sha512": sha,
        })
        .to_string();
        let parsed = validate_manifest(&valid).expect("valid manifest");
        assert_eq!(parsed.version, "1.5.9-rc.1");

        // Reject bad version (path traversal or non-digit prefix)
        let bad_ver = serde_json::json!({
            "version": "../1.5.9",
            "url": "https://storage.googleapis.com/antigravity-releases/agy.tar.gz",
            "sha512": sha,
        })
        .to_string();
        assert!(validate_manifest(&bad_ver).is_err());

        // Reject HTTP or non-Google storage host
        let bad_host = serde_json::json!({
            "version": "1.5.9",
            "url": "https://evil.example.com/agy.tar.gz",
            "sha512": sha,
        })
        .to_string();
        assert!(validate_manifest(&bad_host).is_err());

        let bad_scheme = serde_json::json!({
            "version": "1.5.9",
            "url": "http://storage.googleapis.com/antigravity-releases/agy.tar.gz",
            "sha512": sha,
        })
        .to_string();
        assert!(validate_manifest(&bad_scheme).is_err());

        // Reject malformed SHA-512
        let bad_sha = serde_json::json!({
            "version": "1.5.9",
            "url": "https://storage.googleapis.com/antigravity-releases/agy.tar.gz",
            "sha512": "deadbeef",
        })
        .to_string();
        assert!(validate_manifest(&bad_sha).is_err());
    }

    #[test]
    fn sha512_verification_detects_match_and_mismatch() {
        let payload = b"antigravity-cli-binary-payload";
        let expected = encode_hex(&Sha512::digest(payload));
        assert!(verify_sha512(payload, &expected).is_ok());
        assert!(verify_sha512(payload, &expected.to_uppercase()).is_ok());
        assert!(verify_sha512(b"tampered", &expected).is_err());
    }

    #[test]
    fn pure_rust_tar_gz_extraction_handles_ustar_and_pax_headers() {
        let mut tar = Vec::new();
        append_tar_entry(&mut tar, "README.txt", b'0', b"ignore me");
        let pax_record = {
            let kv = "path=./antigravity\n";
            // Length includes digits + space + kv.
            let mut len = kv.len() + 2;
            loop {
                let candidate = format!("{len} {kv}");
                if candidate.len() == len {
                    break candidate;
                }
                len = candidate.len();
            }
        };
        append_tar_entry(&mut tar, "PaxHeader", b'x', pax_record.as_bytes());
        append_tar_entry(&mut tar, "placeholder", b'0', b"\x7fELF-antigravity-bin");
        tar.resize(tar.len() + TAR_BLOCK_SIZE * 2, 0);

        let gz = gzip_bytes(&tar);
        let extracted = extract_tar_gz_entry(&gz, "antigravity").expect("extract antigravity");
        assert_eq!(extracted, b"\x7fELF-antigravity-bin");
        assert!(extract_tar_gz_entry(&gz, "missing").is_err());
    }

    #[test]
    fn safe_cleanup_retains_active_and_previous_versions_and_skips_unrecognized_dirs() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        let oldest_dir = bin_dir.join("0.9.0");
        let prev_dir = bin_dir.join("1.5.9");
        let cur_dir = bin_dir.join("1.5.10");
        let user_dir = bin_dir.join("custom-notes");
        let year_dir = bin_dir.join("2026-backup");
        for dir in [&oldest_dir, &prev_dir, &cur_dir, &user_dir, &year_dir] {
            mixdog_fsio::create_dir_all(&Unlaned, dir).unwrap();
        }

        let oldest_bin = release_binary_path(&bin_dir, "0.9.0");
        let prev_bin = release_binary_path(&bin_dir, "1.5.9");
        let cur_bin = release_binary_path(&bin_dir, "1.5.10");
        mixdog_fsio::write(&Unlaned, &oldest_bin, b"oldest").unwrap();
        mixdog_fsio::write(&Unlaned, &prev_bin, b"prev").unwrap();
        mixdog_fsio::write(&Unlaned, &cur_bin, b"cur").unwrap();

        let user_tmp = user_dir.join("keep.tmp");
        mixdog_fsio::write(&Unlaned, &user_tmp, b"user-file").unwrap();
        let stray_top_tmp = bin_dir.join("install.abc.tmp");
        let stray_inner_tmp = cur_dir.join("agy.abc.tmp");
        mixdog_fsio::write(&Unlaned, &stray_top_tmp, b"tmp").unwrap();
        mixdog_fsio::write(&Unlaned, &stray_inner_tmp, b"tmp").unwrap();

        // Corrupt install.json: must NOT delete any version directories, only managed `.tmp` files.
        mixdog_fsio::write(&Unlaned, bin_dir.join("install.json"), b"{not valid json").unwrap();
        let removed_corrupt = cleanup_old_versions(&bin_dir).expect("cleanup with corrupt install.json");
        assert_eq!(removed_corrupt, 2);
        assert!(!mixdog_fsio::exists(&Unlaned, &stray_top_tmp).unwrap());
        assert!(!mixdog_fsio::exists(&Unlaned, &stray_inner_tmp).unwrap());
        assert!(mixdog_fsio::is_dir(&Unlaned, &oldest_dir));
        assert!(mixdog_fsio::is_dir(&Unlaned, &prev_dir));
        assert!(mixdog_fsio::is_dir(&Unlaned, &cur_dir));
        assert!(mixdog_fsio::is_file(&Unlaned, &user_tmp));
        assert!(installed_agy_binary(tmp.path()).is_none());

        // Valid install.json: removes oldest (0.9.0), keeps active (1.5.10) + previous (1.5.9),
        // and never touches unrecognized sibling directories.
        write_record(&bin_dir, "1.5.10", None);
        let (ver, path) = installed_agy_binary(tmp.path()).expect("installed binary");
        assert_eq!(ver, "1.5.10");
        assert_eq!(path, cur_bin);

        assert_eq!(cleanup_except_running(&Unlaned, &bin_dir, None, std::slice::from_ref(&oldest_bin)).unwrap(), 0);
        assert!(mixdog_fsio::is_file(&Unlaned, &oldest_bin), "an idle session may still be running an older build");
        let removed_valid = cleanup_old_versions(&bin_dir).expect("cleanup with valid install.json");
        assert_eq!(removed_valid, 1);
        assert!(!mixdog_fsio::exists(&Unlaned, &oldest_dir).unwrap());
        assert!(mixdog_fsio::is_file(&Unlaned, &prev_bin), "previous active version must be retained");
        assert!(mixdog_fsio::is_file(&Unlaned, &cur_bin), "active version must be retained");
        assert!(mixdog_fsio::is_dir(&Unlaned, &user_dir), "arbitrary sibling dir must never be deleted");
        assert!(mixdog_fsio::is_file(&Unlaned, &user_tmp), "files inside arbitrary sibling dir must remain intact");
        assert!(mixdog_fsio::is_dir(&Unlaned, &year_dir), "non-version dir must never be deleted");
    }

    #[test]
    fn cleanup_retains_explicit_previous_active_version_during_rollback() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        for ver in ["1.0.0", "1.5.8", "1.5.9", "1.6.0"] {
            let dir = bin_dir.join(ver);
            mixdog_fsio::create_dir_all(&Unlaned, &dir).unwrap();
            mixdog_fsio::write(&Unlaned, release_binary_path(&bin_dir, ver), ver.as_bytes()).unwrap();
        }
        write_record(&bin_dir, "1.5.8", None);

        let removed = cleanup_old_versions_with_proof(&Unlaned, &bin_dir, Some("1.5.9")).expect("cleanup rollback");
        assert_eq!(removed, 1);
        assert!(!mixdog_fsio::exists(&Unlaned, bin_dir.join("1.0.0")).unwrap());
        assert!(mixdog_fsio::is_dir(&Unlaned, bin_dir.join("1.5.8")));
        assert!(mixdog_fsio::is_dir(&Unlaned, bin_dir.join("1.5.9")));
        assert!(mixdog_fsio::is_dir(&Unlaned, bin_dir.join("1.6.0")));
    }

    fn write_record(bin_dir: &Path, version: &str, previous: Option<&str>) {
        let record = InstallRecord { version: version.to_owned(), checked_at: 1_700_000_000_000, previous_version: previous.map(str::to_owned) };
        write_install_record_atomic_with_proof(&Unlaned, bin_dir, &record).unwrap();
    }

    fn managed_dir_with(versions: &[&str], active: &str) -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        for ver in versions {
            mixdog_fsio::create_dir_all(&Unlaned, bin_dir.join(ver)).unwrap();
            mixdog_fsio::write(&Unlaned, release_binary_path(&bin_dir, ver), ver.as_bytes()).unwrap();
        }
        write_record(&bin_dir, active, None);
        (tmp, bin_dir)
    }

    fn active_of(bin_dir: &Path) -> String {
        read_installed_record_with_proof(&Unlaned, bin_dir).expect("active build").0.version
    }

    fn previous_of(bin_dir: &Path) -> Option<String> {
        read_install_record_with_proof(&Unlaned, bin_dir).and_then(|record| record.previous_version)
    }

    fn control_of(bin_dir: &Path) -> BinaryControl {
        read_control_with_proof(&Unlaned, bin_dir)
    }

    fn activate(bin_dir: &Path, version: &str) -> InFlightResult {
        decide_under_gate(&Unlaned, bin_dir, |_| activate_with_proof(&Unlaned, bin_dir, control_of(bin_dir), version), |_| true)
    }

    fn defer(bin_dir: &Path, version: &str, idle: bool, by_user: bool) -> SwitchOutcome {
        switch_or_defer_with_proof(&Unlaned, bin_dir, control_of(bin_dir), version, idle, false, by_user).unwrap()
    }

    fn basis(bin_dir: &Path, intent: UpdateIntent) -> Result<UpdateBasis, String> {
        UpdateBasis::start(&control_of(bin_dir), read_installed_record_with_proof(&Unlaned, bin_dir).map(|(record, _)| record.version), intent)
    }

    fn pending_switch(bin_dir: &Path) -> Option<String> {
        apply_pending_with_proof(&Unlaned, bin_dir, true).unwrap().map(|(_, version)| version)
    }

    fn record_check(bin_dir: &Path, version: &str, handshake: Handshake) {
        let binary = release_binary_path(bin_dir, version);
        let bytes = mixdog_fsio::read(&Unlaned, &binary).unwrap();
        let verified = VerifiedBuild { manifest_sha512: "ab".repeat(64), binary_sha512: encode_hex(&Sha512::digest(&bytes)), handshake };
        mixdog_fsio::write(&Unlaned, bin_dir.join(version).join(VERIFIED_FILE), serde_json::to_vec(&verified).unwrap()).unwrap();
    }

    #[test]
    fn only_the_auto_policy_checks_for_a_newer_build_on_its_own() {
        let checked = 1_000;
        let due = checked + UPDATE_INTERVAL_MS;
        assert!(background_update_due(UpdatePolicy::Auto, checked, due));
        assert!(!background_update_due(UpdatePolicy::Auto, checked, due - 1));
        assert!(!background_update_due(UpdatePolicy::Manual, checked, due), "manual suppresses the background update");
        assert!(!background_update_due(UpdatePolicy::Hold, checked, due), "hold suppresses the background update");

        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9"], "1.5.9");
        assert_eq!(control_of(&bin_dir).policy, UpdatePolicy::Auto, "no control file is the auto policy");
        assert_eq!(control_of(&bin_dir).damaged, None);
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Manual).unwrap();
        assert_eq!(control_of(&bin_dir).policy, UpdatePolicy::Manual, "the policy is persisted");
    }

    /// A build that could not be downloaded or staged is tried again with the next check, not with the next request.
    #[tokio::test]
    async fn a_failed_download_waits_for_the_next_check() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let serves_nothing = std::thread::spawn(move || drop(listener.accept()));
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9"], "1.5.9");
        let now = mixdog_rt::time::now_ms_u64();
        assert!(background_update_due(UpdatePolicy::Auto, read_install_record_with_proof(&Unlaned, &bin_dir).unwrap().checked_at, now));

        let url = format!("http://{address}/agy");
        let manifest = ReleaseManifest { version: "1.6.0".to_owned(), url: url.clone(), sha512: "ab".repeat(64) };
        let basis = basis(&bin_dir, UpdateIntent::Automatic).unwrap();
        let installed = read_installed_record_with_proof(&Unlaned, &bin_dir);
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let failed = prepare_and_commit(&bin_dir, &http, None, installed, &basis, manifest, url::Url::parse(&url).unwrap()).await.expect_err("no build came");
        serves_nothing.join().unwrap();

        let record = read_install_record_with_proof(&Unlaned, &bin_dir).unwrap();
        assert!(!background_update_due(UpdatePolicy::Auto, record.checked_at, now), "the next request starts no download");
        assert!(background_update_due(UpdatePolicy::Auto, record.checked_at, record.checked_at + UPDATE_INTERVAL_MS));
        assert_eq!((active_of(&bin_dir), control_of(&bin_dir).last_error), ("1.5.9".to_owned(), Some(failed)));
    }

    #[test]
    fn binary_actions_are_a_closed_vocabulary_without_paths() {
        assert_eq!(AgyBinaryAction::parse("check", None), Some(AgyBinaryAction::Check));
        assert_eq!(AgyBinaryAction::parse("update", None), Some(AgyBinaryAction::Update));
        assert_eq!(AgyBinaryAction::parse("rollback", None), Some(AgyBinaryAction::Rollback));
        assert_eq!(AgyBinaryAction::parse("setPolicy", Some("hold")), Some(AgyBinaryAction::SetPolicy(UpdatePolicy::Hold)));
        for action in ["check", "update", "rollback"] {
            assert_eq!(AgyBinaryAction::parse(action, Some("hold")), None, "{action} takes no policy");
        }
        assert_eq!(AgyBinaryAction::parse("setPolicy", None), None);
        assert_eq!(AgyBinaryAction::parse("setPolicy", Some("/usr/bin/agy")), None);
        assert_eq!(AgyBinaryAction::parse("/usr/bin/agy", None), None);
    }

    #[test]
    fn state_files_naming_a_path_instead_of_a_version_name_nothing() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9"], "1.5.9");
        let raw = serde_json::json!({ "policy": "hold", "pendingVersion": "/opt/agy", "pendingRollback": true, "pendingByUser": true });
        mixdog_fsio::write(&Unlaned, bin_dir.join(CONTROL_FILE), raw.to_string().as_bytes()).unwrap();
        let control = control_of(&bin_dir);
        assert_eq!(control.policy, UpdatePolicy::Hold);
        assert_eq!(control.pending_version, None);
        assert!(!control.pending_rollback && !control.pending_by_user);

        write_record(&bin_dir, "1.5.9", Some("../../evil"));
        assert_eq!(previous_of(&bin_dir), None);
        assert!(rollback_with_proof(&Unlaned, &bin_dir, true).is_err());
    }

    #[test]
    fn a_malformed_control_file_holds_the_build_until_a_policy_is_chosen() {
        let versions = ["1.0.0", "1.4.0", "1.5.8", "1.5.9", "1.6.0"];
        let (_tmp, bin_dir) = managed_dir_with(&versions, "1.6.0");
        mixdog_fsio::write(&Unlaned, bin_dir.join(CONTROL_FILE), b"{\"policy\":\"auto\",\"pendingVersion\":").unwrap();
        let control = control_of(&bin_dir);
        assert!(control.damaged.is_some());
        assert_eq!(control.policy, UpdatePolicy::Hold);
        assert!(!background_update_due(control.policy, 0, u64::MAX), "a damaged state starts no background update");
        assert!(basis(&bin_dir, UpdateIntent::User).is_err(), "nor an update the user asks for");
        assert_eq!(pending_switch(&bin_dir), None);
        assert!(record_check_with_proof(&Unlaned, &bin_dir, Some("1.7.0"), None).is_err(), "a damaged state is never written back");
        let stray = bin_dir.join("install.json.tmp");
        let nested = bin_dir.join("1.0.0").join("agy.tmp");
        mixdog_fsio::write(&Unlaned, &stray, b"partial").unwrap();
        mixdog_fsio::write(&Unlaned, &nested, b"partial").unwrap();
        assert_eq!(cleanup_old_versions(&bin_dir).unwrap(), 0, "it may name a pending build, so nothing is removed");
        for kept in versions {
            assert!(mixdog_fsio::is_file(&Unlaned, release_binary_path(&bin_dir, kept)), "{kept} must stay on disk");
        }
        assert!(mixdog_fsio::is_file(&Unlaned, &stray) && mixdog_fsio::is_file(&Unlaned, &nested), "temporary files stay too");
        let status = read_status_with_proof(&Unlaned, &bin_dir, false, &[], true);
        assert_eq!(status.policy, UpdatePolicy::Hold);
        assert!(status.last_error.as_deref().is_some_and(|error| error.contains("held until a policy is chosen")), "the damage is reported");

        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Manual).unwrap();
        let control = control_of(&bin_dir);
        assert_eq!((control.policy, control.damaged), (UpdatePolicy::Manual, None), "choosing a policy replaces the damaged state");
    }

    #[test]
    fn an_unreadable_control_file_is_damaged_rather_than_auto() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9"], "1.5.9");
        mixdog_fsio::create_dir_all(&Unlaned, bin_dir.join(CONTROL_FILE)).unwrap();
        let control = control_of(&bin_dir);
        assert!(control.damaged.is_some());
        assert_eq!(control.policy, UpdatePolicy::Hold);
        assert!(read_status_with_proof(&Unlaned, &bin_dir, false, &[], true).last_error.is_some());
    }

    #[test]
    fn cleanup_never_removes_the_kept_rollback_target_or_the_pending_build() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.0.0", "1.4.0", "1.5.8", "1.5.9", "1.6.0"], "1.6.0");
        write_record(&bin_dir, "1.6.0", Some("1.0.0"));
        let control = BinaryControl { pending_version: Some("1.4.0".to_owned()), ..BinaryControl::default() };
        write_control_with_proof(&Unlaned, &bin_dir, &control).unwrap();

        let removed = cleanup_old_versions(&bin_dir).expect("cleanup");
        assert_eq!(removed, 1);
        assert!(!mixdog_fsio::exists(&Unlaned, bin_dir.join("1.5.8")).unwrap());
        for kept in ["1.0.0", "1.4.0", "1.5.9", "1.6.0"] {
            assert!(mixdog_fsio::is_file(&Unlaned, release_binary_path(&bin_dir, kept)), "{kept} must stay on disk");
        }
    }

    #[test]
    fn activation_publishes_the_replaced_build_as_the_rollback_target_with_it() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.8", "1.5.9", "1.6.0", "1.7.0"], "1.5.8");
        let (path, version) = activate(&bin_dir, "1.7.0").expect("activate");
        assert_eq!((path, version.as_str()), (release_binary_path(&bin_dir, "1.7.0"), "1.7.0"));
        assert_eq!(active_of(&bin_dir), "1.7.0");
        let raw = mixdog_fsio::read_to_string(&Unlaned, bin_dir.join("install.json")).unwrap();
        let record: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!((record["version"].as_str(), record["previousVersion"].as_str()), (Some("1.7.0"), Some("1.5.8")), "one rename publishes both");
        assert!(!mixdog_fsio::exists(&Unlaned, bin_dir.join(CONTROL_FILE)).unwrap(), "nothing pending, so no control state is written");
        assert!(mixdog_fsio::is_file(&Unlaned, release_binary_path(&bin_dir, "1.5.8")), "the oldest build is the rollback target and stays");
        assert!(!mixdog_fsio::exists(&Unlaned, bin_dir.join("1.5.9")).unwrap());
        assert!(activate(&bin_dir, "9.9.9").is_err(), "a build that is not on disk never becomes active");
        assert_eq!((active_of(&bin_dir), previous_of(&bin_dir)), ("1.7.0".to_owned(), Some("1.5.8".to_owned())));
    }

    #[test]
    fn the_rollback_target_comes_from_install_json_alone() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.8", "1.5.9", "1.6.0"], "1.6.0");
        let stale = serde_json::json!({ "policy": "auto", "previousVersion": "1.5.8", "pendingVersion": "1.6.0" });
        mixdog_fsio::write(&Unlaned, bin_dir.join(CONTROL_FILE), stale.to_string().as_bytes()).unwrap();
        assert!(rollback_with_proof(&Unlaned, &bin_dir, true).is_err(), "control.json names no rollback target");
        assert_eq!(pending_switch(&bin_dir), None, "a pending switch to the active build is cleared, not re-applied");
        assert_eq!(control_of(&bin_dir).pending_version, None);

        write_record(&bin_dir, "1.6.0", Some("1.5.9"));
        assert_eq!(read_status_with_proof(&Unlaned, &bin_dir, false, &[], true).rollback_version.as_deref(), Some("1.5.9"));
        assert_eq!(rollback_with_proof(&Unlaned, &bin_dir, true).unwrap(), SwitchOutcome::Activated);
        assert_eq!((active_of(&bin_dir), previous_of(&bin_dir)), ("1.5.9".to_owned(), Some("1.6.0".to_owned())));
    }

    #[test]
    fn a_busy_host_defers_the_switch_until_every_host_is_idle() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.5.9");
        record_check(&bin_dir, "1.6.0", Handshake::Passed);
        assert_eq!(defer(&bin_dir, "1.6.0", false, false), SwitchOutcome::Pending);
        assert_eq!(active_of(&bin_dir), "1.5.9", "a busy host keeps the active build");
        assert_eq!(control_of(&bin_dir).pending_version.as_deref(), Some("1.6.0"));

        assert_eq!(apply_pending_with_proof(&Unlaned, &bin_dir, false).unwrap(), None);
        assert_eq!(active_of(&bin_dir), "1.5.9");

        let switched = apply_pending_with_proof(&Unlaned, &bin_dir, true).unwrap();
        assert_eq!(switched, Some((release_binary_path(&bin_dir, "1.6.0"), "1.6.0".to_owned())));
        assert_eq!(active_of(&bin_dir), "1.6.0");
        assert_eq!(control_of(&bin_dir).pending_version, None);
        assert_eq!(previous_of(&bin_dir).as_deref(), Some("1.5.9"));
        assert_eq!(pending_switch(&bin_dir), None, "nothing is pending any more");

        assert_eq!(defer(&bin_dir, "1.5.9", true, false), SwitchOutcome::Activated, "an idle pool switches at once");
        assert_eq!(active_of(&bin_dir), "1.5.9");
    }

    #[test]
    fn a_pending_build_gone_from_disk_is_dropped_instead_of_switched() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.5.9");
        defer(&bin_dir, "1.6.0", false, false);
        mixdog_fsio::remove_file(&Unlaned, release_binary_path(&bin_dir, "1.6.0")).unwrap();
        assert_eq!(pending_switch(&bin_dir), None);
        assert_eq!(active_of(&bin_dir), "1.5.9");
        let control = control_of(&bin_dir);
        assert_eq!(control.pending_version, None);
        assert!(control.last_error.is_some());
    }

    #[test]
    fn rollback_holds_the_previous_build_until_the_hold_is_released() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.5.9");
        activate(&bin_dir, "1.6.0").unwrap();
        let generation = control_of(&bin_dir).generation;

        assert_eq!(rollback_with_proof(&Unlaned, &bin_dir, true).unwrap(), SwitchOutcome::Activated);
        assert_eq!(active_of(&bin_dir), "1.5.9");
        let control = control_of(&bin_dir);
        assert_eq!(control.policy, UpdatePolicy::Hold);
        assert_ne!(control.generation, generation, "a rollback supersedes updates in flight");
        assert_eq!(previous_of(&bin_dir).as_deref(), Some("1.6.0"), "the build rolled back from stays kept");
        assert!(!background_update_due(control.policy, 0, u64::MAX), "a rollback is not undone by the background update");

        assert_eq!(rollback_with_proof(&Unlaned, &bin_dir, false).unwrap(), SwitchOutcome::Pending);
        assert_eq!(active_of(&bin_dir), "1.5.9", "a rollback also waits for idle hosts");
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Hold).unwrap();
        let control = control_of(&bin_dir);
        assert!(control.pending_rollback && control.pending_version.as_deref() == Some("1.6.0"), "a pending rollback survives policy changes");

        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Auto).unwrap();
        let control = control_of(&bin_dir);
        assert_eq!(control.policy, UpdatePolicy::Auto, "only an explicit release ends the hold");
        assert!(background_update_due(control.policy, 0, UPDATE_INTERVAL_MS));
        assert_eq!(pending_switch(&bin_dir).as_deref(), Some("1.6.0"));
    }

    #[test]
    fn a_policy_change_drops_a_pending_upgrade_it_does_not_allow() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.5.9");
        defer(&bin_dir, "1.6.0", false, false);
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Manual).unwrap();
        assert_eq!(control_of(&bin_dir).pending_version, None, "an automatic upgrade does not outlive the auto policy");

        defer(&bin_dir, "1.6.0", false, true);
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Auto).unwrap();
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Manual).unwrap();
        assert_eq!(control_of(&bin_dir).pending_version.as_deref(), Some("1.6.0"), "an upgrade the user asked for stays under manual");
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Hold).unwrap();
        assert_eq!(control_of(&bin_dir).pending_version, None, "but not under hold");
        assert_eq!(pending_switch(&bin_dir), None);
        assert_eq!(active_of(&bin_dir), "1.5.9");
    }

    #[test]
    fn an_update_superseded_while_it_was_prepared_is_discarded_at_commit() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0", "1.7.0"], "1.6.0");
        write_record(&bin_dir, "1.6.0", Some("1.5.9"));

        let automatic = basis(&bin_dir, UpdateIntent::Automatic).unwrap();
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Hold).unwrap();
        assert!(commit_update_with_proof(&Unlaned, &bin_dir, "1.7.0", &automatic, true).is_err(), "a hold discards it");
        assert_eq!((active_of(&bin_dir), control_of(&bin_dir).pending_version), ("1.6.0".to_owned(), None));

        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Auto).unwrap();
        let automatic = basis(&bin_dir, UpdateIntent::Automatic).unwrap();
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Manual).unwrap();
        set_policy_with_proof(&Unlaned, &bin_dir, UpdatePolicy::Auto).unwrap();
        assert!(commit_update_with_proof(&Unlaned, &bin_dir, "1.7.0", &automatic, false).is_err(), "a policy round trip still supersedes it");
        assert_eq!(control_of(&bin_dir).pending_version, None, "a superseded update queues nothing");

        let user = basis(&bin_dir, UpdateIntent::User).unwrap();
        assert_eq!(rollback_with_proof(&Unlaned, &bin_dir, true).unwrap(), SwitchOutcome::Activated);
        assert!(commit_update_with_proof(&Unlaned, &bin_dir, "1.7.0", &user, true).is_err(), "a rollback supersedes even a user update");
        assert_eq!(active_of(&bin_dir), "1.5.9");
        assert!(basis(&bin_dir, UpdateIntent::User).is_err(), "and the hold it sets refuses new updates");
    }

    #[test]
    fn a_pending_upgrade_switches_under_manual_only_when_the_user_asked_for_it() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.5.9");
        record_check(&bin_dir, "1.6.0", Handshake::Passed);
        let automatic = basis(&bin_dir, UpdateIntent::Automatic).unwrap();
        assert_eq!(commit_update_with_proof(&Unlaned, &bin_dir, "1.6.0", &automatic, false).unwrap(), SwitchOutcome::Pending);
        assert!(!control_of(&bin_dir).pending_by_user);
        let mut control = control_of(&bin_dir);
        control.policy = UpdatePolicy::Manual;
        write_control_with_proof(&Unlaned, &bin_dir, &control).unwrap();
        assert_eq!(pending_switch(&bin_dir), None, "an automatic pending upgrade never switches under manual");
        assert_eq!(active_of(&bin_dir), "1.5.9");
        let control = control_of(&bin_dir);
        assert!(control.pending_version.is_none() && control.last_error.is_some());

        let user = basis(&bin_dir, UpdateIntent::User).unwrap();
        assert_eq!(commit_update_with_proof(&Unlaned, &bin_dir, "1.6.0", &user, false).unwrap(), SwitchOutcome::Pending);
        assert!(control_of(&bin_dir).pending_by_user);
        assert_eq!(pending_switch(&bin_dir).as_deref(), Some("1.6.0"), "a pending update the user asked for switches under manual");
        assert_eq!(previous_of(&bin_dir).as_deref(), Some("1.5.9"));
    }

    #[test]
    fn an_update_without_an_active_build_commits_through_the_same_idle_gate() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        mixdog_fsio::create_dir_all(&Unlaned, bin_dir.join("1.6.0")).unwrap();
        mixdog_fsio::write(&Unlaned, release_binary_path(&bin_dir, "1.6.0"), b"1.6.0").unwrap();

        let user = basis(&bin_dir, UpdateIntent::User).unwrap();
        assert_eq!(user.active, None);
        assert_eq!(commit_update_with_proof(&Unlaned, &bin_dir, "1.6.0", &user, false).unwrap(), SwitchOutcome::Pending);
        assert!(read_install_record_with_proof(&Unlaned, &bin_dir).is_none(), "a busy pool gets no active build");
        assert_eq!(commit_update_with_proof(&Unlaned, &bin_dir, "1.6.0", &user, true).unwrap(), SwitchOutcome::Activated);
        assert_eq!(active_of(&bin_dir), "1.6.0");
        assert!(commit_update_with_proof(&Unlaned, &bin_dir, "1.6.0", &user, true).is_err(), "prepared before a build became active");
    }

    #[test]
    fn a_staged_build_is_reused_only_while_it_matches_what_was_verified() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        let target = release_binary_path(&bin_dir, "1.6.0");
        let manifest_sha = "AB".repeat(64);
        assert!(!staged_build_verified(&Unlaned, &target, &manifest_sha), "nothing is staged");

        stage_payload_with_proof(&Unlaned, &target, b"agy-1.6.0".to_vec(), false, &manifest_sha).unwrap();
        assert!(staged_build_verified(&Unlaned, &target, &manifest_sha));
        assert!(staged_build_verified(&Unlaned, &target, &manifest_sha.to_lowercase()));
        assert!(!staged_build_verified(&Unlaned, &target, &"cd".repeat(64)), "another manifest's download is fetched again");
        mixdog_fsio::write(&Unlaned, &target, b"tampered").unwrap();
        assert!(!staged_build_verified(&Unlaned, &target, &manifest_sha), "changed bytes are fetched again");

        let unverified = release_binary_path(&bin_dir, "1.7.0");
        mixdog_fsio::create_dir_all(&Unlaned, bin_dir.join("1.7.0")).unwrap();
        mixdog_fsio::write(&Unlaned, &unverified, b"agy-1.7.0").unwrap();
        assert!(!staged_build_verified(&Unlaned, &unverified, &manifest_sha), "a directory nobody verified is fetched again");
    }

    #[test]
    fn a_pending_build_switches_only_while_its_bytes_are_the_ones_that_passed_the_check() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.5.9");
        defer(&bin_dir, "1.6.0", false, true);
        assert_eq!(pending_switch(&bin_dir), None, "a build with no passed check is dropped");
        assert_eq!(active_of(&bin_dir), "1.5.9");
        assert!(control_of(&bin_dir).last_error.is_some());

        record_check(&bin_dir, "1.6.0", Handshake::Failed);
        defer(&bin_dir, "1.6.0", false, true);
        assert_eq!(pending_switch(&bin_dir), None, "a build that failed its check is dropped");

        record_check(&bin_dir, "1.6.0", Handshake::Passed);
        mixdog_fsio::write(&Unlaned, release_binary_path(&bin_dir, "1.6.0"), b"restaged").unwrap();
        defer(&bin_dir, "1.6.0", false, true);
        assert_eq!(pending_switch(&bin_dir), None, "bytes rewritten after the check are dropped");

        record_check(&bin_dir, "1.6.0", Handshake::Passed);
        defer(&bin_dir, "1.6.0", false, true);
        assert_eq!(pending_switch(&bin_dir).as_deref(), Some("1.6.0"));
    }

    #[test]
    fn a_first_install_never_adopts_a_build_that_failed_its_check() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        let target = release_binary_path(&bin_dir, "1.6.0");
        let manifest_sha = "ab".repeat(64);
        assert_eq!(reusable_first_install(&Unlaned, &target, &manifest_sha, "1.6.0"), Ok(false), "nothing staged is downloaded");

        stage_payload_with_proof(&Unlaned, &target, b"agy-1.6.0".to_vec(), false, &manifest_sha).unwrap();
        assert_eq!(reusable_first_install(&Unlaned, &target, &manifest_sha, "1.6.0"), Ok(false), "unchecked bytes are downloaded again");
        record_handshake_with_proof(&Unlaned, &target, Handshake::Passed).unwrap();
        assert_eq!(reusable_first_install(&Unlaned, &target, &manifest_sha, "1.6.0"), Ok(true), "bytes that passed are reused");

        let rejected = reject_staged_with_proof(&Unlaned, &bin_dir, &target, "handshake failed".to_owned());
        assert!(rejected.is_ok());
        assert_eq!(read_verified(&Unlaned, &target).map(|verified| verified.handshake), Some(Handshake::Failed));
        assert!(reusable_first_install(&Unlaned, &target, &manifest_sha, "1.6.0").is_err(), "a failed build is not installed");

        record_handshake_with_proof(&Unlaned, &target, Handshake::Passed).unwrap();
        assert!(candidate_passed(&Unlaned, &target));
        mixdog_fsio::write(&Unlaned, &target, b"tampered").unwrap();
        assert!(!candidate_passed(&Unlaned, &target), "a pass belongs to the bytes that were checked");
        assert_eq!(reusable_first_install(&Unlaned, &target, &manifest_sha, "1.6.0"), Ok(false), "changed bytes are downloaded again");
    }

    #[test]
    fn an_external_binary_is_reported_without_a_managed_version() {
        let (_tmp, bin_dir) = managed_dir_with(&["1.5.9", "1.6.0"], "1.6.0");
        write_record(&bin_dir, "1.6.0", Some("1.5.9"));
        let control = BinaryControl { policy: UpdatePolicy::Hold, latest_version: Some("1.7.0".to_owned()), ..BinaryControl::default() };
        write_control_with_proof(&Unlaned, &bin_dir, &control).unwrap();
        let external_path = PathBuf::from("/opt/agy/agy");

        let external = read_status_with_proof(&Unlaned, &bin_dir, true, std::slice::from_ref(&external_path), true);
        assert!(external.external);
        assert_eq!((external.installed_version, external.checked_at, external.update_available), (None, None, None));
        assert_eq!((external.pending_version, external.rollback_version), (None, None));
        assert!(external.running_versions.is_empty(), "an external binary has no managed version to show");
        let wire = serde_json::to_value(read_status_with_proof(&Unlaned, &bin_dir, true, &[], true)).unwrap();
        assert_eq!(wire["external"], serde_json::json!(true));
        assert!(wire.get("installedVersion").is_none() && wire.get("updateAvailable").is_none());

        let running = [release_binary_path(&bin_dir, "1.5.9"), release_binary_path(&bin_dir, "1.6.0"), external_path];
        let managed = read_status_with_proof(&Unlaned, &bin_dir, false, &running, false);
        assert!(!managed.external);
        assert_eq!(managed.installed_version.as_deref(), Some("1.6.0"));
        assert_eq!(managed.checked_at, Some(1_700_000_000_000));
        assert_eq!(managed.update_available.as_deref(), Some("1.7.0"));
        assert_eq!(managed.rollback_version.as_deref(), Some("1.5.9"));
        assert_eq!(managed.running_versions, vec!["1.5.9".to_owned(), "1.6.0".to_owned()], "the installed build is reported running too");
        assert_eq!(managed.policy, UpdatePolicy::Hold);
        assert!(!managed.hosts_idle);
        let wire = serde_json::to_value(&managed).unwrap();
        assert_eq!(wire["policy"], serde_json::json!("hold"));
        assert_eq!(wire["installedVersion"], serde_json::json!("1.6.0"));
        assert_eq!(wire["runningVersions"], serde_json::json!(["1.5.9", "1.6.0"]));
    }

    #[tokio::test]
    async fn resolve_agy_binary_with_version_on_lane_returns_installed_version() {
        let tokens = mixdog_rt::testing::tokens();
        let io = CredentialIo { read: tokens.interactive_io, write: tokens.durability_io };
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = agy_bin_dir(tmp.path());
        let ver_dir = bin_dir.join("1.5.9");
        mixdog_fsio::create_dir_all(&Unlaned, &ver_dir).unwrap();
        let bin_path = release_binary_path(&bin_dir, "1.5.9");
        mixdog_fsio::write(&Unlaned, &bin_path, b"fake-agy").unwrap();
        write_install_record_atomic_with_proof(
            &Unlaned,
            &bin_dir,
            &InstallRecord { version: "1.5.9".to_owned(), checked_at: mixdog_rt::time::now_ms_u64(), previous_version: None },
        )
        .unwrap();

        let http = reqwest::Client::new();
        let (resolved, version) = resolve_agy_binary_with_version_on_lane(tmp.path(), &http, io).await.expect("resolve on lane");
        assert_eq!(resolved, bin_path);
        assert_eq!(version.as_deref(), Some("1.5.9"));

        let resolved_only = resolve_agy_binary_on_lane(tmp.path(), &http, io).await.expect("resolve path on lane");
        assert_eq!(resolved_only, bin_path);
    }
}
