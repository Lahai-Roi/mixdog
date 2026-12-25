//! The production `QuotaUsage` of the session resume host: Node's `providerQuotaUsable`
//! (`providers/quota-reading.mjs`), the answer a quota resume asks before it fires.
//!
//! In proxy-client mode (`MIXDOG_MODEL_PROXY=client`, read at every call) the PC owns the
//! accounts and answers `quotaUsable` itself. Otherwise one forced usage reading per roster account
//! (of the pinned one alone, or of the single credential) is taken by the usage service
//! (`OAuthUsage::measure_now`, which also records what it measured into the roster) and
//! `quota_measurement_serves_model` decides over the roster as the readings left it, of a pinned
//! route over its account alone. Without an answer (a disconnected PC, no network) the scheduler
//! defers without spending an attempt.

use std::sync::Arc;

use async_trait::async_trait;
use futures::future::join_all;
use mixdog_ai::accounts::{ACCOUNT_PROVIDERS, AccountStore, Policy, Pool};
use mixdog_ai::registry::keys::Environment;
use mixdog_ai::service::admin_models::model_proxy_client_mode;
use mixdog_ai::service::oauth_usage::{OAuthUsage, RouteInfo, Unread};
use mixdog_ai::service::quota_usable::{AccountReading, Measurement, quota_measurement_serves_model};
use mixdog_core_session::session::quota_resume_host::QuotaUsage;
use mixdog_core_session::session::quota_resume_scheduler::SessionRoute;
use serde_json::Value;

/// Why the PC did not answer `quotaUsable`.
#[derive(Debug)]
pub enum ChannelError {
    /// `MODEL_PROXY_UNAVAILABLE`: no client, a client that left, did not pick the call up or
    /// stopped responding. The message is `model proxy unavailable: <detail>`.
    Unavailable(String),
    /// Any other failure of the call (the PC's own error, a cancelled call).
    Failed(Unread),
}

/// `getModelProxyChannel().request({ provider, method: 'quotaUsable', model })`, `account` the one the route is pinned to.
#[async_trait]
pub trait QuotaChannel: Send + Sync {
    async fn quota_usable(&self, provider: &str, model: &str, account: Option<&str>) -> Result<Value, ChannelError>;
}

/// One account's usage read now: `Ok(None)` when it reports nothing, `Err` when no reading could be taken, which says
/// nothing of its quota.
pub type Reading = Result<Option<Value>, Unread>;

/// What `measureProviderQuota` reads: the roster, and a forced usage reading.
#[async_trait]
pub trait QuotaReadings: Send + Sync {
    /// `readProviderAccountPool(provider)`.
    async fn pool(&self, provider: &str) -> Result<Pool, Unread>;
    /// `fetchOAuthUsageSnapshot(route, provider, noop, { force: true })`.
    async fn forced(&self, route: &RouteInfo) -> Reading;
}

/// The readings of the process: the account store and the usage service.
pub struct UsageReadings {
    pub store: AccountStore,
    pub usage: Arc<OAuthUsage>,
}

#[async_trait]
impl QuotaReadings for UsageReadings {
    async fn pool(&self, provider: &str) -> Result<Pool, Unread> {
        self.store.pool(provider).await.map_err(|error| Unread::Unreached(error.to_string()))
    }

    async fn forced(&self, route: &RouteInfo) -> Reading {
        self.usage.measure_now(route).await
    }
}

/// `measureProviderQuota(provider)`'s answer, owned so a caller may keep it: the model proxy's PC
/// shares one per provider for a window and judges each model against it.
pub enum Measured {
    /// A provider that reports no exhausted quota.
    None,
    /// No roster: the single credential's fresh meter.
    Single { use_credits: bool, reading: Reading },
    /// One forced reading per roster account asked for.
    Roster { use_credits: bool, accounts: Vec<(String, Reading)> },
}

fn route(provider: &str, account_id: &str) -> RouteInfo {
    RouteInfo { provider: provider.to_owned(), model: String::new(), account_id: account_id.to_owned() }
}

/// `measureProviderQuota`: the model-independent, account-wide measurement, of `account` alone when it is asked for one.
/// Only an account-pooled provider reports exhausted quota at all.
pub async fn measure(readings: &dyn QuotaReadings, provider: &str, account: Option<&str>) -> Result<Measured, Unread> {
    if !ACCOUNT_PROVIDERS.contains(&provider) {
        return Ok(Measured::None);
    }
    let pool = readings.pool(provider).await?;
    let use_credits = pool.uses_credits();
    // A pin names an account of the roster: without one it names nothing, as for a send, and nothing is measured for it.
    if pool.accounts.is_empty() && account.is_none() {
        // No roster: the single credential's fresh meter decides.
        let reading = readings.forced(&route(provider, "default")).await;
        return Ok(Measured::Single { use_credits, reading });
    }
    // The routes outlive the futures that borrow them.
    let asked = pool.accounts.iter().filter(|row| account.is_none_or(|account| account == row.id));
    let routes: Vec<RouteInfo> = asked.map(|row| route(provider, &row.id)).collect();
    let results = join_all(routes.iter().map(|route| readings.forced(route))).await;
    Ok(Measured::Roster { use_credits, accounts: routes.into_iter().map(|route| route.account_id).zip(results).collect() })
}

/// Why `readings`, none of which is known to serve, do not tell that the quota is used up: one that may still be taken could
/// serve, and with no reading of any account the quota is not what stands in the way.
fn undecided(readings: &[&Reading]) -> Option<Unread> {
    let failed: Vec<&Unread> = readings.iter().filter_map(|reading| reading.as_ref().err()).collect();
    let first = *failed.iter().min()?;
    (matches!(first, Unread::Unreached(_)) || failed.len() == readings.len()).then(|| first.clone())
}

/// `quotaMeasurementServesModel(measurement, model)`: the pool's choice is over the roster as the
/// readings left it, so a roster is read again here, `account` alone for a route pinned to it. An error when no
/// account is known to serve and the readings do not tell why ([`undecided`]).
pub async fn serves(readings: &dyn QuotaReadings, provider: &str, measured: &Measured, model: &str, account: Option<&str>, now: i64) -> Result<bool, Unread> {
    fn taken(reading: &Reading) -> Option<&Value> {
        reading.as_ref().ok().and_then(Option::as_ref)
    }
    let (usable, unread) = match measured {
        Measured::None => return Ok(true),
        Measured::Single { use_credits, reading } => {
            let measurement = Measurement::Single { use_credits: *use_credits, reading: taken(reading) };
            (quota_measurement_serves_model(&measurement, model, now), undecided(&[reading]))
        }
        Measured::Roster { use_credits, accounts } => {
            let after = readings.pool(provider).await?;
            let after = match account {
                Some(pin) => after.pinned(pin),
                None => after,
            };
            // The accounts the choice is among: under the manual policy, a pin's own, the selected one alone.
            let among: Vec<&(String, Reading)> =
                accounts.iter().filter(|(id, _)| after.policy() != Policy::Manual || after.selected_id.as_deref() == Some(id.as_str())).collect();
            let rows = among.iter().map(|(id, reading)| AccountReading { id, reading: taken(reading) }).collect();
            let measurement = Measurement::Roster { use_credits: *use_credits, accounts: rows, pool: &after };
            let read: Vec<&Reading> = among.iter().map(|(_, reading)| reading).collect();
            (quota_measurement_serves_model(&measurement, model, now), undecided(&read))
        }
    };
    match unread {
        Some(unread) if !usable => Err(unread),
        _ => Ok(usable),
    }
}

pub struct ProviderQuotaUsable {
    env: Arc<dyn Environment>,
    channel: Arc<dyn QuotaChannel>,
    readings: Arc<dyn QuotaReadings>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl ProviderQuotaUsable {
    pub fn new(env: Arc<dyn Environment>, channel: Arc<dyn QuotaChannel>, readings: Arc<dyn QuotaReadings>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { env, channel, readings, now }
    }
}

#[async_trait]
impl QuotaUsage for ProviderQuotaUsable {
    async fn usable(&self, route: &SessionRoute) -> Result<bool, Unread> {
        let (provider, model) = (route.provider.as_str(), route.model.as_str());
        let account = Some(route.account.as_str()).filter(|account| !account.is_empty());
        // The PC owns the accounts in proxy mode; no server provider is resolved.
        if model_proxy_client_mode(&|name| self.env.var(name)) {
            return match self.channel.quota_usable(provider, model, account).await {
                Ok(answer) => Ok(answer == Value::Bool(true)),
                Err(ChannelError::Unavailable(message)) => Err(Unread::Unreached(message)),
                Err(ChannelError::Failed(unread)) => Err(unread),
            };
        }
        let measured = measure(&*self.readings, provider, account).await?;
        serves(&*self.readings, provider, &measured, model, account, (self.now)()).await
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::Duration;

    use mixdog_ai::oauth::{CredentialIo, Probe};
    use mixdog_ai::service::oauth_usage as usage;
    use serde_json::json;

    use super::*;

    const PROVIDER: &str = "openai-oauth";
    const WORK: &str = "11111111-1111-4111-8111-111111111111";
    const HOME: &str = "22222222-2222-4222-8222-222222222222";

    /// The usage endpoint: the percentage each account id has used, or past 100 the status it is answered with. An account it
    /// has none for cannot be reached.
    #[derive(Default)]
    struct Meters(Mutex<HashMap<&'static str, u32>>, Mutex<Vec<String>>);

    #[async_trait]
    impl usage::UsageHttp for Meters {
        async fn get(&self, url: &str, headers: &[(String, String)], _: Duration) -> Result<usage::UsageResponse, usage::UsageError> {
            let used = self.0.lock().unwrap().iter().find(|(id, _)| headers.iter().any(|(_, value)| value.contains(*id))).map(|(_, used)| *used);
            if url.ends_with("/wham/usage") {
                self.1.lock().unwrap().extend(headers.iter().find(|(name, _)| name == "Authorization").map(|(_, value)| value.clone()));
            }
            let used = used.ok_or_else(|| usage::UsageError::new("fetch failed"))?;
            Ok(if used > 100 {
                usage::UsageResponse { status: used as u16, body: String::new() }
            } else if url.ends_with("/wham/usage") {
                let body = json!({ "rate_limit": { "primary_window": { "used_percent": used, "reset_at": 4_070_908_800_u64 } } }).to_string();
                usage::UsageResponse { status: 200, body }
            } else {
                usage::UsageResponse { status: 404, body: String::new() }
            })
        }
        async fn post_json(&self, _: &str, _: &[(String, String)], _: &Value, _: Duration) -> Result<usage::UsageResponse, usage::UsageError> {
            Err(usage::UsageError::new("fetch failed"))
        }
    }

    struct Stored(AccountStore);

    #[async_trait]
    impl usage::UsageSource for Stored {
        async fn ensure_auth(&self, provider: &str, account: &str, _: Option<&usage::UsageAuth>) -> Result<Option<usage::UsageAuth>, usage::UsageError> {
            let Probe::Present(doc) = self.0.credential_file(provider, account).unwrap().load_document().await else { return Ok(None) };
            Ok(Some(usage::UsageAuth::plain(Value::Object(doc))))
        }
        async fn provider_snapshot(&self, _: &str, _: &str, _: &mut Option<usage::UsageAuth>) -> Result<Option<Value>, usage::UsageError> {
            Ok(None)
        }
    }

    struct Quiet;

    #[async_trait]
    impl usage::GrokClient for Quiet {
        async fn warm(&self) {}
        fn headers(&self) -> Vec<(String, String)> {
            Vec::new()
        }
    }
    #[async_trait]
    impl usage::QuotaHistory for Quiet {
        async fn record(&self, _: Vec<usage::QuotaSample>) -> Result<(), String> {
            Ok(())
        }
    }
    impl Environment for Quiet {
        fn var(&self, _: &str) -> Option<String> {
            None
        }
    }
    #[async_trait]
    impl QuotaChannel for Quiet {
        async fn quota_usable(&self, _: &str, _: &str, _: Option<&str>) -> Result<Value, ChannelError> {
            unreachable!("no proxy")
        }
    }

    struct Rig {
        meters: Arc<Meters>,
        usable: ProviderQuotaUsable,
        _dir: tempfile::TempDir,
    }

    /// `accounts` signed in and rostered; with none, the provider's own sign-in alone.
    async fn rig(accounts: &[&'static str]) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let tokens = mixdog_rt::testing::tokens();
        let io = CredentialIo { read: tokens.interactive_io, write: tokens.durability_io };
        let store = AccountStore::new(dir.path().to_path_buf(), io);
        let signed_in = if accounts.is_empty() { &["default"][..] } else { accounts };
        for id in signed_in {
            let login = json!({ "access_token": format!("token-{id}"), "refresh_token": "r", "account_id": id });
            store.credential_file(PROVIDER, id).unwrap().save(&login).await.unwrap();
        }
        for id in accounts {
            store.register(PROVIDER, id, "", false).await.unwrap();
        }
        let meters = Arc::new(Meters::default());
        let usage = OAuthUsage::new(usage::UsageDeps {
            http: meters.clone(),
            source: Arc::new(Stored(store.clone())),
            grok: Arc::new(Quiet),
            history: Arc::new(Quiet),
            store: store.clone(),
            io,
            log: Arc::new(|_| {}),
            data_dir: dir.path().join("data"),
        });
        let now = || mixdog_rt::time::now_ms_u64() as i64;
        let usable = ProviderQuotaUsable::new(Arc::new(Quiet), Arc::new(Quiet), Arc::new(UsageReadings { store, usage }), Arc::new(now));
        Rig { meters, usable, _dir: dir }
    }

    fn on(account: &str) -> SessionRoute {
        SessionRoute { provider: PROVIDER.into(), model: "gpt-x".into(), account: account.into() }
    }

    /// With no network at the reset the usage cannot be read: that is no answer, never "used up". A reading that was taken
    /// answers either way.
    #[tokio::test]
    async fn a_reading_that_could_not_be_taken_is_no_answer() {
        for accounts in [&[][..], &[WORK, HOME][..]] {
            let rig = rig(accounts).await;
            assert!(rig.usable.usable(&on("")).await.is_err(), "offline, {accounts:?}");
            let read = |used| accounts.iter().chain(accounts.is_empty().then_some(&"default")).map(|id| (*id, used)).collect();
            *rig.meters.0.lock().unwrap() = read(100);
            assert_eq!(rig.usable.usable(&on("")).await, Ok(false), "used up, {accounts:?}");
            *rig.meters.0.lock().unwrap() = read(40);
            assert_eq!(rig.usable.usable(&on("")).await, Ok(true), "back, {accounts:?}");
        }
    }

    /// A conversation pinned to an account waits for that one: another account with room does not wake it, and another one
    /// that is used up, or cannot be read, does not hold it.
    #[tokio::test]
    async fn a_pinned_route_is_judged_on_its_own_account() {
        let rig = rig(&[WORK, HOME]).await;
        *rig.meters.0.lock().unwrap() = [(WORK, 100), (HOME, 40)].into();
        assert_eq!(rig.usable.usable(&on("")).await, Ok(true), "any account serves a route without a pin");
        assert_eq!(rig.usable.usable(&on(WORK)).await, Ok(false));
        assert_eq!(rig.usable.usable(&on(HOME)).await, Ok(true));
        *rig.meters.0.lock().unwrap() = [(HOME, 40)].into();
        assert!(rig.usable.usable(&on(WORK)).await.is_err(), "its own account was not read");
        rig.meters.1.lock().unwrap().clear();
        assert_eq!(rig.usable.usable(&on(HOME)).await, Ok(true));
        assert_eq!(*rig.meters.1.lock().unwrap(), [format!("Bearer token-{HOME}")], "another account's usage was read for it");
    }

    /// The account a conversation is pinned to was removed, the last one of the roster or one of several: the sign-in that is
    /// left has room, and is neither asked nor taken for it.
    #[tokio::test]
    async fn a_pin_to_an_account_that_was_removed_is_not_usable() {
        for left in [&[][..], &[HOME][..]] {
            let rig = rig(left).await;
            let id = left.first().copied().unwrap_or("default");
            *rig.meters.0.lock().unwrap() = [(id, 40)].into();
            assert_eq!(rig.usable.usable(&on(WORK)).await, Ok(false), "{left:?}");
            assert!(rig.meters.1.lock().unwrap().is_empty(), "{left:?}: another sign-in was measured for it");
            assert_eq!(rig.usable.usable(&on("")).await, Ok(true), "{left:?}: without the pin it serves");
        }
    }

    /// Why there is no answer decides what becomes of the resume: an account that could not be reached may serve yet, and a
    /// dead sign-in or a refused question is told only where no account has a reading, the sign-in first.
    #[tokio::test]
    async fn a_dead_sign_in_and_a_refused_question_are_told_when_no_account_has_a_reading() {
        let rig = rig(&[WORK, HOME]).await;
        let why = |answer: Result<bool, Unread>| match answer {
            Ok(true) => "usable",
            Ok(false) => "used up",
            Err(Unread::Unreached(_)) => "unreached",
            Err(Unread::SignedOut(_)) => "signed out",
            Err(Unread::Refused(_)) => "refused",
        };
        for (work, home, any, pinned) in [
            (Some(401), Some(100), "used up", "signed out"),
            (Some(401), Some(40), "usable", "signed out"),
            (Some(401), Some(401), "signed out", "signed out"),
            (Some(404), Some(401), "signed out", "refused"),
            (Some(429), Some(400), "refused", "refused"),
            (Some(401), None, "unreached", "signed out"),
            (None, Some(100), "unreached", "unreached"),
        ] {
            *rig.meters.0.lock().unwrap() = [(WORK, work), (HOME, home)].into_iter().filter_map(|(id, used)| Some((id, used?))).collect();
            assert_eq!(why(rig.usable.usable(&on("")).await), any, "{work:?}, {home:?}");
            assert_eq!(why(rig.usable.usable(&on(WORK)).await), pinned, "{work:?}");
        }
    }
}
