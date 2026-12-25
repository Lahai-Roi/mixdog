//! The paths and working copies of a session: `fullPath`, `defaultOutput`, `defaultRenderOutput`, `assertDocumentOutput` and
//! `materializeWorkingCopy` of `core/office-sessions.mjs`.
//!
//! The user's own document is never written in place. A session that edits works on `<name>.mixdog-edit.<ext>` beside the
//! source (or on the `output` the caller named); a session that only reads opens the source itself and takes the working
//! copy when the first edit comes. A working copy that is already there is the user's too: the next one takes the next number. So is
//! a file at a named `output`: it is replaced only when the call says `overwrite:true`, and is back if the call fails.
//!
//! `readComSavedCopy` (the live Office document saved to a copy and read as a package) lives in the snapshot module, where the
//! snapshot of a protected sheet needs it; it is re-exported here so open, create and the snapshot use one.

use std::io::ErrorKind;
use std::path::Path;

use mixdog_fsio::{ReadProof, WriteProof};
use mixdog_js::{js_to_lowercase, nodepath};
use mixdog_office_base::working_copy::{Earlier, Replace, WORKING_COPY_MARK, build_name, fingerprint, land, move_to_new, working_copy_stem};
use mixdog_office_base::write_note::WriteNote;
use mixdog_office_design::library::Environment;
use serde_json::Value;

use super::registry::{Registry, lock};
use super::{Session, SessionHandle};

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

/// Copies `source` to the first of its working-copy names nothing on disk has, and answers that name. One that another process takes
/// meanwhile is passed over too.
pub(crate) fn new_working_copy<P: WriteProof>(proof: &P, note: &dyn WriteNote, source: &str) -> Result<String, String> {
    let built = build_name(Path::new(&default_output(source)));
    let mut number = 0;
    let placed = mixdog_fsio::copy(proof, source, &built).and_then(|_| {
        loop {
            number += 1;
            let target = numbered_output(source, number);
            if exists(proof, &target) {
                continue;
            }
            note.note_write(Path::new(&target));
            match move_to_new(proof, &built, Path::new(&target)) {
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                moved => return moved.map(|()| target),
            }
        }
    });
    if placed.is_err() {
        let _ = mixdog_fsio::remove_file(proof, &built);
    }
    placed.map_err(|error| error.to_string())
}

/// The refusal of an `output` that is there, with what to do instead.
pub(crate) fn output_exists(output: &str) -> String {
    format!("Office output already exists: {output}; pass overwrite:true to replace it, or another output to keep it")
}

/// Copies `source` to the `output` the caller named. A file that is there is replaced only with `overwrite`, and answered as it was.
pub(crate) fn place_copy<P: WriteProof>(proof: &P, note: &dyn WriteNote, source: &str, output: &str, overwrite: bool) -> Result<Option<Earlier>, String> {
    let (path, there) = (Path::new(output), exists(proof, output));
    if there && !overwrite {
        return Err(output_exists(output));
    }
    mixdog_fsio::create_dir_all(proof, dirname(output)).map_err(|error| error.to_string())?;
    note.note_write(path);
    let built = build_name(path);
    let replace = if there { Replace::Any } else { Replace::Nothing };
    let placed = mixdog_fsio::copy(proof, source, &built).and_then(|_| land(proof, &built, path, &replace));
    if placed.is_err() {
        let _ = mixdog_fsio::remove_file(proof, &built);
    }
    placed.map_err(|error| if error.kind() == ErrorKind::AlreadyExists && !there { output_exists(output) } else { error.to_string() })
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

/// A working copy a session made itself, with the document it was copied from.
pub(crate) struct OwnCopy {
    pub source: String,
    pub target: String,
}

impl OwnCopy {
    /// The copy `session` made and has not edited.
    pub(crate) fn unedited(session: &Session) -> Option<Self> {
        (session.working_copy_created && !session.created && session.snapshot_version == 0 && session.has_working_copy())
            .then(|| Self { source: session.source.clone(), target: session.target.clone() })
    }

    /// Removes the copy when it is still, byte for byte, its document: a changed one holds somebody's work, and one that cannot be
    /// compared may. Answers whether it went.
    pub(crate) fn remove<P: WriteProof>(&self, proof: &P) -> bool {
        let untouched = match (mixdog_fsio::read(proof, &self.source), mixdog_fsio::read(proof, &self.target)) {
            (Ok(document), Ok(copy)) => document == copy,
            _ => false,
        };
        untouched && mixdog_fsio::remove_file(proof, &self.target).is_ok()
    }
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

/// `materializeWorkingCopy(session)`: a session opened for reading holds the user's own file. Before the first edit it takes the
/// working copy it would have had, so the edit lands beside the document instead of inside it. Answers the file the edit
/// writes.
pub fn materialize_working_copy<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    env: &Environment,
    registry: &Registry,
    handle: &SessionHandle,
) -> Result<String, String> {
    let (reads_source, source, current) = {
        let session = lock(handle);
        (session.reads_source, session.source.clone(), session.target.clone())
    };
    if !reads_source {
        return Ok(current);
    }
    let target = new_working_copy(proof, note, &source)?;
    registry.retarget(env, handle, target.clone());
    let mut session = lock(handle);
    session.reads_source = false;
    session.working_copy_created = true;
    session.written = fingerprint(proof, Path::new(&target));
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
    use super::*;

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
