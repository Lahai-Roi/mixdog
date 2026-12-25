//! Test support: the real `ProcessManager` (WP-PROC's `LocalProcessManager`) on the test lane
//! tokens, so the engine is exercised against the real `git` and a recorded `gh` shim.

use std::sync::Arc;

use mixdog_core_api::domain::common::EventSource;
use mixdog_core_api::domain::process::CommandSpec;
use mixdog_core_api::domain::process::ProcessError;
use mixdog_core_api::domain::process::ProcessEvent;
use mixdog_core_api::domain::process::ProcessInfo;
use mixdog_core_api::domain::process::ProcessManager;
use mixdog_core_api::domain::process::PtySize;
use mixdog_core_api::domain::process::SpawnRequest;
use mixdog_core_api::domain::process::SpawnedProcess;
use mixdog_protocol::ProcessHandle;
use mixdog_spawn::LocalProcessManager;
use mixdog_spawn::ProcessConfig;

pub struct TestProcesses;

impl TestProcesses {
    pub fn shared() -> Arc<dyn ProcessManager> {
        Arc::new(LocalProcessManager::new(mixdog_rt::testing::tokens().spawn_io, ProcessConfig::default()))
    }
}

/// `inner`, with `act` called on the arguments of each program right before it is started.
pub struct BeforeSpawn<F> {
    pub inner: Arc<dyn ProcessManager>,
    pub act: F,
}

#[async_trait::async_trait]
impl<F: Fn(&[String]) + Send + Sync + 'static> ProcessManager for BeforeSpawn<F> {
    async fn spawn(&self, request: SpawnRequest) -> Result<SpawnedProcess, ProcessError> {
        if let CommandSpec::Argv { args, .. } = &request.command {
            (self.act)(args);
        }
        self.inner.spawn(request).await
    }
    fn subscribe(&self, handle: &ProcessHandle, from_seq: Option<u64>) -> Result<Box<dyn EventSource<ProcessEvent>>, ProcessError> {
        self.inner.subscribe(handle, from_seq)
    }
    fn subscribe_holding(&self, handle: &ProcessHandle, from_seq: Option<u64>) -> Result<Box<dyn EventSource<ProcessEvent>>, ProcessError> {
        self.inner.subscribe_holding(handle, from_seq)
    }
    async fn write_stdin(&self, handle: &ProcessHandle, bytes: Vec<u8>) -> Result<(), ProcessError> {
        self.inner.write_stdin(handle, bytes).await
    }
    fn close_stdin(&self, handle: &ProcessHandle) -> Result<(), ProcessError> {
        self.inner.close_stdin(handle)
    }
    fn resize_pty(&self, handle: &ProcessHandle, size: PtySize) -> Result<(), ProcessError> {
        self.inner.resize_pty(handle, size)
    }
    fn kill(&self, handle: &ProcessHandle) -> Result<(), ProcessError> {
        self.inner.kill(handle)
    }
    fn list(&self) -> Vec<ProcessInfo> {
        self.inner.list()
    }
}
