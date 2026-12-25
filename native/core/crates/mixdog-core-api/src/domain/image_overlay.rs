//! Local recovery for image refusals as a persisted projection overlay. The transcript is never edited: the overlay names
//! image parts by stable id, and every request built from the history is projected through it, so the repair survives restart,
//! forks, summaries, reissue and later turns. No model, no summary, no read of the bad blob is needed to apply or undo it.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::provider::{Content, ContentPart, ImageSource, Message, Role};

/// The id a conversation's `index`-th message is addressed by in image choices: its recorded id, or its place for a message
/// recorded without one. Sending and the restore check both name images by it, so a choice made from either applies to both.
pub fn stable_message_id(recorded: Option<&str>, index: usize) -> String {
    recorded.map_or_else(|| format!("#{index}"), str::to_owned)
}

/// Stable address of one image part: the message id and the part's index path inside it.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct PartKey {
    pub message_id: String,
    pub part: u32,
}

impl PartKey {
    fn id(&self) -> String {
        format!("{}\u{1f}{}", self.message_id, self.part)
    }

    fn parse(id: &str) -> Option<Self> {
        let (message_id, part) = id.rsplit_once('\u{1f}')?;
        Some(Self { message_id: message_id.to_owned(), part: part.parse().ok()? })
    }
}

/// What replaces an image part.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Edit {
    /// The user chose "Continue without selected images": the part is left out of every projection.
    Omit,
    /// The user chose "Replace image": an imported local file stands in the same position.
    Replace(ImageSource),
    /// "Replace image" with a file the attachment store already holds (imported through the one importer): no bytes live in
    /// the overlay, only the reference.
    ReplaceStored { reference: String, mime_type: String, name: String },
}

/// A tool result whose call was cut away has no legal place on the wire.
fn reject_orphaned_tool_results(ids: &[String], messages: &[Message]) -> Result<(), Unrepresentable> {
    for (id, message) in ids.iter().zip(messages) {
        if message.role == Role::Tool
            && let Some(call) = &message.tool_call_id
            && !messages.iter().any(|m| m.tool_calls.iter().any(|c| &c.id == call))
        {
            return Err(Unrepresentable { message_id: id.clone() });
        }
    }
    Ok(())
}

/// Whether `part` is an image occurrence the overlay can edit (the one definition image preparation uses).
fn is_image_part(part: &ContentPart) -> bool {
    super::prepared_request::image_part(part).is_some()
}

/// The overlay of one session branch.
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct ImageOverlay {
    edits: BTreeMap<PartKey, Edit>,
    /// "Continue in a new branch without prior context": messages before this one leave every projection (system and
    /// developer messages stay). The transcript keeps them.
    cut_before: Option<String>,
    /// The same cut by the last message it leaves out, once the message it began at was taken back to be sent again.
    cut_after: Option<String>,
    /// A cut of the conversation's end these choices were saved ahead of.
    taking_back: Option<TakingBack>,
    /// By copy, the choices made for rows about to be brought here ([`Self::arriving`]).
    arriving: BTreeMap<String, Option<ImageOverlay>>,
}

/// A cut of the conversation's end, saved with the choices before it is made: they can follow it afterwards even when the save
/// that would have followed it was never made. Rows are the ids the conversation's records have, which no place in it changes.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct TakingBack {
    /// A message the cut takes: it was made once the conversation holds it no more.
    pub item: String,
    /// The last message before the cut.
    pub previous: Option<String>,
    /// The row of each message the choices name.
    pub rows: BTreeMap<String, String>,
}

impl TakingBack {
    fn from_json(value: &Value) -> Option<Self> {
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let rows = value.get("rows")?.as_object()?.iter();
        Some(Self {
            item: text(value.get("item")?)?,
            previous: value.get("previous").and_then(text),
            rows: rows.filter_map(|(id, row)| Some((id.clone(), text(row)?))).collect(),
        })
    }
}

/// The projected history cannot be sent: a required structure would be left without content the wire can represent.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Unrepresentable {
    pub message_id: String,
}

impl ImageOverlay {
    pub fn is_empty(&self) -> bool {
        self.edits.is_empty() && self.new_context_at().is_none()
    }

    pub fn omit(&mut self, key: PartKey) {
        self.edits.insert(key, Edit::Omit);
    }

    pub fn replace(&mut self, key: PartKey, image: ImageSource) {
        self.edits.insert(key, Edit::Replace(image));
    }

    pub fn replace_stored(&mut self, key: PartKey, reference: String, mime_type: String, name: String) {
        self.edits.insert(key, Edit::ReplaceStored { reference, mime_type, name });
    }

    /// Every part the overlay edits, with its edit, in a stable order.
    pub fn edits(&self) -> impl Iterator<Item = (&PartKey, &Edit)> {
        self.edits.iter()
    }

    /// The message a new context starts at, or the last one before it, when one was chosen.
    pub fn new_context_at(&self) -> Option<&str> {
        self.cut_before.as_deref().or(self.cut_after.as_deref())
    }

    /// Undo one edit; the original part is back in every later projection.
    pub fn undo(&mut self, key: &PartKey) -> bool {
        self.edits.remove(key).is_some()
    }

    pub fn start_new_context_at(&mut self, message_id: String) {
        self.cut_before = Some(message_id);
        self.cut_after = None;
    }

    /// `gone`, the last messages of the conversation, leave it: the choices made for them go with them, as what is sent next takes
    /// their place, and a new context that starts among them starts right after `previous`, the last message left, instead
    /// (nowhere when none is left).
    pub fn take_back(&mut self, gone: &[String], previous: Option<String>) {
        self.edits.retain(|key, _| !gone.contains(&key.message_id));
        if self.new_context_at().is_some_and(|at| gone.iter().any(|id| id == at)) {
            self.cut_before = None;
            self.cut_after = previous;
        }
    }

    /// Whether a choice names the message.
    pub fn names(&self, message_id: &str) -> bool {
        self.new_context_at() == Some(message_id) || self.edits.keys().any(|key| key.message_id == message_id)
    }

    /// Every message a choice names.
    pub fn named(&self) -> impl Iterator<Item = &str> {
        let cuts = self.cut_before.iter().chain(&self.cut_after);
        self.edits.keys().map(|key| &key.message_id).chain(cuts).map(String::as_str)
    }

    /// The rows of `carry`, a copy of another conversation, are about to be brought to this one, which may refuse them: `choices`
    /// are those made for them, `None` when they cannot be read.
    pub fn arriving(&mut self, carry: String, choices: Option<Self>) {
        self.arriving.insert(carry, choices);
    }

    /// The rows of `carry` were refused.
    pub fn not_arriving(&mut self, carry: &str) {
        self.arriving.remove(carry);
    }

    pub fn none_arriving(&self) -> bool {
        self.arriving.is_empty()
    }

    /// The rows of `carry` came: the choices made for them, which stand in place of these. The outer `None` when that is settled
    /// already, the inner one when they cannot be read.
    pub fn arrived(&self, carry: &str) -> Option<Option<Self>> {
        let choices = self.arriving.get(carry)?.clone();
        Some(choices.map(|mut choices| {
            choices.arriving = self.arriving.clone();
            choices.arriving.remove(carry);
            choices
        }))
    }

    /// A cut of the conversation's end is about to be made: what [`Self::taken_back`] needs once it was.
    pub fn taking_back(&mut self, cut: TakingBack) {
        self.taking_back = Some(cut);
    }

    /// The cut these choices were saved ahead of.
    pub fn cut_announced(&self) -> Option<&TakingBack> {
        self.taking_back.as_ref()
    }

    /// The announced cut was made, and `now` is the conversation it left: each message's row, with the id choices name it by.
    /// The choices of a message that stays follow it to its place there, those of one that left go with it, and a new context
    /// that started at one that left starts right after the last message before the cut instead (as [`Self::take_back`]).
    pub fn taken_back(&mut self, now: &[(String, String)]) {
        let Some(TakingBack { previous, rows, .. }) = self.taking_back.take() else { return };
        let id_of = |row: &str| now.iter().find(|(at, _)| at == row).map(|(_, id)| id.clone());
        let is_place = |id: &str| id.starts_with('#');
        let started = self.new_context_at().is_some_and(|at| rows.contains_key(at));
        let mut left = self.copied(|id| match rows.get(id) {
            Some(_) if !is_place(id) && now.iter().any(|(_, held)| held == id) => Some(id.to_owned()),
            Some(row) => id_of(row),
            // A message a compaction archived, which an earlier cut brings back; a place without a message names nothing.
            None => (!is_place(id)).then(|| id.to_owned()),
        });
        if started && left.new_context_at().is_none() {
            left.cut_after = previous.as_deref().and_then(id_of);
        }
        left.arriving = std::mem::take(&mut self.arriving);
        *self = left;
    }

    /// The choices of a copy of the conversation: `id_of` names each message as the copy does, `None` for one it does not hold.
    pub fn copied(&self, id_of: impl Fn(&str) -> Option<String>) -> Self {
        let key = |key: &PartKey| Some(PartKey { message_id: id_of(&key.message_id)?, part: key.part });
        Self {
            edits: self.edits.iter().filter_map(|(at, edit)| Some((key(at)?, edit.clone()))).collect(),
            cut_before: self.cut_before.as_deref().and_then(&id_of),
            cut_after: self.cut_after.as_deref().and_then(&id_of),
            taking_back: None,
            arriving: BTreeMap::new(),
        }
    }

    /// How many of the conversation's messages come before the new context, system ones included.
    fn cut(&self, ids: &[String]) -> Option<usize> {
        let place = |id: &String| ids.iter().position(|m| m == id);
        self.cut_before.as_ref().and_then(place).or_else(|| self.cut_after.as_ref().and_then(place).map(|last| last + 1))
    }

    /// Whether the conversation's `index`-th message is left out by a new context: it sits before the message the new context
    /// starts at. `ids` are the conversation's ids in order, as [`stable_message_id`] gives them.
    pub fn cuts(&self, ids: &[String], index: usize) -> bool {
        self.cut(ids).is_some_and(|cut| index < cut)
    }

    pub fn undo_new_context(&mut self) -> bool {
        self.cut_before.take().or(self.cut_after.take()).is_some()
    }

    pub fn edit(&self, key: &PartKey) -> Option<&Edit> {
        self.edits.get(key)
    }

    /// Project `messages` (with their stable ids, in parallel) through the overlay. Tool results keep their call id; an
    /// image-only user or assistant message without tool calls is omitted whole; sibling parts and metadata stay. A message
    /// whose parts lost one records where each remaining part is stored ([`Message::stored_parts`]), so every later choice
    /// names the part the transcript keeps. A message with any image choice is encoded from its content alone: its recorded
    /// form ([`Message::clear_recorded_form`]) holds the images as they were recorded, and leaving out the recorded form is itself
    /// the choice for an image found only there (the part [`mixdog_image_egress::origin::RECORDED_FORM`]).
    pub fn apply(&self, ids: &mut Vec<String>, messages: &mut Vec<Message>) -> Result<(), Unrepresentable> {
        assert_eq!(ids.len(), messages.len(), "one stable id per message");
        let mut out_ids = Vec::with_capacity(ids.len());
        let mut out = Vec::with_capacity(messages.len());
        let cut = self.cut(ids);
        // Cloned so a failed projection leaves the caller's history as it was.
        for (index, (id, mut message)) in ids.iter().cloned().zip(messages.iter().cloned()).enumerate() {
            if let Some(cut) = cut
                && index < cut
                && !matches!(message.role, Role::System | Role::Developer)
            {
                continue;
            }
            if self.edits.keys().any(|key| key.message_id == id) {
                message.clear_recorded_form();
            }
            if !self.project_parts(&id, &mut message)? {
                continue;
            }
            out_ids.push(id);
            out.push(message);
        }
        if cut.is_some() {
            reject_orphaned_tool_results(&out_ids, &out)?;
        }
        *ids = out_ids;
        *messages = out;
        Ok(())
    }

    /// Applies the image choices to one message's parts; `false` when the message is left out whole.
    fn project_parts(&self, id: &str, message: &mut Message) -> Result<bool, Unrepresentable> {
        let Content::Parts(parts) = &mut message.content else { return Ok(true) };
        let before = parts.len();
        let mut kept = Vec::with_capacity(before);
        let mut stored = Vec::with_capacity(before);
        for (ordinal, part) in parts.drain(..).enumerate() {
            let key = PartKey { message_id: id.to_owned(), part: ordinal as u32 };
            let edited = match (is_image_part(&part), self.edits.get(&key)) {
                (true, Some(Edit::Omit)) => continue,
                (true, Some(Edit::Replace(image))) => ContentPart::Image(image.clone()),
                (true, Some(Edit::ReplaceStored { reference, mime_type, name })) => ContentPart::File {
                    source: super::provider::BinarySource::AttachmentRef(reference.clone()),
                    mime_type: mime_type.clone(),
                    filename: Some(name.clone()).filter(|n| !n.is_empty()),
                    text: None,
                },
                _ => part,
            };
            kept.push(edited);
            stored.push(ordinal as u32);
        }
        let emptied = kept.is_empty() && before > 0;
        if kept.len() < before {
            message.stored_parts = stored;
        }
        *parts = kept;
        if emptied {
            message.stored_parts = Vec::new();
            match message.role {
                Role::Tool => message.content = Content::Text(String::new().into()),
                Role::Assistant if !message.tool_calls.is_empty() => message.content = Content::Text(String::new().into()),
                Role::User | Role::Assistant => return Ok(false),
                Role::System | Role::Developer => return Err(Unrepresentable { message_id: id.to_owned() }),
            }
        }
        Ok(true)
    }

    pub fn to_json(&self) -> Value {
        let edits: Vec<Value> = self
            .edits
            .iter()
            .map(|(key, edit)| match edit {
                Edit::Omit => json!({ "part": key.id(), "op": "omit" }),
                Edit::Replace(ImageSource::Base64 { data, mime_type, width, height }) => {
                    json!({ "part": key.id(), "op": "replace", "data": data, "mime": mime_type, "width": width, "height": height })
                }
                Edit::ReplaceStored { reference, mime_type, name } => {
                    json!({ "part": key.id(), "op": "replaceStored", "ref": reference, "mime": mime_type, "name": name })
                }
                // A link or provider id is never a replacement the person picked: a file is.
                Edit::Replace(_) => json!({ "part": key.id(), "op": "omit" }),
            })
            .collect();
        let mut out = json!({ "version": 1, "edits": edits, "cutBefore": self.cut_before });
        if let Some(last) = &self.cut_after {
            out["cutAfter"] = json!(last);
        }
        if let Some(TakingBack { item, previous, rows }) = &self.taking_back {
            out["takingBack"] = json!({ "item": item, "previous": previous, "rows": rows });
        }
        if !self.arriving.is_empty() {
            let arriving = self.arriving.iter().map(|(carry, choices)| (carry.clone(), choices.as_ref().map_or(Value::Null, Self::to_json)));
            out["arriving"] = Value::Object(arriving.collect());
        }
        out
    }

    /// `None` when the document is not a version-1 overlay; the caller reports it instead of guessing.
    pub fn from_json(value: &Value) -> Option<Self> {
        if value.get("version")?.as_u64()? != 1 {
            return None;
        }
        let mut overlay = Self::default();
        for edit in value.get("edits")?.as_array()? {
            let key = PartKey::parse(edit.get("part")?.as_str()?)?;
            match edit.get("op")?.as_str()? {
                "omit" => overlay.omit(key),
                "replace" => overlay.replace(
                    key,
                    ImageSource::Base64 {
                        data: edit.get("data")?.as_str()?.to_owned(),
                        mime_type: edit.get("mime")?.as_str()?.to_owned(),
                        width: edit.get("width").and_then(Value::as_u64).map(|n| n as u32),
                        height: edit.get("height").and_then(Value::as_u64).map(|n| n as u32),
                    },
                ),
                "replaceStored" => overlay.replace_stored(
                    key,
                    edit.get("ref")?.as_str()?.to_owned(),
                    edit.get("mime")?.as_str()?.to_owned(),
                    edit.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
                ),
                _ => return None,
            }
        }
        let id = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
        (overlay.cut_before, overlay.cut_after) = (id("cutBefore"), id("cutAfter"));
        overlay.taking_back = value.get("takingBack").and_then(TakingBack::from_json);
        for (carry, choices) in value.get("arriving").and_then(Value::as_object).into_iter().flatten() {
            let choices = if choices.is_null() { None } else { Some(Self::from_json(choices)?) };
            overlay.arriving(carry.clone(), choices);
        }
        Some(overlay)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::provider::ToolCall;

    fn img(tag: &str) -> ContentPart {
        ContentPart::Image(ImageSource::Base64 { data: tag.into(), mime_type: "image/png".into(), width: None, height: None })
    }

    fn history() -> (Vec<String>, Vec<Message>) {
        let user = Message::new(Role::User, Content::Parts(vec![ContentPart::Text("compare".into(), None), img("u0")]));
        let mut assistant = Message::new(Role::Assistant, Content::Text("looking".into()));
        assistant.tool_calls.push(ToolCall { id: "c1".into(), name: "Read".into(), arguments: Value::Null, native_type: None });
        let mut tool = Message::new(Role::Tool, Content::Parts(vec![img("t0"), img("t1")]));
        tool.tool_call_id = Some("c1".into());
        let only_image = Message::new(Role::User, Content::Parts(vec![img("solo")]));
        (vec!["m0".into(), "m1".into(), "m2".into(), "m3".into()], vec![user, assistant, tool, only_image])
    }

    fn key(m: &str, part: u32) -> PartKey {
        PartKey { message_id: m.into(), part }
    }

    #[test]
    fn omitting_keeps_siblings_call_pairing_and_drops_only_image_only_messages() {
        let (mut ids, mut msgs) = history();
        let mut overlay = ImageOverlay::default();
        for k in [key("m0", 1), key("m2", 0), key("m2", 1), key("m3", 0)] {
            overlay.omit(k);
        }
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert_eq!(ids, vec!["m0", "m1", "m2"], "image-only user message is omitted, nothing else");
        assert!(matches!(&msgs[0].content, Content::Parts(p) if p.len() == 1 && matches!(p[0], ContentPart::Text(..))));
        assert_eq!(msgs[2].tool_call_id.as_deref(), Some("c1"));
        assert_eq!(msgs[2].content, Content::Text(String::new().into()), "a legal empty tool result stays");
        assert_eq!(msgs[1].tool_calls.len(), 1);
    }

    #[test]
    fn a_non_first_tool_image_can_be_dropped_alone() {
        let (mut ids, mut msgs) = history();
        let mut overlay = ImageOverlay::default();
        overlay.omit(key("m2", 1));
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert!(matches!(&msgs[2].content, Content::Parts(p) if p.len() == 1 && p[0] == img("t0")));
    }

    #[test]
    fn replace_keeps_position_and_undo_restores_the_original() {
        let (mut ids, mut msgs) = history();
        let mut overlay = ImageOverlay::default();
        let new = ImageSource::Base64 { data: "new".into(), mime_type: "image/png".into(), width: None, height: None };
        overlay.replace(key("m2", 0), new.clone());
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert!(matches!(&msgs[2].content, Content::Parts(p) if p[0] == ContentPart::Image(new.clone()) && p[1] == img("t1")));
        assert!(overlay.undo(&key("m2", 0)));
        let (mut ids, mut msgs) = history();
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert!(matches!(&msgs[2].content, Content::Parts(p) if p[0] == img("t0")));
    }

    #[test]
    fn new_context_cuts_history_without_deleting_it_and_flags_an_orphaned_result() {
        let (mut ids, mut msgs) = history();
        let mut overlay = ImageOverlay::default();
        overlay.start_new_context_at("m3".into());
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert_eq!(ids, vec!["m3"]);
        // Cutting between a call and its result cannot be represented.
        let (mut ids, mut msgs) = history();
        let mut overlay = ImageOverlay::default();
        overlay.start_new_context_at("m2".into());
        assert_eq!(overlay.apply(&mut ids, &mut msgs), Err(Unrepresentable { message_id: "m2".into() }));
        assert!(overlay.undo_new_context());
        assert!(overlay.is_empty());
    }

    #[test]
    fn a_new_context_whose_first_message_is_sent_again_starts_at_the_message_sent_in_its_place() {
        let mut overlay = ImageOverlay::default();
        overlay.start_new_context_at("m3".into());
        overlay.omit(key("m0", 1));
        overlay.omit(key("m3", 0));
        let before = overlay.clone();
        overlay.take_back(&["m4".into()], Some("m3".into()));
        assert_eq!(overlay, before, "a message no choice names takes none with it");
        overlay.take_back(&["m3".into()], Some("m2".into()));
        let overlay = ImageOverlay::from_json(&overlay.to_json()).expect("saved and read again");
        assert_eq!(overlay.new_context_at(), Some("m2"));
        assert!(overlay.edit(&key("m0", 1)).is_some() && overlay.edit(&key("m3", 0)).is_none(), "the choices of the message taken back go with it");
        let (mut ids, mut msgs) = history();
        assert!(overlay.cuts(&ids, 2) && !overlay.cuts(&ids, 3));
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert_eq!(ids, ["m3"], "the message now in its place is sent whole, and nothing before it");
        // Taken back further, what was left out stays left out; the first message of the conversation has nothing before it.
        let mut overlay = overlay;
        overlay.take_back(&["m1".into(), "m2".into()], Some("m0".into()));
        assert_eq!(overlay.new_context_at(), Some("m0"));
        overlay.take_back(&["m0".into()], None);
        assert!(overlay.is_empty());
    }

    #[test]
    fn choices_saved_ahead_of_a_cut_follow_their_messages_through_it() {
        let pairs = |pairs: &[(&str, &str)]| pairs.iter().map(|(a, b)| ((*a).to_owned(), (*b).to_owned())).collect::<Vec<_>>();
        let mut overlay = ImageOverlay::default();
        for id in ["#1", "#3", "m2", "archived"] {
            overlay.omit(key(id, 0));
        }
        overlay.start_new_context_at("#3".into());
        let rows = pairs(&[("#1", "kept"), ("#3", "gone"), ("m2", "copy of m2")]).into_iter().collect();
        overlay.taking_back(TakingBack { item: "gone".into(), previous: Some("kept".into()), rows });
        let mut overlay = ImageOverlay::from_json(&overlay.to_json()).expect("saved and read again");
        assert_eq!(overlay.cut_announced().map(|cut| cut.item.as_str()), Some("gone"));
        assert_eq!(overlay.new_context_at(), Some("#3"), "nothing follows a cut that is not made");
        let now = pairs(&[("first", "#0"), ("m2", "m2"), ("third", "#2"), ("kept", "#3")]);
        overlay.taken_back(&now);
        let named: Vec<&str> = overlay.edits().map(|(key, _)| key.message_id.as_str()).collect();
        assert_eq!(named, ["#3", "archived", "m2"], "the message at the third place is another one now");
        assert_eq!(overlay.new_context_at(), Some("#3"), "after the last message before the cut");
        assert_eq!(overlay.cut_after.as_deref(), Some("#3"));
        let before = overlay.clone();
        overlay.taken_back(&now);
        assert_eq!(overlay, before, "a cut is followed once");
    }

    #[test]
    fn choices_saved_ahead_of_copied_rows_stand_once_those_rows_came() {
        let mut own = ImageOverlay::default();
        own.omit(key("mine", 0));
        let mut theirs = ImageOverlay::default();
        theirs.omit(key("theirs", 0));
        let mut overlay = own.clone();
        overlay.arriving("readable".into(), Some(theirs.clone()));
        overlay.arriving("unreadable".into(), None);
        let mut overlay = ImageOverlay::from_json(&overlay.to_json()).expect("saved and read again");
        assert_eq!(overlay.named().collect::<Vec<_>>(), ["mine"], "they are none of its own yet");
        assert_eq!(overlay.arrived("another"), None);
        assert_eq!(overlay.arrived("unreadable"), Some(None));
        overlay.not_arriving("unreadable");
        assert_eq!(overlay.arrived("readable"), Some(Some(theirs)));
        overlay.not_arriving("readable");
        assert_eq!(overlay, own, "refused, they leave nothing behind");
    }

    #[test]
    fn a_stored_image_reference_is_edited_like_an_inline_image_and_replaced_by_a_stored_file() {
        let stored = |r: &str| ContentPart::File {
            source: crate::domain::provider::BinarySource::AttachmentRef(r.into()),
            mime_type: "image/png".into(),
            filename: Some("scan.png".into()),
            text: None,
        };
        let mut tool = Message::new(Role::Tool, Content::Parts(vec![stored("a"), ContentPart::Text("x".into(), None), stored("b")]));
        tool.tool_call_id = Some("c1".into());
        let mut assistant = Message::new(Role::Assistant, Content::Text(String::new().into()));
        assistant.tool_calls.push(ToolCall { id: "c1".into(), name: "Read".into(), arguments: Value::Null, native_type: None });
        let history = || (vec!["a0".to_owned(), "t0".to_owned()], vec![assistant.clone(), tool.clone()]);
        let mut overlay = ImageOverlay::default();
        overlay.omit(key("t0", 0));
        overlay.replace_stored(key("t0", 2), "c".repeat(64), "image/jpeg".into(), "new.jpg".into());
        let (mut ids, mut msgs) = history();
        overlay.apply(&mut ids, &mut msgs).unwrap();
        let Content::Parts(parts) = &msgs[1].content else { panic!("parts") };
        assert_eq!(parts.len(), 2, "the omitted reference is gone, the text and the replacement stay in order");
        assert!(
            matches!(&parts[1], ContentPart::File { source: crate::domain::provider::BinarySource::AttachmentRef(r), mime_type, filename, .. } if *r == "c".repeat(64) && mime_type == "image/jpeg" && filename.as_deref() == Some("new.jpg"))
        );
        assert_eq!(ImageOverlay::from_json(&overlay.to_json()), Some(overlay));
    }

    #[test]
    fn a_later_choice_addresses_the_image_where_the_transcript_keeps_it_after_an_earlier_one_closed_a_gap() {
        let row =
            || (vec!["m".to_owned()], vec![Message::new(Role::User, Content::Parts(vec![img("a"), ContentPart::Text("t".into(), None), img("b"), img("c")]))]);
        let mut overlay = ImageOverlay::default();
        overlay.omit(key("m", 0));
        let (mut ids, mut msgs) = row();
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert_eq!(msgs[0].stored_parts, vec![1, 2, 3], "the projection shows parts 1, 2 and 3 of the stored message");
        // A refusal of `c` therefore names stored part 3, and replacing part 3 replaces `c`, never `b`.
        let new = ImageSource::Base64 { data: "new".into(), mime_type: "image/png".into(), width: None, height: None };
        overlay.replace(key("m", 3), new.clone());
        let (mut ids, mut msgs) = row();
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert!(matches!(&msgs[0].content, Content::Parts(p) if p[1] == img("b") && p[2] == ContentPart::Image(new.clone())));
        // With nothing left out the parts are where they are stored.
        let mut only_replace = ImageOverlay::default();
        only_replace.replace(key("m", 2), new);
        let (mut ids, mut msgs) = row();
        only_replace.apply(&mut ids, &mut msgs).unwrap();
        assert!(msgs[0].stored_parts.is_empty());
    }

    #[test]
    fn an_image_choice_leaves_the_recorded_form_of_its_message_out_and_only_of_that_message() {
        let recorded = |content: Content| {
            let mut message = Message::new(Role::Assistant, content);
            message.assistant_blocks = Some(json!([{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "x" } }]));
            message.gemini_metadata = Some(json!({ "textParts": [] }));
            message
        };
        let history = || {
            (
                vec!["a1".to_owned(), "a2".to_owned()],
                vec![recorded(Content::Parts(vec![ContentPart::Text("t".into(), None), img("p")])), recorded(Content::Text("x".into()))],
            )
        };
        let mut overlay = ImageOverlay::default();
        overlay.omit(key("a1", 1));
        let (mut ids, mut msgs) = history();
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert!(msgs[0].assistant_blocks.is_none() && msgs[0].gemini_metadata.is_none(), "the omitted image cannot come back through it");
        assert!(msgs[1].assistant_blocks.is_some(), "another message keeps its recorded form");
        // An image found only in the recorded form is left out by leaving out the recorded form.
        let mut overlay = ImageOverlay::default();
        overlay.omit(key("a2", mixdog_image_egress::origin::RECORDED_FORM));
        let (mut ids, mut msgs) = history();
        overlay.apply(&mut ids, &mut msgs).unwrap();
        assert!(msgs[1].assistant_blocks.is_none());
        assert_eq!(msgs[1].content, Content::Text("x".into()), "its content stays");
    }

    #[test]
    fn json_round_trip_survives_restart_and_rejects_other_versions() {
        let mut overlay = ImageOverlay::default();
        overlay.omit(key("m1", 2));
        overlay.replace(key("m2", 0), ImageSource::Base64 { data: "x".into(), mime_type: "image/png".into(), width: Some(3), height: None });
        overlay.start_new_context_at("m9".into());
        assert_eq!(ImageOverlay::from_json(&overlay.to_json()), Some(overlay));
        assert!(ImageOverlay::from_json(&json!({ "version": 2, "edits": [] })).is_none());
    }
}
