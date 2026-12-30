//! The paths and working copies of a session: `fullPath`, `defaultOutput`, `defaultRenderOutput`, `assertDocumentOutput` and
//! `materializeWorkingCopy` of `core/office-sessions.mjs`.
//!
//! The user's own document is never written in place. A session that edits works on `<name>.mixdog-edit.<ext>` beside the
//! source (or on the `output` the caller named); a session that only reads opens the source itself and takes the working
//! copy when the first edit comes. What an earlier copy holds is kept: a new one takes the next free name
//! (`<name>.mixdog-edit-2.<ext>`). A file at a named `output` stays too: an earlier copy of the document is set aside, any other is
//! replaced only when the call says `overwrite:true`, and is back if the call fails. Which files are copies, of which source and in
//! which order they were edited is read from the records Mixdog keeps, never from a name or a file time: a file that does not hold what
//! Mixdog last wrote there is the person's own. The copy a session made under a name nobody asked for goes once the same document stands
//! at an output the caller named: at that save when both hold the same bytes and no application has the copy open, else when the session
//! closes. An edit made since, another session on the copy, or a change by anyone else keeps it.
//!
//! `readComSavedCopy` (the live Office document saved to a copy and read as a package) lives in the snapshot module, where the
//! snapshot of a protected sheet needs it; it is re-exported here so open, create and the snapshot use one.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use mixdog_fsio::{ReadProof, WriteProof};
use mixdog_js::{js_to_lowercase, nodepath};
use mixdog_office_base::values::sha256;
use mixdog_office_base::working_copy::{Earlier, Replace, WORKING_COPY_MARK, build_name, fingerprint, land, move_to_new, working_copy_stem};
use mixdog_office_base::write_note::WriteNote;
use mixdog_office_design::library::Environment;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::registry::{Registry, document_session_key, lock};
use super::{Delivered, SessionHandle};

pub use crate::snapshot::read_com_saved_copy;

/// The file name of a path and the folder it is in (`basename` and `dirname`).
fn split(path: &str) -> (String, String) {
    let location = Path::new(path);
    let name = location.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let folder = location.parent().map(|parent| parent.to_string_lossy().into_owned()).filter(|folder| !folder.is_empty()).unwrap_or_else(|| ".".to_owned());
    (folder, name)
}

/// `path.extname(name)` of a file name: from the last dot, none when the dot starts the name.
fn extension_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(dot) if dot > 0 => &name[dot..],
        _ => "",
    }
}

/// `join(folder, name)`.
pub(crate) fn join(folder: &str, name: &str) -> String {
    Path::new(folder).join(name).to_string_lossy().into_owned()
}

/// `dirname(path)`.
pub(crate) fn dirname(path: &str) -> String {
    split(path).0
}

/// `basename(path, extname(path))`.
pub(crate) fn stem(path: &str) -> String {
    let name = split(path).1;
    let extension = extension_of(&name).len();
    name[..name.len() - extension].to_owned()
}

/// The name of the `number`th working copy of `source`, beside it: `<name>.mixdog-edit.<ext>`, then `<name>.mixdog-edit-2.<ext>`. A
/// copy of a working copy takes the next number, not a second mark.
fn numbered_output(source: &str, number: u32) -> String {
    let (folder, name) = split(source);
    let extension = extension_of(&name);
    let stem = &name[..name.len() - extension.len()];
    let later = if number > 1 { format!("-{number}") } else { String::new() };
    join(&folder, &format!("{}{WORKING_COPY_MARK}{later}{extension}", working_copy_stem(stem).unwrap_or(stem)))
}

/// `defaultOutput(source)`: `<name>.mixdog-edit.<ext>` beside the source.
pub fn default_output(source: &str) -> String {
    numbered_output(source, 1)
}

/// `path` with `suffix` before its extension.
fn suffixed(path: &str, suffix: &str) -> String {
    let (folder, name) = split(path);
    let extension = extension_of(&name);
    join(&folder, &format!("{}{suffix}{extension}", &name[..name.len() - extension.len()]))
}

/// The folder of the data directory with a list for each document of the copies made of it, the one edited last at the end.
const COPY_RECORDS: &str = "office-copies";

/// Held while a list is read and written back.
static RECORDING: Mutex<()> = Mutex::new(());

/// A file Mixdog made as a copy of a document.
#[derive(Serialize, Deserialize)]
struct CopyRecord {
    path: String,
    /// The hash of what was copied.
    from: String,
    /// The hash of what Mixdog last wrote there.
    hash: String,
}

impl CopyRecord {
    fn is_at(&self, env: &Environment, target: &str) -> bool {
        document_session_key(env, &self.path) == document_session_key(env, target)
    }

    /// Whether the file still holds what Mixdog last wrote there; else it is the person's.
    fn is_held<P: ReadProof>(&self, proof: &P) -> bool {
        hash_of(proof, &self.path).as_ref() == Some(&self.hash)
    }
}

fn hash_of<P: ReadProof>(proof: &P, path: &str) -> Option<String> {
    fingerprint(proof, Path::new(path))
}

fn copies_file(env: &Environment, data_dir: &Path, source: &str) -> PathBuf {
    data_dir.join(COPY_RECORDS).join(sha256(document_session_key(env, source)))
}

fn copies_of<P: ReadProof>(proof: &P, env: &Environment, data_dir: &Path, source: &str) -> Vec<CopyRecord> {
    let text = mixdog_fsio::read(proof, copies_file(env, data_dir, source)).unwrap_or_default();
    serde_json::from_slice(&text).unwrap_or_default()
}

/// Not recorded, a copy is taken for a file of the person's, so nothing is lost.
fn change_copies<P: WriteProof>(proof: &P, env: &Environment, data_dir: &Path, source: &str, change: impl FnOnce(&mut Vec<CopyRecord>)) {
    let _recording = RECORDING.lock().unwrap_or_else(PoisonError::into_inner);
    let mut copies = copies_of(proof, env, data_dir, source);
    change(&mut copies);
    let _ = mixdog_fsio::create_dir_all(proof, data_dir.join(COPY_RECORDS))
        .and_then(|()| mixdog_fsio::write(proof, copies_file(env, data_dir, source), json!(copies).to_string()));
}

/// Records that the file at `target` is a copy of `source` Mixdog just made; copies that are gone leave the list.
pub(crate) fn remember_copy<P: WriteProof>(proof: &P, env: &Environment, data_dir: &Path, source: &str, target: &str) {
    if let Some(hash) = hash_of(proof, target) {
        change_copies(proof, env, data_dir, source, |copies| {
            copies.retain(|copy| !copy.is_at(env, target) && exists(proof, &copy.path));
            copies.push(CopyRecord { path: target.to_owned(), from: hash.clone(), hash });
        });
    }
}

/// Records what was just written to the session's working copy, when something was (`wrote_document`).
pub(crate) fn remember_edit<P: WriteProof>(proof: &P, env: &Environment, handle: &SessionHandle) {
    let (source, target, data_dir) = {
        let mut session = lock(handle);
        if !std::mem::take(&mut session.wrote_document) || !session.has_working_copy() {
            return;
        }
        (session.source.clone(), session.target.clone(), session.data_dir.clone())
    };
    if !copies_of(proof, env, &data_dir, &source).iter().any(|copy| copy.is_at(env, &target)) {
        return;
    }
    let Some(hash) = hash_of(proof, &target) else { return };
    change_copies(proof, env, &data_dir, &source, |copies| {
        if let Some(at) = copies.iter().position(|copy| copy.is_at(env, &target) && copy.hash != hash) {
            let copy = copies.remove(at);
            copies.push(CopyRecord { hash, ..copy });
        }
    });
}

/// Takes from the session the right to delete its working copy when the file no longer holds what Mixdog last wrote there. Called before
/// a call writes: after that the change is part of what Mixdog wrote.
pub(crate) fn notice_foreign_change<P: ReadProof>(proof: &P, env: &Environment, handle: &SessionHandle) {
    let (source, target, data_dir) = {
        let session = lock(handle);
        if !session.working_copy_created {
            return;
        }
        (session.source.clone(), session.target.clone(), session.data_dir.clone())
    };
    // A copy an application keeps from being read says nothing.
    let Some(hash) = hash_of(proof, &target) else { return };
    if !copies_of(proof, env, &data_dir, &source).iter().any(|copy| copy.is_at(env, &target) && copy.hash == hash) {
        lock(handle).working_copy_created = false;
    }
}

/// Deletes the copy a session that ended without an edit had made, while it still is, byte for byte, what Mixdog copied: a changed one
/// holds somebody's work. Answers whether it did.
pub(crate) fn remove_unedited_copy<P: WriteProof>(proof: &P, env: &Environment, handle: &SessionHandle) -> bool {
    let (source, target, data_dir) = {
        let session = lock(handle);
        if session.created || !session.working_copy_created || session.snapshot_version > 0 || !session.has_working_copy() {
            return false;
        }
        (session.source.clone(), session.target.clone(), session.data_dir.clone())
    };
    let untouched = |copy: &CopyRecord| copy.is_at(env, &target) && copy.hash == copy.from && copy.is_held(proof);
    copies_of(proof, env, &data_dir, &source).iter().any(untouched) && mixdog_fsio::remove_file(proof, &target).is_ok()
}

/// Notes that the session's document as it is now was saved as `output`. Where that file holds what the working copy does, the copy
/// goes and the session reads `output` from here on; a Microsoft Office document is open on its copy and keeps it until the close.
pub(crate) fn settle_on_output<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    env: &Environment,
    registry: &Registry,
    handle: &SessionHandle,
    output: &str,
) -> bool {
    notice_foreign_change(proof, env, handle);
    let (target, microsoft_office) = {
        let mut session = lock(handle);
        session.delivered = None;
        if !session.working_copy_created {
            return false;
        }
        (session.target.clone(), session.is_microsoft_office())
    };
    let (Some(hash), Some(copy_hash)) = (hash_of(proof, output), hash_of(proof, &target)) else { return false };
    let same_bytes = hash == copy_hash;
    {
        let mut session = lock(handle);
        session.delivered = Some(Delivered { version: session.snapshot_version, output: output.to_owned(), hash: hash.clone(), copy_hash });
    }
    if microsoft_office || !same_bytes || registry.in_use_elsewhere(env, handle, output) {
        return false;
    }
    note.note_write(Path::new(&target));
    if remove_delivered_copy(proof, env, registry, handle).is_none() {
        return false;
    }
    registry.retarget(env, handle, output.to_owned());
    let mut session = lock(handle);
    session.reads_source = true;
    session.working_copy_created = false;
    session.written = Some(hash);
    session.caches.snapshot = None;
    session.caches.preview_export_key = None;
    // The pages drawn of the copy are the output's: a review of them stays good.
    let caches = &mut session.caches;
    for drawn in [&mut caches.render, &mut caches.page_render].into_iter().flatten() {
        drawn["target"] = json!(output);
    }
    true
}

/// Deletes the working copy nobody asked for while it still holds what was saved at an output the caller named, and that output does
/// too. Answers that output.
pub(crate) fn remove_delivered_copy<P: WriteProof>(proof: &P, env: &Environment, registry: &Registry, handle: &SessionHandle) -> Option<String> {
    let (source, target, data_dir, delivered) = {
        let session = lock(handle);
        let own = session.working_copy_created && session.working_copy_unasked && !session.reads_source && session.has_working_copy();
        let delivered = session.delivered.clone().filter(|delivered| own && delivered.version == session.snapshot_version)?;
        (session.source.clone(), session.target.clone(), session.data_dir.clone(), delivered)
    };
    let Delivered { output, hash, copy_hash, .. } = delivered;
    let key = |path: &str| document_session_key(env, path);
    let copy = copies_of(proof, env, &data_dir, &source).into_iter().find(|copy| copy.is_at(env, &target))?;
    if key(&output) == key(&target)
        || hash_of(proof, &target).as_ref() != Some(&copy_hash)
        || hash_of(proof, &output).as_ref() != Some(&hash)
        || registry.in_use_elsewhere(env, handle, &target)
        || mixdog_fsio::remove_file(proof, &target).is_err()
    {
        return None;
    }
    change_copies(proof, env, &data_dir, &source, |copies| {
        copies.retain(|other| !other.is_at(env, &target) && !other.is_at(env, &output));
        if key(&output) != key(&source) {
            copies.push(CopyRecord { path: output.clone(), from: copy.from, hash });
        }
    });
    Some(output)
}

/// The file that holds the latest earlier edits of `source`: of its copies other than `target` the one edited last, or what was edited
/// on from that one as it is now.
fn edited_copy<P: ReadProof>(proof: &P, env: &Environment, data_dir: &Path, source: &str, target: &str) -> Option<String> {
    let copies = copies_of(proof, env, data_dir, source);
    let edited = |copy: &CopyRecord| copy.hash != copy.from && !copy.is_at(env, target);
    if !copies.iter().any(edited) {
        return None;
    }
    let document = hash_of(proof, source)?;
    let mut newest = copies.into_iter().rev().find(|copy| edited(copy) && copy.hash != document && copy.is_held(proof))?;
    let mut passed = vec![document];
    while let Some(next) = copies_of(proof, env, data_dir, &newest.path)
        .into_iter()
        .rev()
        .find(|copy| edited(copy) && copy.from == newest.hash && !passed.contains(&copy.hash) && copy.is_held(proof))
    {
        passed.push(std::mem::replace(&mut newest, next).hash);
    }
    Some(newest.path)
}

/// Puts in the session's receipt the file that holds earlier edits of its document, when there is one.
pub(crate) fn note_earlier_edits<P: ReadProof>(proof: &P, env: &Environment, data_dir: &Path, handle: &SessionHandle) {
    let mut session = lock(handle);
    if let Some(copy) = edited_copy(proof, env, data_dir, &session.source, &session.target)
        && let Some(receipt) = session.create_receipt.get_or_insert_with(|| json!({})).as_object_mut()
    {
        let note = format!("{copy} holds earlier edits of this document that are not in this session. To go on with them, open that file instead.");
        receipt.insert("earlierEdits".to_owned(), Value::String(note));
    }
}

/// The document a call copies, and where the copies Mixdog made of it are recorded.
pub(crate) struct CopySource<'a> {
    pub env: &'a Environment,
    pub registry: &'a Registry,
    pub data_dir: &'a Path,
    pub source: &'a str,
}

/// A copy of a document at its place.
pub(crate) struct Placed {
    pub target: String,
    /// Whether the call brought the file into being: one that was there and holds the same is no file of the session's to remove.
    pub made: bool,
    /// The file the copy replaced.
    pub earlier: Option<Earlier>,
    /// Where an earlier copy went that was in the way.
    pub aside: Option<String>,
}

/// Copies a document to the first of its working-copy names nothing on disk has. One that another process takes meanwhile is passed over
/// too; an earlier copy of Mixdog's that holds the same, and that no session works on, is taken as it is. `fill` writes the copy to the
/// name it is given.
pub(crate) fn new_working_copy<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    of: &CopySource<'_>,
    fill: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<Placed, String> {
    let built = build_name(Path::new(&default_output(of.source)));
    let placed = fill(&built).and_then(|()| {
        let copies = copies_of(proof, of.env, of.data_dir, of.source);
        let held = fingerprint(proof, &built);
        let mut number = 0;
        loop {
            number += 1;
            let target = numbered_output(of.source, number);
            if exists(proof, &target) {
                let same = |copy: &CopyRecord| copy.is_at(of.env, &target) && Some(&copy.hash) == held.as_ref() && copy.is_held(proof);
                if copies.iter().any(same) && of.registry.for_document(of.env, &target).is_none() {
                    return Ok(Placed { target, made: false, earlier: None, aside: None });
                }
                continue;
            }
            note.note_write(Path::new(&target));
            match move_to_new(proof, &built, Path::new(&target)) {
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                moved => return moved.map(|()| Placed { target, made: true, earlier: None, aside: None }).map_err(|error| error.to_string()),
            }
        }
    });
    if !placed.as_ref().is_ok_and(|placed| placed.made) {
        let _ = mixdog_fsio::remove_file(proof, &built);
    }
    placed
}

/// The refusal of an `output` that is there, with what to do instead.
pub(crate) fn output_exists(output: &str) -> String {
    format!("Office output already exists: {output}; pass overwrite:true to replace it, or another output to keep it")
}

/// Copies a document to the `output` the caller named; `fill` writes the copy to the name it is given. Without `overwrite` nothing that
/// is there is lost: a file that holds what the document does is taken as it is, an earlier copy of Mixdog's moves to the next free name,
/// and any other file, a copy the person changed since included, is refused. With `overwrite` the file is replaced, and answered as it was.
pub(crate) fn place_copy<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    of: &CopySource<'_>,
    output: String,
    overwrite: bool,
    fill: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<Placed, String> {
    let mut there = exists(proof, &output);
    let mut aside = None;
    if there && !overwrite {
        let held = hash_of(proof, &output);
        if held.is_some() && held == hash_of(proof, of.source) {
            return Ok(Placed { target: output, made: false, earlier: None, aside: None });
        }
        if !copies_of(proof, of.env, of.data_dir, of.source).iter().any(|copy| copy.is_at(of.env, &output) && Some(&copy.hash) == held.as_ref()) {
            return Err(output_exists(&output));
        }
        aside = Some(set_aside(proof, note, of, &output)?);
        there = false;
    }
    let path = Path::new(&output);
    let built = build_name(path);
    let replace = if there { Replace::Any } else { Replace::Nothing };
    let placed = mixdog_fsio::create_dir_all(proof, dirname(&output)).map_err(|error| error.to_string()).and_then(|()| fill(&built)).and_then(|()| {
        note.note_write(path);
        land(proof, &built, path, &replace)
            .map_err(|error| if error.kind() == ErrorKind::AlreadyExists && !there { output_exists(&output) } else { error.to_string() })
    });
    match placed {
        Ok(earlier) => Ok(Placed { made: earlier.is_none(), target: output, earlier, aside }),
        Err(error) => {
            let _ = mixdog_fsio::remove_file(proof, &built);
            if let Some(aside) = &aside {
                bring_back(proof, of.env, of.data_dir, of.source, aside, &output);
            }
            Err(error)
        }
    }
}

/// Moves the earlier copy of a document at `target` to the next free name, which is answered.
fn set_aside<P: WriteProof>(proof: &P, note: &dyn WriteNote, of: &CopySource<'_>, target: &str) -> Result<String, String> {
    let mut number = 1;
    let aside = loop {
        number += 1;
        let aside = suffixed(target, &format!("-{number}"));
        if exists(proof, &aside) {
            continue;
        }
        note.note_write(Path::new(&aside));
        match move_to_new(proof, Path::new(target), Path::new(&aside)) {
            Ok(()) => break aside,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(format!("the earlier copy {target} could not be set aside: {error}")),
        }
    };
    rename_record(proof, of.env, of.data_dir, of.source, target, &aside);
    Ok(aside)
}

/// Gives the earlier copy that was set aside for a call that failed its name again, unless a file is there now.
pub(crate) fn bring_back<P: WriteProof>(proof: &P, env: &Environment, data_dir: &Path, source: &str, aside: &str, target: &str) {
    if move_to_new(proof, Path::new(aside), Path::new(target)).is_ok() {
        rename_record(proof, env, data_dir, source, aside, target);
    }
}

fn rename_record<P: WriteProof>(proof: &P, env: &Environment, data_dir: &Path, source: &str, from: &str, to: &str) {
    change_copies(proof, env, data_dir, source, |copies| {
        copies.retain(|copy| !copy.is_at(env, to));
        for copy in copies.iter_mut().filter(|copy| copy.is_at(env, from)) {
            to.clone_into(&mut copy.path);
        }
    });
}

/// Whether the file of the session is, byte for byte, what the session itself wrote last. If not, somebody else's work is in it: that
/// stays so whatever the session writes there later.
pub(crate) fn holds_own_file<P: ReadProof>(proof: &P, handle: &SessionHandle) -> bool {
    let (target, written) = {
        let session = lock(handle);
        (session.target.clone(), session.written.clone())
    };
    let own = written.is_some() && fingerprint(proof, Path::new(&target)) == written;
    if !own {
        lock(handle).written = None;
    }
    own
}

/// Remembers the file of the session as the session itself wrote it just now.
pub(crate) fn note_own_write<P: ReadProof>(proof: &P, handle: &SessionHandle) {
    let target = lock(handle).target.clone();
    let written = fingerprint(proof, Path::new(&target));
    lock(handle).written = written;
}

/// `defaultRenderOutput(source)`: the preview keeps the source's extension (`stores.docx`, `stores.pdf` and `stores.xlsx` side by
/// side render to `stores.docx.mixdog-preview.pdf` and its siblings, and each render no longer overwrites the pages the last one
/// had been reviewed from).
pub fn default_render_output(source: &str) -> String {
    let (folder, name) = split(source);
    join(&folder, &format!("{name}.mixdog-preview.pdf"))
}

/// `exists(path)`: the file can be read.
pub fn exists<P: ReadProof>(proof: &P, path: &str) -> bool {
    mixdog_fsio::exists(proof, path).unwrap_or(false)
}

/// `assertDocumentOutput(output, source)`: several operations take a folder (split_pages, rendered page images), so a caller
/// naturally points output at one here too. Writing the document onto a directory fails deep in a copy with an OS error that
/// names neither the field nor the document: the answer says what output is for, and what to pass.
pub fn assert_document_output<P: ReadProof>(proof: &P, output: String, source: &str) -> Result<String, String> {
    let Ok(entry) = mixdog_fsio::metadata(proof, &output) else {
        return Ok(output);
    };
    if !entry.is_dir() {
        return Ok(output);
    }
    let suggestion = join(&output, &split(&default_output(source)).1);
    Err(format!("Office output is the file to write, not a folder: {output} is a directory. Pass a file path such as {suggestion}."))
}

/// `materializeWorkingCopy(session)`: a session opened for reading holds the user's own file, and one saved as an output holds that
/// output. Before the next edit it takes a working copy of it, so the edit lands beside the document instead of inside it. Answers
/// the file the edit writes.
pub fn materialize_working_copy<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    env: &Environment,
    registry: &Registry,
    handle: &SessionHandle,
) -> Result<String, String> {
    let (reads_source, source, current, data_dir) = {
        let session = lock(handle);
        (session.reads_source, session.source.clone(), session.target.clone(), session.data_dir.clone())
    };
    if !reads_source {
        return Ok(current);
    }
    let of = CopySource { env, registry, data_dir: &data_dir, source: &source };
    let fill = |built: &Path| mixdog_fsio::copy(proof, &current, built).map(drop).map_err(|error| error.to_string());
    let Placed { target, made, .. } = new_working_copy(proof, note, &of, fill)?;
    remember_copy(proof, env, &data_dir, &source, &target);
    registry.retarget(env, handle, target.clone());
    let written = fingerprint(proof, Path::new(&target));
    let mut session = lock(handle);
    session.reads_source = false;
    session.working_copy_created = made;
    session.working_copy_unasked = true;
    session.delivered = None;
    session.written = written;
    session.known_files.copied(Path::new(&current), Path::new(&target));
    Ok(target)
}

/// `fullPath(path, cwd)`: an absolute path stays itself, a relative one is taken against the call's folder (the process's
/// when the call names none).
pub fn full_path(path: &str, cwd: &str) -> Result<String, String> {
    if path.is_empty() {
        return Err("path is required".to_owned());
    }
    Ok(nodepath::resolve_host(&[cwd, path]))
}

/// The file the `output` of an edit names, `None` when it names none. It is never the source itself.
pub fn named_output<P: ReadProof>(proof: &P, args: &Value, cwd: &str, source: &str) -> Result<Option<String>, String> {
    let Some(output) = args.get("output").filter(|output| mixdog_office_base::values::truthy(output)) else {
        return Ok(None);
    };
    let target = assert_document_output(proof, full_path(&mixdog_js::value_to_string(output), cwd)?, source)?;
    if js_to_lowercase(&target) == js_to_lowercase(source) {
        return Err("background/portable editing requires an output path different from the source".to_owned());
    }
    Ok(Some(target))
}

#[cfg(test)]
mod tests {
    use mixdog_fsio::Unlaned;
    use mixdog_office_base::write_note::NoWriteNote;

    use super::super::registry::tests::{environment, session};
    use super::*;

    fn put(path: &str, text: &str) {
        mixdog_fsio::write(&Unlaned, path, text).expect("write");
    }

    /// What a call that writes the document leaves, whether or not it counts as an edit.
    fn write(env: &Environment, handle: &SessionHandle, copy: &str, text: &str) {
        put(copy, text);
        lock(handle).wrote_document = true;
        remember_edit(&Unlaned, env, handle);
    }

    /// A session on a working copy of its own that Mixdog wrote "edited" to, with the copy's path and one for an output.
    fn edited_session(env: &Environment) -> (tempfile::TempDir, Registry, SessionHandle, String, String) {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        let (source, copy, output) = (path("a.docx"), path("a.mixdog-edit.docx"), path("out.docx"));
        put(&source, "source");
        put(&copy, "source");
        remember_copy(&Unlaned, env, dir.path(), &source, &copy);
        let handle = session("office_1", &copy);
        {
            let mut session = lock(&handle);
            session.source = source;
            session.data_dir = dir.path().to_path_buf();
            session.working_copy_created = true;
            session.working_copy_unasked = true;
            session.snapshot_version = 1;
        }
        let registry = Registry::new();
        registry.index(env, &handle);
        write(env, &handle, &copy, "edited");
        (dir, registry, handle, copy, output)
    }

    #[test]
    fn a_copy_changed_outside_before_the_save_is_never_deleted() {
        let env = environment(cfg!(windows));
        let (_dir, registry, handle, copy, output) = edited_session(&env);
        put(&copy, "the person's");
        put(&output, "the person's");
        assert!(!settle_on_output(&Unlaned, &NoWriteNote, &env, &registry, &handle, &output));
        // A finalize writes the copy, whose record calls it Mixdog's from then on.
        write(&env, &handle, &copy, "the person's, numbered");
        assert_eq!(remove_delivered_copy(&Unlaned, &env, &registry, &handle), None);
        put(&output, "the person's, numbered");
        assert!(!settle_on_output(&Unlaned, &NoWriteNote, &env, &registry, &handle, &output));
        assert_eq!(remove_delivered_copy(&Unlaned, &env, &registry, &handle), None);
        assert!(exists(&Unlaned, &copy));
    }

    #[test]
    fn a_copy_written_after_the_save_is_kept_though_no_edit_was_counted() {
        let env = environment(cfg!(windows));
        let (_dir, registry, handle, copy, output) = edited_session(&env);
        put(&output, "edited");
        // Another session on the output keeps the copy at the save.
        let other = session("office_2", &output);
        registry.index(&env, &other);
        assert!(!settle_on_output(&Unlaned, &NoWriteNote, &env, &registry, &handle, &output));
        registry.release(&env, &other);
        write(&env, &handle, &copy, "edited, numbered");
        assert_eq!(remove_delivered_copy(&Unlaned, &env, &registry, &handle), None);
        assert!(exists(&Unlaned, &copy));
        // Once it holds what was saved again, it goes.
        write(&env, &handle, &copy, "edited");
        assert_eq!(remove_delivered_copy(&Unlaned, &env, &registry, &handle), Some(output));
        assert!(!exists(&Unlaned, &copy));
    }

    #[test]
    fn the_working_copy_sits_beside_the_source_and_keeps_its_extension() {
        let source = Path::new("work").join("report.v2.docx").to_string_lossy().into_owned();
        assert_eq!(default_output(&source), Path::new("work").join("report.v2.mixdog-edit.docx").to_string_lossy());
        assert_eq!(numbered_output(&source, 3), Path::new("work").join("report.v2.mixdog-edit-3.docx").to_string_lossy());
        assert_eq!(numbered_output(&numbered_output(&source, 2), 3), numbered_output(&source, 3), "a copy of a copy has one mark");
        assert_eq!(default_render_output(&source), Path::new("work").join("report.v2.docx.mixdog-preview.pdf").to_string_lossy());
        assert_eq!(stem(&source), "report.v2");
        assert_eq!(dirname("report.docx"), ".");
    }

    #[test]
    fn a_path_is_required_and_a_relative_one_follows_the_call_folder() {
        assert_eq!(full_path("", "x"), Err("path is required".to_owned()));
        let base = std::env::temp_dir().to_string_lossy().into_owned();
        assert_eq!(full_path("a/b.docx", &base).expect("path"), nodepath::resolve_host(&[&base, "a/b.docx"]));
    }
}
