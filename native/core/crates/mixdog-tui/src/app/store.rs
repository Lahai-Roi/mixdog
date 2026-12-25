//! The session store as the application calls it: [`AppStore`], and [`SessionStoreIo`], the one implementation over
//! `mixdog_session_view::store::SessionStore`. The application's calls are blocking (the pickers and the slash dispatch are
//! written over [`crate::app::AppCtx::store_call`]); the store itself is asynchronous, so the adapter runs each call on the
//! tokio runtime that owns the store's connection, from the thread that runs the event loop.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Arc, Mutex};

use mixdog_session_view::store::{ConnectionState, SessionStore};
use serde_json::Value;
use tokio::runtime::Handle;
use tokio::sync::watch;

/// A store call that can be made from another thread (a worker that reads a paste needs the core's image resize).
pub type StoreCaller = Arc<dyn Fn(&str, &[Value]) -> Result<Value, String> + Send + Sync>;

/// What the application needs of the session store (the members of `tui-store-calls.json` it reaches).
pub trait AppStore {
    /// `store.<action>(...args)`: the answer, or the rejection text. `args` are the positional arguments.
    fn call(&mut self, action: &str, args: &[Value]) -> Result<Value, String>;
    /// The calls of this store as a function a worker thread can hold; none when the store cannot be called from another thread.
    fn caller(&self) -> Option<StoreCaller> {
        None
    }
    /// Whether the store serves the action `name` (`typeof store[name] === 'function'`).
    fn has_method(&self, name: &str) -> bool;
    /// The last published state.
    fn state(&self) -> Arc<Value>;
    /// One terminal frame: publishes the state when anything changed since the last one; whether one was published.
    fn tick(&mut self) -> bool;
    /// `store.pushNotice(text, level)`.
    fn push_notice(&mut self, text: &str, level: &str);
    /// `store.submit(prompt, options)` / `submitAsync`: whether the prompt was taken (`false`: it had no words).
    fn submit(&mut self, prompt: &Value, options: &Value) -> Result<bool, String>;
    /// Prompts whose async submit was refused or failed, handed back to the composer.
    fn take_failed_submits(&mut self) -> Vec<(Value, Value)> {
        Vec::new()
    }
    /// `store.abort(options)`.
    fn abort(&mut self, options: &Value) -> Result<Value, String>;
    /// `store.restoreQueued(currentText)`.
    fn restore_queued(&mut self, current_text: &str) -> Result<Value, String>;
    /// `store.resolveToolApproval(id, decision)`: whether the approval was found.
    fn resolve_tool_approval(&mut self, id: &str, decision: &Value) -> Result<bool, String>;
    /// `resolveOnboardingVerdict(store)`: whether first-run setup is done; an unreadable status counts as done.
    fn onboarding_completed(&mut self) -> bool;
    /// Unsubscribes and closes, waiting at most the exit wait; whether it finished in time.
    fn dispose(&mut self, reason: &str) -> bool;
}

/// The store over a connected [`SessionStore`] and the runtime that serves its connection.
pub struct SessionStoreIo {
    store: Arc<SessionStore>,
    runtime: Handle,
    /// The prompts handed to the session service, in order: the loop does not wait for the service's acknowledgement
    /// (`submitPrompt` of `prompt-submit.mjs` returns `true` at once and reports a refusal as a notice).
    submits: tokio::sync::mpsc::UnboundedSender<(Value, Value)>,
    failed_submits: Arc<Mutex<VecDeque<(Value, Value)>>>,
    status: watch::Receiver<ConnectionState>,
}

async fn run_while_ready<T, E: ToString>(status: &mut watch::Receiver<ConnectionState>, fut: impl Future<Output = Result<T, E>>) -> Result<T, String> {
    if !matches!(*status.borrow(), ConnectionState::Ready) {
        return Err("core is unavailable".to_owned());
    }
    let mut fut = std::pin::pin!(fut);
    let mut wait_drop = std::pin::pin!(async {
        loop {
            if status.changed().await.is_err() || !matches!(*status.borrow(), ConnectionState::Ready) {
                break;
            }
        }
    });
    std::future::poll_fn(|cx| {
        if let std::task::Poll::Ready(result) = fut.as_mut().poll(cx) {
            return std::task::Poll::Ready(result.map_err(|error| error.to_string()));
        }
        if wait_drop.as_mut().poll(cx).is_ready() {
            return std::task::Poll::Ready(Err("core is unavailable".to_owned()));
        }
        std::task::Poll::Pending
    })
    .await
}

impl SessionStoreIo {
    pub fn new(store: Arc<SessionStore>, runtime: Handle) -> Self {
        let (submits, mut queue) = tokio::sync::mpsc::unbounded_channel::<(Value, Value)>();
        let failed_submits = Arc::new(Mutex::new(VecDeque::new()));
        let failed_writer = Arc::clone(&failed_submits);
        let worker = Arc::clone(&store);
        runtime.spawn(async move {
            while let Some((prompt, options)) = queue.recv().await {
                match worker.submit(&prompt, &options).await {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        failed_writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push_back((prompt, options));
                        worker.push_notice("prompt was not accepted by the session service", "error");
                    }
                    Err(error) => {
                        failed_writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push_back((prompt, options));
                        worker.push_notice(&format!("prompt submit failed: {error}"), "error");
                    }
                }
            }
        });
        let status = store.connection_status();
        Self { store, runtime, submits, failed_submits, status }
    }

    /// The session store itself (the run loop subscribes to its events).
    pub fn store(&self) -> &Arc<SessionStore> {
        &self.store
    }
}

impl AppStore for SessionStoreIo {
    fn call(&mut self, action: &str, args: &[Value]) -> Result<Value, String> {
        let mut status = self.status.clone();
        self.runtime.block_on(run_while_ready(&mut status, self.store.call(action, args)))
    }

    fn caller(&self) -> Option<StoreCaller> {
        let store = Arc::clone(&self.store);
        let runtime = self.runtime.clone();
        let status = self.status.clone();
        Some(Arc::new(move |action: &str, args: &[Value]| {
            let mut status = status.clone();
            runtime.block_on(run_while_ready(&mut status, store.call(action, args)))
        }))
    }

    fn has_method(&self, name: &str) -> bool {
        // The router's rows, the targets of its table and the prompt surface: any other name is no function of the store.
        mixdog_session_view::store::has_action(name)
    }

    fn state(&self) -> Arc<Value> {
        self.store.state()
    }

    fn tick(&mut self) -> bool {
        self.store.tick()
    }

    fn push_notice(&mut self, text: &str, level: &str) {
        self.store.push_notice(text, level);
    }

    fn submit(&mut self, prompt: &Value, options: &Value) -> Result<bool, String> {
        self.submits.send((prompt.clone(), options.clone())).map(|()| true).map_err(|_| "the prompt queue is closed".to_owned())
    }

    fn take_failed_submits(&mut self) -> Vec<(Value, Value)> {
        self.failed_submits.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).drain(..).collect()
    }

    fn abort(&mut self, options: &Value) -> Result<Value, String> {
        let mut status = self.status.clone();
        self.runtime.block_on(run_while_ready(&mut status, self.store.abort(options)))
    }

    fn restore_queued(&mut self, current_text: &str) -> Result<Value, String> {
        let mut status = self.status.clone();
        self.runtime.block_on(run_while_ready(&mut status, self.store.restore_queued(current_text, None)))
    }

    fn resolve_tool_approval(&mut self, id: &str, decision: &Value) -> Result<bool, String> {
        let mut status = self.status.clone();
        self.runtime.block_on(run_while_ready(&mut status, self.store.resolve_tool_approval(id, decision)))
    }

    fn onboarding_completed(&mut self) -> bool {
        let mut status = self.status.clone();
        self.runtime
            .block_on(run_while_ready(&mut status, async { Ok::<_, std::convert::Infallible>(self.store.onboarding_completed().await) }))
            .unwrap_or(true)
    }

    fn dispose(&mut self, reason: &str) -> bool {
        self.runtime.block_on(self.store.dispose(reason))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_while_ready_fails_fast_when_disconnected_or_when_connection_drops() {
        let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
        runtime.block_on(async {
            let (_tx, mut rx) = watch::channel(ConnectionState::Reconnecting { attempt: 1 });
            let err = run_while_ready(&mut rx, async { Ok::<_, &str>(1) }).await.expect_err("must fail fast when not ready");
            assert!(err.contains("unavailable"), "{err}");

            let (tx, mut rx) = watch::channel(ConnectionState::Ready);
            let task = tokio::spawn(async move { run_while_ready(&mut rx, std::future::pending::<Result<i32, &str>>()).await });
            tokio::task::yield_now().await;
            let _ = tx.send_replace(ConnectionState::Closed { reason: "gone".to_owned() });
            let dropped = task.await.expect("join").expect_err("must abort when connection drops");
            assert!(dropped.contains("unavailable"), "{dropped}");
        });
    }
}
