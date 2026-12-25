//! A conversation's image choices ([`super::image_overlay_store`]) through what copies it (a fork, the copy a clear keeps) and
//! what takes its end back (an edited message sent again, an undo).

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;

use mixdog_core_api::CoreError;
use mixdog_core_api::domain::image_overlay::Edit;
use mixdog_core_api::domain::image_overlay::ImageOverlay;
use mixdog_core_api::domain::image_overlay::TakingBack;
use mixdog_core_api::domain::image_overlay::stable_message_id;
use mixdog_core_api::ids::ItemId;
use mixdog_core_api::ids::ThreadId;
use mixdog_core_base::support::failed;
use mixdog_core_base::support::on_lane_wait;
use mixdog_rt::CancellationToken;
use mixdog_store::sqlite::rewind::MessageSpan;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

use super::SessionDeps;
use super::image_overlay_store::OverlayError;
use super::image_overlay_store::copy_unread;
use super::image_overlay_store::load;
use super::image_overlay_store::save;
use super::image_overlay_store::save_unread;

/// The choices made for `thread`; `None` for a file that holds none that can be read, which the conversation's next send says.
pub(super) async fn read(deps: &SessionDeps, thread: &ThreadId) -> Result<Option<ImageOverlay>, CoreError> {
    match current(deps, thread, &CancellationToken::new()).await? {
        Ok(choices) => Ok(Some(choices)),
        // No choice is ever saved under such an id.
        Err(OverlayError::BadSession) => Ok(Some(ImageOverlay::default())),
        Err(OverlayError::Unreadable(_)) => Ok(None),
        Err(OverlayError::Io(_) | OverlayError::Unaddressed) => Err(failed("session", "The image choices of this conversation could not be read. Try again.")),
    }
}

fn recorded(row: &Value) -> Option<&str> {
    row.pointer("/meta/transcript/messageId").and_then(Value::as_str)
}

/// The id image choices name each of the conversation's `rows` by.
fn ids<'a>(rows: impl Iterator<Item = &'a Value>) -> Vec<String> {
    rows.enumerate().map(|(index, row)| stable_message_id(recorded(row), index)).collect()
}

/// The choices made for the images of one message, by their part: `row`, the conversation's `index`-th message where the model is
/// sent it.
pub(super) async fn of_message(deps: &SessionDeps, thread: &ThreadId, row: &Value, index: Option<usize>) -> Result<BTreeMap<usize, Edit>, CoreError> {
    let Some(id) = recorded(row).map(str::to_owned).or_else(|| index.map(|index| stable_message_id(None, index))) else {
        return Ok(BTreeMap::new());
    };
    let choices = read(deps, thread).await?.unwrap_or_default();
    Ok(choices.edits().filter(|(key, _)| key.message_id == id).map(|(key, edit)| (key.part as usize, edit.clone())).collect())
}

/// Records `id` as the row's own; `false` for a row that can hold none.
fn name(row: &mut Value, id: &str) -> bool {
    fn within<'a>(at: &'a mut Map<String, Value>, key: &str) -> Option<&'a mut Map<String, Value>> {
        let value = at.entry(key).or_insert_with(|| json!({}));
        if !value.is_object() {
            *value = json!({});
        }
        value.as_object_mut()
    }
    let transcript = row.as_object_mut().and_then(|row| within(row, "meta")).and_then(|meta| within(meta, "transcript"));
    transcript.map(|transcript| transcript.insert("messageId".into(), json!(id))).is_some()
}

/// `choices` for a copy that takes the first `taken` of `rows`. A message they name by its place is given an id of its own, which
/// it keeps wherever the copy puts it.
pub(super) fn of_copy(mut choices: ImageOverlay, rows: &mut [Value], taken: usize) -> ImageOverlay {
    let ids = ids(rows.iter());
    choices.take_back(&ids[taken..], taken.checked_sub(1).map(|last| ids[last].clone()));
    let mut named = HashMap::new();
    for (row, id) in rows.iter_mut().zip(&ids).take(taken) {
        // The system rows are the copy's own.
        if recorded(row).is_none() && row.get("role").and_then(Value::as_str) != Some("system") && choices.names(id) {
            let own = format!("msg_{}", uuid::Uuid::new_v4().simple());
            if name(row, &own) {
                named.insert(id.as_str(), own);
            }
        }
    }
    choices.copied(|id| Some(named.get(id).cloned().unwrap_or_else(|| id.to_owned())))
}

/// `choices` as far as they name a message of `carried`.
fn held_by(choices: Option<ImageOverlay>, carried: &[Value]) -> Option<ImageOverlay> {
    let held: HashSet<&str> = carried.iter().filter_map(recorded).collect();
    choices.map(|choices| choices.copied(|id| held.contains(id).then(|| id.to_owned())))
}

fn not_copied<E>(_: E) -> CoreError {
    failed("session", "The image choices of this conversation could not be copied. Try again.")
}

/// Saves `choices` ([`read`] of `source`, [`of_copy`]) as those of `heir`, whose rows are `carried`.
pub(super) async fn give(deps: &SessionDeps, source: &ThreadId, heir: &ThreadId, choices: Option<ImageOverlay>, carried: &[Value]) -> Result<(), CoreError> {
    let choices = held_by(choices, carried);
    let dir = deps.user_cwd.data_dir().to_path_buf();
    let (source, heir) = (source.as_str().to_owned(), heir.as_str().to_owned());
    let give = move || match choices {
        // What the heir had saved was of a conversation it no longer holds.
        Some(choices) => match load(&dir, &heir) {
            Ok(held) if held == choices => Ok(()),
            Err(OverlayError::BadSession) if choices.is_empty() => Ok(()),
            _ => save(&dir, &heir, &choices),
        },
        None => copy_unread(&dir, &source, &heir),
    };
    on_lane_wait(deps.lanes.io, &CancellationToken::new(), move |_| give()).await?.map_err(not_copied)
}

/// The header key of the last carry whose image choices came with it, stored in one write with the rows it brought.
pub(super) const CARRY: &str = "imageChoicesCarry";

/// [`give`] for an heir that may refuse the rows: the choices are saved beside its own ahead of them, and stand in their place once
/// its header holds the answered [`CARRY`] ([`current`]). `None` when there is nothing to save. No row is carried when this fails.
pub(super) async fn giving(deps: &SessionDeps, heir: &ThreadId, choices: Option<ImageOverlay>, carried: &[Value]) -> Result<Option<String>, CoreError> {
    let choices = held_by(choices, carried);
    let nothing = choices.as_ref().is_some_and(ImageOverlay::is_empty);
    let carry = uuid::Uuid::new_v4().simple().to_string();
    let key = carry.clone();
    let cancel = CancellationToken::new();
    let saved = on_file(deps, heir, &cancel, move |dir, session| {
        let mut own = match load(dir, session) {
            Ok(own) if nothing && own == ImageOverlay::default() => return Ok(false),
            Err(OverlayError::BadSession) if nothing => return Ok(false),
            Ok(own) => own,
            // The heir holds no message they could be of.
            Err(OverlayError::Unreadable(_)) => ImageOverlay::default(),
            Err(error) => return Err(error),
        };
        own.arriving(key, choices);
        save(dir, session, &own).map(|()| true)
    });
    Ok(saved.await?.map_err(not_copied)?.then_some(carry))
}

/// The heir refused the rows of `carry`: it keeps the choices it has. What is left of them otherwise never stands.
pub(super) async fn not_given(deps: &SessionDeps, heir: &ThreadId, carry: String) {
    let withdrawn = on_file(deps, heir, &CancellationToken::new(), move |dir, session| {
        let mut own = load(dir, session)?;
        own.not_arriving(&carry);
        save(dir, session, &own)
    })
    .await;
    if !matches!(withdrawn, Ok(Ok(()))) {
        tracing::warn!(%heir, ?withdrawn, "the image choices of a refused copy were left behind");
    }
}

/// A cut of the conversation's end is saved with the choices before it is made, so that they follow it ([`current`]) whatever
/// keeps the save after it from being made. `item` is the first message it takes; `None` for the whole conversation. Nothing is
/// cut when this fails.
pub(super) async fn taking_back(deps: &SessionDeps, thread: &ThreadId, item: Option<&ItemId>) -> Result<(), CoreError> {
    let Some(mut choices) = read(deps, thread).await?.filter(|choices| !choices.is_empty()) else { return Ok(()) };
    let (rows, last) = match super::run::read_context(&deps.store, &deps.lanes, thread).await {
        Ok(rows) => {
            let rows = named(rows);
            let last = rows.last().map(|(row, _)| row.clone());
            (rows, last)
        }
        // Clearing a conversation that cannot be read is what makes it one again. Until it is cleared, it keeps its choices.
        Err(damaged @ CoreError::StoreDamaged { .. }) if item.is_none() => match newest_prompt(deps, thread).await? {
            Some(prompt) => (Vec::new(), Some(prompt)),
            None => return Err(damaged),
        },
        Err(error) => return Err(error),
    };
    match item {
        None => {
            let gone = choices.named().map(|id| (id.to_owned(), String::new())).collect();
            let empty = last.is_none();
            choices.taking_back(TakingBack { item: last.unwrap_or_default(), previous: None, rows: gone });
            if empty {
                choices.taken_back(&[]);
            }
        }
        Some(item) => {
            let previous = match rows.iter().position(|(row, _)| row == item.as_str()) {
                Some(at) => at.checked_sub(1).map(|last| rows[last].0.clone()),
                // A compaction took the message out of the context, which the cut puts back as it was before that.
                None => match place(deps, thread, item.as_str()).await? {
                    Some(ordinal) => newest_below(deps, thread, ordinal).await?,
                    None => return Ok(()),
                },
            };
            let rows = rows.into_iter().filter(|(_, id)| choices.names(id)).map(|(row, id)| (id, row)).collect();
            choices.taking_back(TakingBack { item: item.as_str().to_owned(), previous, rows });
        }
    }
    match on_file(deps, thread, &CancellationToken::new(), move |dir, session| save(dir, session, &choices)).await? {
        Ok(()) => Ok(()),
        Err(_) => Err(failed("session", "The image choices of this conversation could not be saved. Try again.")),
    }
}

/// What [`taking_back`] or [`giving`] announced was done: the choices follow it now, or when they are next asked for.
pub(super) async fn settle(deps: &SessionDeps, thread: &ThreadId) {
    if let Err(error) = current(deps, thread, &CancellationToken::new()).await {
        tracing::warn!(%thread, ?error, "the image choices did not follow the conversation yet");
    }
}

/// The choices saved for `thread`, as they stand after a cut or a copy they were saved ahead of. What is answered holds also when
/// it cannot be saved.
pub(super) async fn current(deps: &SessionDeps, thread: &ThreadId, cancel: &CancellationToken) -> Result<Result<ImageOverlay, OverlayError>, CoreError> {
    Ok(follow(deps, thread, cancel).await?.0)
}

/// [`current`], and whether the file says the same.
pub(super) async fn follow(deps: &SessionDeps, thread: &ThreadId, cancel: &CancellationToken) -> Result<(Result<ImageOverlay, OverlayError>, bool), CoreError> {
    let saved = match on_file(deps, thread, cancel, load).await? {
        Ok(saved) => saved,
        Err(error) => return Ok((Err(error), true)),
    };
    let arrived = if saved.none_arriving() { None } else { carried(deps, thread).await?.and_then(|carry| saved.arrived(&carry)) };
    let followed = match arrived {
        Some(Some(choices)) => Ok(choices),
        Some(None) => Err(OverlayError::Unreadable("those of the conversation it was copied from".into())),
        None => {
            let Some(item) = saved.cut_announced().map(|cut| cut.item.clone()) else { return Ok((Ok(saved), true)) };
            let now = match super::run::read_context(&deps.store, &deps.lanes, thread).await {
                Ok(rows) => named(rows),
                // Whether the cut was made is told once the conversation can be read; nothing of it is sent before.
                Err(CoreError::StoreDamaged { .. }) => return Ok((Ok(saved), true)),
                Err(error) => return Err(error),
            };
            // Announced and not made, or not yet. The history shows no hidden message, the context none a compaction archived.
            if now.iter().any(|(row, _)| *row == item) || place(deps, thread, &item).await?.is_some() {
                return Ok((Ok(saved), true));
            }
            let mut choices = saved.clone();
            choices.taken_back(&now);
            Ok(choices)
        }
    };
    let choices = followed.as_ref().ok().cloned();
    let kept = on_file(deps, thread, &CancellationToken::new(), move |dir, session| {
        let now = load(dir, session)?;
        match choices {
            // What was saved meanwhile stands.
            choices if now != saved => Ok(choices == Some(now)),
            Some(choices) => save(dir, session, &choices).map(|()| true),
            None => save_unread(dir, session).map(|()| true),
        }
    })
    .await;
    let same = matches!(kept, Ok(Ok(true)));
    if !same {
        tracing::warn!(%thread, ?kept, "the image choices follow the conversation and could not be saved");
    }
    Ok((followed, same))
}

/// The [`CARRY`] the thread's stored header holds.
async fn carried(deps: &SessionDeps, thread: &ThreadId) -> Result<Option<String>, CoreError> {
    const FIELDS: &[&str] = &[CARRY];
    deps.store.unheld(thread).await;
    let (store, id) = (deps.store.clone(), thread.clone());
    let header = on_lane_wait(deps.lanes.io, &CancellationToken::new(), move |lane| store.read_header_fields(lane, &id, FIELDS)).await??;
    Ok(header.and_then(|header| header.get(CARRY)?.as_str().map(str::to_owned)))
}

async fn on_file<T: Send + 'static>(
    deps: &SessionDeps,
    thread: &ThreadId,
    cancel: &CancellationToken,
    job: impl FnOnce(&Path, &str) -> T + Send + 'static,
) -> Result<T, CoreError> {
    let (dir, session) = (deps.user_cwd.data_dir().to_path_buf(), thread.as_str().to_owned());
    on_lane_wait(deps.lanes.io, cancel, move |_| job(&dir, &session)).await
}

/// Each row of the conversation, with the id image choices name it by.
fn named(rows: Vec<(ItemId, Value)>) -> Vec<(String, String)> {
    let ids = ids(rows.iter().map(|(_, row)| row));
    rows.into_iter().map(|(row, _)| row.as_str().to_owned()).zip(ids).collect()
}

/// Where the conversation holds the message `item`, one a compaction archived included; `None` once it was taken back.
async fn place(deps: &SessionDeps, thread: &ThreadId, item: &str) -> Result<Option<u64>, CoreError> {
    deps.store.unheld(thread).await;
    let (store, id, item) = (deps.store.clone(), thread.clone(), item.to_owned());
    let row = on_lane_wait(deps.lanes.io, &CancellationToken::new(), move |lane| store.history_row(lane, &id, &item)).await??;
    Ok(row.map(|(ordinal, _)| ordinal))
}

/// The newest prompt the conversation holds, which the index names also when its record is lost.
async fn newest_prompt(deps: &SessionDeps, thread: &ThreadId) -> Result<Option<String>, CoreError> {
    deps.store.unheld(thread).await;
    let (store, id) = (deps.store.clone(), thread.clone());
    let (_, prompts) = on_lane_wait(deps.lanes.io, &CancellationToken::new(), move |lane| store.rewind_targets(lane, &id, None, 1)).await??;
    Ok(prompts.into_iter().next().map(|prompt| prompt.iid))
}

/// The newest message recorded below `ordinal`; `None` also for one whose record is lost.
async fn newest_below(deps: &SessionDeps, thread: &ThreadId, ordinal: u64) -> Result<Option<String>, CoreError> {
    deps.store.unheld(thread).await;
    let (store, id) = (deps.store.clone(), thread.clone());
    let span = MessageSpan::Below { before: ordinal, limit: 1 };
    match on_lane_wait(deps.lanes.io, &CancellationToken::new(), move |lane| store.own_messages(lane, &id, span)).await? {
        Ok(read) => Ok(read.rows.into_iter().next().map(|(_, row)| row.iid.as_str().to_owned())),
        Err(CoreError::StoreDamaged { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}
