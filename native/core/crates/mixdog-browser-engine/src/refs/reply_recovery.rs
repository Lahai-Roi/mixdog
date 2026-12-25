//! Refs that went stale between the snapshot and the command. A read-only operation or an
//! input preflight may retry once against a fresh snapshot when the same element can be found again: never across a
//! navigation, and never for a mutation, whose replay could act twice. The reply says which refs were swapped so the swap
//! is visible, not silent.

use std::collections::HashMap;
use std::collections::HashSet;
use std::future::Future;

use async_trait::async_trait;
use mixdog_js::js_to_lowercase;
use mixdog_js::js_trim;
use serde_json::Value;

use crate::error::HostCallError;

use super::recovery::Recovery;
use super::recovery::Refind;
use super::recovery::is_stale_ref_error;
use super::ref_set::RefFingerprint;
use super::ref_set::RefSet;

/// Refs a command may address, and which of them were transparently swapped for a fresh equivalent before dispatch.
#[derive(Debug, Clone, Default)]
pub struct RefRecoveryContext {
    pub source: Option<RefSet>,
    pub replacements: HashMap<String, String>,
    pub attempted: HashSet<String>,
    pub notes: Vec<String>,
    /// Snapshot-free targets the host resolved to refs for this command.
    pub resolved_targets: Vec<String>,
    /// Per-document node identity key bound by the approval; verified immediately before dispatch.
    pub approved_element_key: Option<String>,
    /// Refs this command clicks or drags, named by the caller or resolved from its targets, with the key of their node
    /// ([`RecoveryHost::node_key`]) once it was read.
    pub clicked: HashMap<String, Option<String>>,
}

/// The key of the node a step of a sequence clicks, read when the batch was approved: a snapshot an earlier step took
/// retires the ref before the step can read it.
pub const CLICKED_NODE: &str = "_clickedNode";

/// Whether a step clicks or drags what it names.
pub fn clicks_its_ref(step: &Value) -> bool {
    matches!(js_to_lowercase(js_trim(step.get("action").and_then(Value::as_str).unwrap_or_default())).as_str(), "click" | "drag")
}

/// The refs a command, or the steps of a sequence, click or drag.
fn clicked_refs(command: &Value) -> HashMap<String, Option<String>> {
    let steps = command.get("steps").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let text = |step: &Value, key: &str| step.get(key).and_then(Value::as_str).map(str::to_owned);
    let mut refs = HashMap::new();
    for step in std::iter::once(command).chain(steps).filter(|step| clicks_its_ref(step)) {
        refs.extend(text(step, "ref").map(|ref_id| (ref_id, text(step, CLICKED_NODE))));
        refs.extend(text(step, "targetRef").map(|ref_id| (ref_id, None)));
    }
    refs
}

impl RefRecoveryContext {
    /// `refRecoveryFor`: the page's latest snapshot is the one refs are recovered from.
    pub fn new(source: Option<RefSet>) -> Self {
        Self { source, ..Self::default() }
    }

    /// The context of `command`: what it clicks or drags is not followed onto another element of the same name.
    pub fn for_command(source: Option<RefSet>, command: &Value) -> Self {
        Self { clicked: clicked_refs(command), ..Self::new(source) }
    }

    /// The command clicks or drags what these targets resolved to.
    pub fn click_resolved<'a>(&mut self, refs: impl IntoIterator<Item = &'a str>) {
        for ref_id in refs {
            self.clicked.entry(ref_id.to_owned()).or_default();
        }
    }

    /// The key of the node a ref of the command clicks; `ref_id` may be the one a recovery swapped in.
    pub fn clicked_node(&self, ref_id: &str) -> Option<&str> {
        self.clicked.iter().find(|(source, _)| self.effective_ref(source) == ref_id).and_then(|(_, key)| key.as_deref())
    }

    /// The ref the operation actually runs on: the swapped one when recovery already replaced it.
    pub fn effective_ref<'a>(&'a self, source_ref: &'a str) -> &'a str {
        self.replacements.get(source_ref).map_or(source_ref, String::as_str)
    }
}

/// A fresh observation of the page for recovery.
pub struct FreshSnapshot {
    pub refs: RefSet,
    /// The snapshot as the reply shows it (`reportSnapshot`), appended to a refusal so the agent sees the page.
    pub report: String,
}

/// What recovery reads of the page. Implemented by the command runner over the host.
#[async_trait]
pub trait RecoveryHost: Send + Sync {
    /// The page's URL now.
    async fn page_url(&self) -> Result<String, HostCallError>;
    /// The text of the reply for a JavaScript dialog that blocks the page, if one does (`dialogResult(guest, false)`).
    fn dialog_text(&self) -> Option<String>;
    /// A fresh snapshot of up to 500 elements, also stored as the page's latest ref set.
    async fn fresh_snapshot(&self) -> Result<FreshSnapshot, HostCallError>;
    /// What names the node behind a ref for as long as its document lives (`elementKey` of the approval inspection); `None` when the
    /// ref names none any more.
    async fn node_key(&self, ref_id: &str) -> Option<String>;
}

/// Why an operation under recovery failed.
#[derive(Debug, Clone, PartialEq)]
pub enum RecoveryFailure {
    /// The operation's own error (not stale, or stale a second time).
    Host(HostCallError),
    /// A refusal the agent reads: the ref is not from the snapshot, recovery stopped, or the page navigated.
    Message(String),
}

impl std::fmt::Display for RecoveryFailure {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Host(error) => error.fmt(out),
            Self::Message(message) => out.write_str(message),
        }
    }
}

/// The reply text with what recovery did stated first (`decorateRecovery`).
pub fn decorate_recovery(text: &str, context: &RefRecoveryContext) -> String {
    let mut prefix = Vec::new();
    if !context.resolved_targets.is_empty() {
        prefix.push(format!("Target resolved before input dispatch: {}", context.resolved_targets.join(", ")));
    }
    if !context.notes.is_empty() {
        prefix.push(format!("Automatic ref recovery before input dispatch (no action replay): {}", context.notes.join(", ")));
    }
    if prefix.is_empty() {
        return text.to_string();
    }
    format!("{}\n\n{text}", prefix.join("\n"))
}

/// Recover a ref for a read-only operation or input preflight. Mutations and their post-dispatch verification must
/// execute outside this callback.
pub async fn with_ref_recovery<T, F, Fut>(
    host: &dyn RecoveryHost,
    context: &mut RefRecoveryContext,
    source_ref: &str,
    mut operation: F,
) -> Result<T, RecoveryFailure>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<T, HostCallError>>,
{
    let Some((origin, source)) = context.source.as_ref().and_then(|set| Some((set, set.get(source_ref)?))) else {
        return Err(RecoveryFailure::Message(format!("ref {source_ref} is not from the latest snapshot; take a fresh snapshot first")));
    };
    let effective = context.effective_ref(source_ref).to_string();
    let error = match operation(effective).await {
        Ok(value) => return Ok(value),
        Err(error) => error,
    };
    if !is_stale_ref_error(&error.to_string()) || context.attempted.contains(source_ref) {
        return Err(RecoveryFailure::Host(error));
    }
    context.attempted.insert(source_ref.to_string());
    if host.page_url().await.map_err(RecoveryFailure::Host)? != source.url {
        return Err(RecoveryFailure::Message(format!("ref {source_ref} became stale after navigation; automatic recovery will not cross URLs")));
    }
    // Recovery runs before the gesture is dispatched.
    if let Some(dialog) = host.dialog_text() {
        return Err(RecoveryFailure::Message(dialog));
    }
    // The new snapshot retires every ref of the last one; only an element whose node is another was replaced.
    let acts = |ref_id: &str| origin.get(ref_id).filter(|fingerprint| !fingerprint.click_may_follow());
    for (ref_id, key) in &mut context.clicked {
        if key.is_none() && ref_id != source_ref && acts(ref_id).is_some() {
            *key = host.node_key(context.replacements.get(ref_id).unwrap_or(ref_id)).await;
        }
    }
    let fresh = host.fresh_snapshot().await.map_err(RecoveryFailure::Host)?;
    context.replacements.clear();
    let mut replaced = HashSet::new();
    for (ref_id, key) in &context.clicked {
        if let Some(fingerprint) = acts(ref_id)
            && let Refind::Found(found) = Recovery::refind_from(fingerprint, origin, &fresh.refs)
            && (key.is_none() || host.node_key(&found).await != *key)
        {
            replaced.insert(ref_id.as_str());
        }
    }
    let refind = |fingerprint: &RefFingerprint| match Recovery::refind_from(fingerprint, origin, &fresh.refs) {
        Refind::Found(_) if replaced.contains(fingerprint.ref_id.as_str()) => Refind::Stopped(format!(
            "the page replaced this {}, and the one named the same now may belong to another item, so it was left alone; \
             check the page below and use the new ref, or a target if the page keeps replacing it",
            fingerprint.role
        )),
        outcome => outcome,
    };
    let mut candidates: Vec<(String, String)> = Vec::new();
    let mut target_counts: HashMap<String, usize> = HashMap::new();
    for fingerprint in origin.iter() {
        if let Refind::Found(found) = refind(fingerprint) {
            *target_counts.entry(found.clone()).or_insert(0) += 1;
            candidates.push((fingerprint.ref_id.clone(), found));
        }
    }
    for (original_ref, target_ref) in candidates {
        if target_counts.get(&target_ref).copied() == Some(1) {
            context.replacements.insert(original_ref, target_ref);
        }
    }
    match refind(source) {
        Refind::Stopped(reason) => {
            Err(RecoveryFailure::Message(format!("ref {source_ref} became stale; automatic recovery stopped because {reason}.\n\n{}", fresh.report)))
        }
        Refind::Found(found) => {
            if context.replacements.get(source_ref).map(String::as_str) != Some(found.as_str()) {
                return Err(RecoveryFailure::Message(format!(
                    "ref {source_ref} became stale; automatic recovery stopped because multiple original refs mapped to the same fresh element.\n\n{}",
                    fresh.report
                )));
            }
            context.notes.push(format!("{source_ref} -> {found}"));
            operation(found).await.map_err(RecoveryFailure::Host)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::super::ref_set::tests::element;
    use super::super::ref_set::tests::payload;
    use super::*;

    struct Page {
        url: String,
        dialog: Option<String>,
        fresh: Mutex<Option<RefSet>>,
        /// The node keys the page answers for its refs.
        nodes: HashMap<&'static str, &'static str>,
        observed: Mutex<bool>,
    }

    #[async_trait]
    impl RecoveryHost for Page {
        async fn page_url(&self) -> Result<String, HostCallError> {
            Ok(self.url.clone())
        }
        fn dialog_text(&self) -> Option<String> {
            self.dialog.clone()
        }
        async fn fresh_snapshot(&self) -> Result<FreshSnapshot, HostCallError> {
            let refs = self.fresh.lock().unwrap().clone().expect("a fresh snapshot");
            *self.observed.lock().unwrap() = true;
            Ok(FreshSnapshot { refs, report: "REPORT".into() })
        }
        async fn node_key(&self, ref_id: &str) -> Option<String> {
            let retired = *self.observed.lock().unwrap() && ref_id.starts_with("p1-s1-");
            self.nodes.get(ref_id).filter(|_| !retired).map(|key| (*key).to_owned())
        }
    }

    const URL: &str = "https://a.test/";

    fn set(snapshot_id: &str, ids: &[&str]) -> RefSet {
        let elements = ids.iter().map(|id| element(id, "button", "Continue")).collect();
        RefSet::from_payload(snapshot_id, &payload(snapshot_id, elements, URL))
    }

    fn page(url: &str, fresh: RefSet) -> Page {
        Page { url: url.into(), dialog: None, fresh: Mutex::new(Some(fresh)), nodes: HashMap::new(), observed: Mutex::new(false) }
    }

    fn stale() -> HostCallError {
        HostCallError::Failed { message: "Node with given id not found".into() }
    }

    #[tokio::test]
    async fn a_stale_ref_is_swapped_once_and_the_swap_is_noted() {
        let mut context = RefRecoveryContext::new(Some(set("p1-s1", &["p1-s1-e1"])));
        let host = page(URL, set("p1-s2", &["p1-s2-e1"]));
        let ran = Mutex::new(Vec::new());
        let outcome = with_ref_recovery(&host, &mut context, "p1-s1-e1", |ref_id| {
            ran.lock().unwrap().push(ref_id.clone());
            async move { if ref_id == "p1-s1-e1" { Err(stale()) } else { Ok(ref_id) } }
        })
        .await;
        assert_eq!(outcome, Ok("p1-s2-e1".to_string()));
        assert_eq!(*ran.lock().unwrap(), ["p1-s1-e1", "p1-s2-e1"]);
        assert_eq!(context.effective_ref("p1-s1-e1"), "p1-s2-e1");
        assert_eq!(decorate_recovery("body", &context), "Automatic ref recovery before input dispatch (no action replay): p1-s1-e1 -> p1-s2-e1\n\nbody");
    }

    #[tokio::test]
    async fn a_replaced_control_that_acts_is_not_clicked_by_its_name_and_a_link_or_a_field_is() {
        let run = |command: Value, role: &'static str, href: &'static str| async move {
            let set = |snapshot_id: &str| {
                let mut control = element(&format!("{snapshot_id}-e1"), role, "Delete");
                control.href = (!href.is_empty()).then(|| href.to_owned());
                let field = element(&format!("{snapshot_id}-e2"), "textbox", "Amount");
                RefSet::from_payload(snapshot_id, &payload(snapshot_id, vec![control, field], URL))
            };
            let mut context = RefRecoveryContext::for_command(Some(set("p1-s1")), &command);
            let outcome = with_ref_recovery(&page(URL, set("p1-s2")), &mut context, "p1-s1-e1", |ref_id| async move {
                if ref_id == "p1-s1-e1" { Err(stale()) } else { Ok(ref_id) }
            })
            .await;
            (outcome, context)
        };
        let click = serde_json::json!({"action": " Click ", "ref": "p1-s1-e1"});
        let drag = serde_json::json!({"action": "drag", "ref": "p1-s1-e2", "targetRef": "p1-s1-e1"});
        let sequence = serde_json::json!({"action": "sequence", "steps": [{"action": "fill", "ref": "p1-s1-e2"}, {"action": "click", "ref": "p1-s1-e1"}]});
        for (role, href) in
            [("button", ""), ("checkbox", ""), ("menuitem", ""), ("switch", ""), ("link", ""), ("link", "https://a.test/#"), ("link", "JavaScript:void(0)")]
        {
            for command in [&click, &drag, &sequence] {
                let (outcome, context) = run(command.clone(), role, href).await;
                let Err(RecoveryFailure::Message(text)) = outcome else { panic!("{role} {href} was followed: {outcome:?}") };
                assert!(text.contains("may belong to another item") && text.ends_with("REPORT"), "{text}");
                assert_eq!(context.effective_ref("p1-s1-e1"), "p1-s1-e1", "no later step may click the new element either");
            }
            // What only looks at the control, or sets a field's state, follows it as before.
            for command in [serde_json::json!({"action": "hover", "ref": "p1-s1-e1"}), serde_json::json!({"action": "fill", "ref": "p1-s1-e1"})] {
                assert_eq!(run(command, role, href).await.0, Ok("p1-s2-e1".to_string()));
            }
        }
        for (role, href) in [("link", "https://a.test/items/3"), ("textbox", ""), ("searchbox", ""), ("combobox", "")] {
            assert_eq!(run(click.clone(), role, href).await.0, Ok("p1-s2-e1".to_string()), "{role}");
        }
    }

    #[tokio::test]
    async fn a_field_that_recovers_leaves_the_replaced_button_of_the_same_command_unswapped() {
        let set = |snapshot_id: &str| {
            let elements = vec![element(&format!("{snapshot_id}-e1"), "textbox", "Amount"), element(&format!("{snapshot_id}-e2"), "button", "Delete")];
            RefSet::from_payload(snapshot_id, &payload(snapshot_id, elements, URL))
        };
        let command = serde_json::json!({"action": "sequence", "steps": [{"action": "fill", "ref": "p1-s1-e1"}, {"action": "click", "ref": "p1-s1-e2"}]});
        let mut context = RefRecoveryContext::for_command(Some(set("p1-s1")), &command);
        let outcome = with_ref_recovery(&page(URL, set("p1-s2")), &mut context, "p1-s1-e1", |ref_id| async move {
            if ref_id == "p1-s1-e1" { Err(stale()) } else { Ok(ref_id) }
        })
        .await;
        assert_eq!(outcome, Ok("p1-s2-e1".to_string()));
        assert_eq!((context.effective_ref("p1-s1-e1"), context.effective_ref("p1-s1-e2")), ("p1-s2-e1", "p1-s1-e2"));
    }

    #[tokio::test]
    async fn a_button_that_is_still_the_same_node_is_followed_when_another_step_brought_the_new_snapshot() {
        let set = |snapshot_id: &str| {
            let mut link = element(&format!("{snapshot_id}-e1"), "link", "Filter");
            link.href = Some("https://a.test/filter".into());
            RefSet::from_payload(snapshot_id, &payload(snapshot_id, vec![link, element(&format!("{snapshot_id}-e2"), "button", "Apply")], URL))
        };
        let steps = |node: Option<&str>| {
            let mut apply = serde_json::json!({"action": "click", "ref": "p1-s1-e2"});
            if let Some(node) = node {
                apply[CLICKED_NODE] = node.into();
            }
            apply
        };
        let run = |command: Value, source_ref: &'static str, nodes: [(&'static str, &'static str); 2]| async move {
            let mut host = page(URL, set("p1-s2"));
            host.nodes = HashMap::from(nodes);
            let mut context = RefRecoveryContext::for_command(Some(set("p1-s1")), &command);
            let outcome =
                with_ref_recovery(
                    &host,
                    &mut context,
                    source_ref,
                    |ref_id| async move { if ref_id.starts_with("p1-s1-") { Err(stale()) } else { Ok(ref_id) } },
                )
                .await;
            (outcome, context.effective_ref("p1-s1-e2").to_owned())
        };
        let batch = serde_json::json!({"action": "sequence", "steps": [{"action": "click", "ref": "p1-s1-e1"}, steps(None)]});
        let same = [("p1-s1-e2", "node-7"), ("p1-s2-e2", "node-7")];
        let other = [("p1-s1-e2", "node-7"), ("p1-s2-e2", "node-8")];
        assert_eq!(run(batch.clone(), "p1-s1-e1", same).await, (Ok("p1-s2-e1".to_string()), "p1-s2-e2".to_string()));
        assert_eq!(run(batch, "p1-s1-e1", other).await, (Ok("p1-s2-e1".to_string()), "p1-s1-e2".to_string()));

        // The step itself: its ref was retired by the snapshot an earlier step took, so its node is the one the approval read.
        assert_eq!(run(steps(Some("node-7")), "p1-s1-e2", same).await.0, Ok("p1-s2-e2".to_string()));
        for (step, nodes) in [(steps(Some("node-7")), other), (steps(None), same)] {
            assert!(matches!(run(step, "p1-s1-e2", nodes).await.0, Err(RecoveryFailure::Message(text)) if text.contains("another item")));
        }
    }

    #[tokio::test]
    async fn recovery_does_not_cross_a_navigation_or_retry_twice_or_swallow_other_errors() {
        let sources = || RefRecoveryContext::new(Some(set("p1-s1", &["p1-s1-e1"])));
        let moved = page("https://a.test/next", set("p1-s2", &["p1-s2-e1"]));
        let outcome = with_ref_recovery(&moved, &mut sources(), "p1-s1-e1", |_| async { Err::<(), _>(stale()) }).await;
        assert!(matches!(outcome, Err(RecoveryFailure::Message(text)) if text.contains("will not cross URLs")));

        let host = page(URL, set("p1-s2", &["p1-s2-e1"]));
        let mut once = sources();
        let second = with_ref_recovery(&host, &mut once, "p1-s1-e1", |_| async { Err::<(), _>(stale()) }).await;
        assert_eq!(second, Err(RecoveryFailure::Host(stale())));
        let third = with_ref_recovery(&host, &mut once, "p1-s1-e1", |_| async { Err::<(), _>(stale()) }).await;
        assert_eq!(third, Err(RecoveryFailure::Host(stale())));

        let disabled = HostCallError::Failed { message: "element is disabled".into() };
        let plain = with_ref_recovery(&host, &mut sources(), "p1-s1-e1", |_| async { Err::<(), _>(disabled.clone()) }).await;
        assert_eq!(plain, Err(RecoveryFailure::Host(disabled)));

        let unknown = with_ref_recovery(&host, &mut sources(), "p1-s1-e9", |_| async { Ok(()) }).await;
        assert!(matches!(unknown, Err(RecoveryFailure::Message(text)) if text.contains("not from the latest snapshot")));
    }

    #[tokio::test]
    async fn an_ambiguous_match_stops_with_the_fresh_report_and_a_dialog_stops_first() {
        let ambiguous = page(URL, set("p1-s2", &["p1-s2-e1", "p1-s2-e2"]));
        let mut context = RefRecoveryContext::new(Some(set("p1-s1", &["p1-s1-e1"])));
        let outcome = with_ref_recovery(&ambiguous, &mut context, "p1-s1-e1", |_| async { Err::<(), _>(stale()) }).await;
        let Err(RecoveryFailure::Message(text)) = outcome else { panic!("expected a refusal") };
        assert!(text.contains("2 exact semantic matches are ambiguous") && text.ends_with("REPORT"));

        let mut blocked = page(URL, set("p1-s2", &["p1-s2-e1"]));
        blocked.dialog = Some("A dialog is open".into());
        let mut context = RefRecoveryContext::new(Some(set("p1-s1", &["p1-s1-e1"])));
        let outcome = with_ref_recovery(&blocked, &mut context, "p1-s1-e1", |_| async { Err::<(), _>(stale()) }).await;
        assert_eq!(outcome, Err(RecoveryFailure::Message("A dialog is open".into())));
    }
}

impl std::error::Error for RecoveryFailure {}
