//! A setup owner whose parts are built after the setup service: the route actions need the route service and the
//! built directory, and the setup service is composed (with every owner's action names) before either exists. The
//! service registers this cell by the names it will serve; the owner is bound once it is built.

use std::sync::Arc;
use std::sync::OnceLock;

use async_trait::async_trait;
use mixdog_core_api::CoreError;
use mixdog_core_api::CoreRequest;
use mixdog_core_api::Reply;
use mixdog_core_api::ids::ConnectionId;
use mixdog_core_api::ids::Method;
use mixdog_core_api::ids::ThreadId;
use mixdog_core_api::service::Admit;
use mixdog_core_api::service::DomainService;
use mixdog_core_config::harness::PresetPin;
use mixdog_core_domains::domains::instructions::setup_actions::InstructionCalls;
use mixdog_core_domains::domains::instructions::setup_actions::PresetPins;
use mixdog_core_ports::ports::setup_actions::SetupActions;
use mixdog_core_ports::ports::setup_actions::SetupCall;
use mixdog_core_session::session::route_setup::CoreCalls;
use mixdog_tools::orch::util::PortError;
use serde_json::Value;

use crate::compose_domains::LateDomains;
use crate::compose_mcp::CallerSessions;
use crate::late_session::LateCallerSessions;

pub struct LateSetupActions {
    actions: &'static [&'static str],
    owner: OnceLock<Arc<dyn SetupActions>>,
}

impl LateSetupActions {
    pub fn new(actions: &'static [&'static str]) -> Arc<Self> {
        Arc::new(Self { actions, owner: OnceLock::new() })
    }

    /// Binds the built owner; a second bind is refused.
    pub fn bind(&self, owner: Arc<dyn SetupActions>) -> Result<(), &'static str> {
        self.owner.set(owner).map_err(|_| "setup actions")
    }
}

#[async_trait]
impl SetupActions for LateSetupActions {
    fn actions(&self) -> &'static [&'static str] {
        self.actions
    }

    async fn run(&self, call: &SetupCall<'_>) -> Result<Value, PortError> {
        match self.owner.get() {
            Some(owner) => owner.run(call).await,
            None => {
                Err(PortError::Unavailable { capability: "setup".to_owned(), message: format!("setup {} was called before its owner was bound", call.action) })
            }
        }
    }
}

/// The configure lane of the route actions (`CoreCalls`): one core method on another thread, over the registered services.
pub struct DomainCoreCalls(pub Arc<LateDomains>);

#[async_trait]
impl CoreCalls for DomainCoreCalls {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value, CoreError> {
        self.0.call(method, params).await
    }
}

/// The harness text actions reach the instructions service, built after the setup service, the same way.
#[async_trait]
impl InstructionCalls for DomainCoreCalls {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value, CoreError> {
        self.0.call(method, params).await
    }
}

#[async_trait]
impl PresetPins for LateCallerSessions {
    async fn pinned_preset(&self, thread: &ThreadId) -> Result<Option<PresetPin>, String> {
        let header = self.header(thread).await.ok_or("the conversation's record is not readable")?;
        Ok(PresetPin::of(&header))
    }
}

/// The same lane as the service `DefinitionSetup` calls for Mixy's instructions. It is only called, never registered,
/// so it serves no methods of its own.
#[async_trait]
impl DomainService for DomainCoreCalls {
    fn methods(&self) -> &'static [&'static str] {
        &[]
    }

    async fn call(&self, req: CoreRequest) -> Result<Reply, CoreError> {
        self.0.call(req.method.as_str(), req.params).await.map(Reply::Value)
    }

    fn notify(&self, _: Method, _: Value, _: ConnectionId) -> Admit {
        Admit::Accepted
    }
}

#[cfg(test)]
mod mixy_tests;

#[cfg(test)]
mod tests {
    use mixdog_core_config::harness::HEADER_PRESET;
    use serde_json::json;

    use super::*;

    struct Owner;

    #[async_trait]
    impl SetupActions for Owner {
        fn actions(&self) -> &'static [&'static str] {
            &["set_route"]
        }

        async fn run(&self, call: &SetupCall<'_>) -> Result<Value, PortError> {
            Ok(json!({ "ran": call.action }))
        }
    }

    /// The cell serves its names from the start, refuses a call until its owner is bound, and takes one owner.
    #[tokio::test]
    async fn a_call_reaches_the_owner_once_it_is_bound() {
        let cell = LateSetupActions::new(&["set_route"]);
        assert_eq!(cell.actions(), ["set_route"]);
        let (args, thread) = (json!({}), ThreadId::from("sess_a"));
        let call = SetupCall { action: "set_route", args: &args, thread: &thread };
        assert!(matches!(cell.run(&call).await, Err(PortError::Unavailable { .. })));
        cell.bind(Arc::new(Owner)).unwrap();
        assert_eq!(cell.run(&call).await.unwrap(), json!({ "ran": "set_route" }));
        assert!(cell.bind(Arc::new(Owner)).is_err());
    }

    /// The pin is the one the stored header names; no directory yet or no such thread is an error, never "no preset".
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_pinned_preset_is_the_one_the_session_header_names() {
        let rig = mixdog_core_session::session::testing::Rig::new();
        let directory = Arc::new(mixdog_core_session::session::SessionDirectory::new(rig.deps()));
        let late = Arc::new(mixdog_core::run_host::compose_parts::LateDirectory::default());
        let pins = LateCallerSessions(late.clone());
        let (pinned, plain) = (ThreadId::from("sess_pinned"), ThreadId::from("sess_plain"));
        assert!(pins.pinned_preset(&pinned).await.is_err());
        late.bind(&directory);
        let header = serde_json::Map::from_iter([(HEADER_PRESET.to_owned(), json!("freedog"))]);
        directory.create_with_id(pinned.clone(), header, json!({})).await.expect("the pinned thread");
        directory.create_with_id(plain.clone(), serde_json::Map::new(), json!({})).await.expect("the plain thread");
        assert_eq!(pins.pinned_preset(&pinned).await.unwrap().expect("a pin").preset, "freedog");
        assert_eq!(pins.pinned_preset(&plain).await, Ok(None));
        assert!(pins.pinned_preset(&ThreadId::from("sess_unknown")).await.is_err());
    }
}
