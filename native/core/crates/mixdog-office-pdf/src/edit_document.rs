//! The document under edit (`pdf/pdf-edit-document.mjs`): the guarded load, the pages of a call, the attachments as
//! the session lists them, the file a split or an extraction writes beside the document, and the quarter turns of a
//! page. The writing half itself (pages, attachments, bookmarks, the save) is `mixdog_pdf::write`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mixdog_fsio::WriteProof;
use mixdog_js::device_paths::is_windows_device_path;
use mixdog_js::{js_to_lowercase, js_trim, nodepath, to_number, value_to_string};
use mixdog_office_base::values::{sha256, truthy};
use mixdog_office_base::working_copy::{Replace, build_name, land};
use mixdog_office_base::write_note::WriteNote;
use mixdog_pdf::codec_glue::CodecFilters;
use mixdog_pdf::write::{LoadOptions, PdfDocument, WriteError};
use mixdog_pdf::{Guard, Ref};
use serde_json::{Value, json};

use crate::document::AnalysisError;

/// What a caller is told about an encrypted file: the way to a copy this crate can open.
pub const PDF_ENCRYPTED_HINT: &str =
    "PDF is encrypted: write an unencrypted copy first with action:'secure' security:'decrypt' path password output:<copy.pdf>, then open that copy";

/// A failure of the writing half as the error of a call: the reader's exceptions keep their names.
pub fn edit_error(error: WriteError) -> AnalysisError {
    match error {
        WriteError::Pdf(error) => AnalysisError::from_pdf(&error),
        other => AnalysisError::plain(other.to_string()),
    }
}

fn load_options(ignore_encryption: bool) -> LoadOptions {
    LoadOptions { ignore_encryption, filters: Arc::new(CodecFilters), guard: Guard::unbounded() }
}

/// pdf-lib's refusal of a file with no `%PDF-` anywhere (`MissingPDFHeaderError`): the parser tries the keyword at every offset
/// and steps one byte, and its line and column count every byte it reads, a failed try included (a rewind moves the offset only),
/// so each newline is counted twice and a `%` run adds what the failed tries read.
fn missing_header_message(bytes: &[u8]) -> Option<String> {
    const HEADER: &[u8] = b"%PDF-";
    if bytes.windows(HEADER.len()).any(|window| window == HEADER) {
        return None;
    }
    let (mut line, mut column, mut offset) = (0usize, 0usize, 0usize);
    let mut read = |offset: &mut usize| {
        let byte = bytes[*offset];
        *offset += 1;
        if byte == 10 {
            line += 1;
            column = 0;
        } else {
            column += 1;
        }
        byte
    };
    while offset < bytes.len() {
        let start = offset;
        for expected in HEADER {
            if offset >= bytes.len() || read(&mut offset) != *expected {
                break;
            }
        }
        offset = start;
        read(&mut offset);
    }
    Some(format!("Failed to parse PDF document (line:{line} col:{column} offset={offset}): No PDF header found"))
}

/// `loadPdf(buffer, { allowEncrypted })`: an encrypted file is refused with the way to an unencrypted copy; reading
/// the page count and the page sizes of one still works, so an inspection may opt in and gets the structure with the
/// strings and streams left ciphered.
pub fn load_pdf(bytes: &[u8], allow_encrypted: bool) -> Result<PdfDocument, AnalysisError> {
    if let Some(message) = missing_header_message(bytes) {
        return Err(AnalysisError::plain(message));
    }
    match PdfDocument::load(bytes.to_vec(), &load_options(false)) {
        Ok(document) => Ok(document),
        Err(WriteError::Encrypted) if allow_encrypted => PdfDocument::load(bytes.to_vec(), &load_options(true)).map_err(edit_error),
        Err(WriteError::Encrypted) => Err(AnalysisError::plain(PDF_ENCRYPTED_HINT)),
        Err(error) => Err(edit_error(error)),
    }
}

/// `String(value)` of a property that may be absent (`undefined`).
pub(crate) fn js_string(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), value_to_string)
}

/// `value != null`: neither `undefined` nor `null`.
pub(crate) fn present(value: Option<&Value>) -> bool {
    value.is_some_and(|value| !value.is_null())
}

/// A page the operation names: its object and its 0-based position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SelectedPage {
    pub page: Ref,
    pub index: usize,
}

/// `selectedPages(document, operation)`: `pages` when it is a non-empty array, else `page`, else every page; each is a
/// whole number inside the document.
pub fn selected_edit_pages(document: &PdfDocument, operation: &Value) -> Result<Vec<SelectedPage>, AnalysisError> {
    let refs = document.pages();
    let count = refs.len();
    let named: Vec<Value> = match operation.get("pages") {
        Some(Value::Array(pages)) if !pages.is_empty() => pages.clone(),
        _ => match operation.get("page") {
            Some(page) if truthy(page) => vec![page.clone()],
            _ => (1..=count).map(|page| json!(page)).collect(),
        },
    };
    named
        .iter()
        .map(|page| {
            let index = to_number(page) - 1.0;
            if index.fract() != 0.0 || !index.is_finite() || index < 0.0 || index >= count as f64 {
                return Err(AnalysisError::plain(format!("PDF page out of range: {}", value_to_string(page))));
            }
            let index = index as usize;
            Ok(SelectedPage { page: refs[index], index })
        })
        .collect()
}

/// `pdfAttachments(document)`: `{ path, index, name, description }` of each embedded file.
pub fn pdf_attachments(document: &PdfDocument) -> Vec<Value> {
    document
        .attachments()
        .into_iter()
        .map(|entry| {
            json!({
                "path": format!("/attachments[{}]", entry.index),
                "index": entry.index,
                "name": entry.name,
                "description": entry.description,
            })
        })
        .collect()
}

/// `readFile(path)`: a file that is not there reads as Node's `ENOENT` says it.
pub(crate) fn read_file<P: mixdog_fsio::ReadProof>(proof: &P, path: &Path) -> Result<Vec<u8>, AnalysisError> {
    mixdog_fsio::read(proof, path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            AnalysisError::plain(format!("ENOENT: no such file or directory, open '{}'", path.display()))
        } else {
            AnalysisError::plain(error.to_string())
        }
    })
}

/// `pageSpin(page)`: a page's own `Rotate` normalized to the quarter turns a viewer applies before anyone sees it.
pub fn page_spin(document: &PdfDocument, page: Ref) -> i64 {
    let angle = document.rotation(page).map_or(0.0, |angle| if angle.is_finite() { angle } else { 0.0 });
    let rounded = mixdog_js::math::round(angle) as i64;
    ((rounded % 360) + 360) % 360
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_pages() -> PdfDocument {
        let mut document = PdfDocument::create_at(0);
        document.add_page(100.0, 200.0).expect("page");
        document.add_page(300.0, 400.0).expect("page");
        document
    }

    #[test]
    fn a_page_outside_the_document_or_not_whole_is_named_in_the_error() {
        let document = two_pages();
        for (operation, named) in
            [(json!({ "page": 3 }), "3"), (json!({ "pages": [1, 0] }), "0"), (json!({ "pages": [1.5] }), "1.5"), (json!({ "pages": ["x"] }), "x")]
        {
            let error = selected_edit_pages(&document, &operation).expect_err("out of range");
            assert_eq!(error.message, format!("PDF page out of range: {named}"));
        }
    }

    #[test]
    fn a_file_that_is_not_a_pdf_is_an_error_and_the_hint_names_the_way_to_a_copy() {
        assert!(PDF_ENCRYPTED_HINT.contains("security:'decrypt'"));
        assert!(load_pdf(b"not a pdf", false).is_err());
    }

    #[test]
    fn a_target_is_resolved_beside_the_document_and_never_is_the_document() {
        let resolved = resolve_beside(Path::new("work/a.pdf"), "out/b.pdf");
        assert!(resolved.ends_with(Path::new("work").join("out").join("b.pdf")));
        let error = write_sibling(
            &mixdog_fsio::Unlaned,
            &mixdog_office_base::write_note::NoWriteNote,
            &mut MadeFiles::default(),
            Path::new("work/a.pdf"),
            "A.PDF",
            b"x",
        )
        .expect_err("same file");
        assert_eq!(error.message, "output must differ from the document being edited");
    }

    #[test]
    fn taking_files_back_leaves_one_somebody_replaced_and_names_it() {
        let folder = tempfile::tempdir().expect("folder");
        let proof = &mixdog_fsio::Unlaned;
        let [ours, replaced, gone] = ["ours.txt", "replaced.txt", "gone.txt"].map(|name| folder.path().join(name));
        let mut made = MadeFiles::default();
        for file in [&ours, &replaced, &gone] {
            made.create(proof, file, b"made").expect("made");
        }
        assert!(made.create(proof, &ours, b"again").is_err());
        mixdog_testkit::write(&replaced, b"mine");
        std::fs::remove_file(&gone).expect("removed");
        let left = made.take_back(proof);
        assert!(left.contains("replaced.txt (changed since)") && !left.contains("ours.txt") && !left.contains("gone.txt"), "{left}");
        assert!(!ours.exists());
        assert_eq!(mixdog_testkit::read(&replaced), b"mine");
        assert_eq!(made.take_back(proof), "");
    }

    #[test]
    fn taking_files_back_gives_a_file_that_was_replaced_when_asked_what_it_held() {
        let folder = tempfile::tempdir().expect("folder");
        let proof = &mixdog_fsio::Unlaned;
        let document = folder.path().join("doc.pdf");
        let [mine, new] = ["mine.pdf", "new.pdf"].map(|name| folder.path().join(name));
        mixdog_testkit::write(&mine, b"mine");
        let mut made = MadeFiles::default();
        let refused = made.sibling_target(proof, &document, "mine.pdf", &json!({})).expect_err("a file is there");
        assert!(refused.message.contains("overwrite:true"), "{}", refused.message);
        for bytes in [b"first", b"again"] {
            for name in ["mine.pdf", "new.pdf"] {
                let output = made.sibling_target(proof, &document, name, &json!({ "overwrite": true })).expect("asked for");
                made.create(proof, &output, bytes).expect("written");
            }
        }
        assert!(made.create(proof, &mine, b"not asked for").is_err());
        assert_eq!(mixdog_testkit::read(&mine), b"again");
        assert_eq!(made.take_back(proof), "");
        assert_eq!(mixdog_testkit::read(&mine), b"mine");
        assert!(!new.exists());
    }

    #[test]
    fn an_attachment_goes_where_its_name_says_inside_the_folder_with_plain_names() {
        let document = Path::new("work/a.pdf");
        for (name, plain) in [
            ("report.txt", Some("report.txt")),
            ("inside/a.txt:hidden", Some("inside/a.txt_hidden")),
            ("../up.txt", Some("../up.txt")),
            ("", None),
            (".", None),
        ] {
            assert_eq!(attachment_target(document, name).as_deref(), plain, "{name:?}");
        }
    }

    #[test]
    fn a_name_out_of_the_document_becomes_a_plain_file_name() {
        for (name, plain) in [
            ("report.txt", Some("report.txt")),
            ("보고서 1.xlsx", Some("보고서 1.xlsx")),
            ("../../up.txt", Some("up.txt")),
            ("..\\..\\up.txt", Some("up.txt")),
            ("C:\\Windows\\win.ini", Some("win.ini")),
            ("/etc/passwd", Some("passwd")),
            ("C:evil.txt", Some("C_evil.txt")),
            ("a.txt:hidden", Some("a.txt_hidden")),
            ("trailing.txt. . ", Some("trailing.txt")),
            ("line\nbreak\u{202e}txt", Some("line_break_txt")),
            ("..", None),
            ("folder/", None),
            ("", None),
        ] {
            assert_eq!(safe_file_name(name).as_deref(), plain, "{name:?}");
        }
        #[cfg(windows)]
        for (name, plain) in [("NUL", "_NUL"), ("con.txt", "_con.txt"), ("Lpt1 .log", "_Lpt1 .log")] {
            assert_eq!(safe_file_name(name).as_deref(), Some(plain));
        }
    }
}

/// `resolve(dirname(path), target)`.
pub(crate) fn resolve_beside(path: &Path, target: &str) -> PathBuf {
    let directory = path.parent().map(|parent| parent.to_string_lossy().into_owned()).unwrap_or_default();
    let directory = if directory.is_empty() { ".".to_owned() } else { directory };
    PathBuf::from(nodepath::resolve_host(&[&directory, target]))
}

/// The name a file out of the document is given on disk: the last component of `name`, which the document's author chose,
/// without what a file system reads as something other than a plain name. `None` when nothing of it is left.
pub(crate) fn safe_file_name(name: &str) -> Option<String> {
    let last = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let plain: String = last
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            '\u{feff}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let plain = plain.trim_start().trim_end_matches(['.', ' ']);
    if plain.is_empty() {
        return None;
    }
    // Windows before 11 opens the device for `nul.txt` too.
    let stem = plain.split('.').next().unwrap_or(plain);
    Some(if is_windows_device_path(stem) { format!("_{plain}") } else { plain.to_owned() })
}

/// The path an attachment is written to when the call names none: its `name`, which the document's author chose, with every part
/// a plain file name. A name that leads out of the document's folder comes back as it is, for
/// [`sibling_target`](MadeFiles::sibling_target) to refuse. `None` when nothing of it is left.
pub(crate) fn attachment_target(path: &Path, name: &str) -> Option<String> {
    let resolved = resolve_beside(path, name);
    let Ok(inside) = resolved.strip_prefix(resolve_beside(path, ".")) else { return Some(name.to_owned()) };
    let parts: Vec<String> = inside.components().map(|part| safe_file_name(&part.as_os_str().to_string_lossy())).collect::<Option<_>>()?;
    if parts.is_empty() { None } else { Some(parts.join("/")) }
}

/// Creates the file `output` with `bytes`. A file that is there already is never written over: it is the user's, or the
/// result of an earlier operation. A write that fails leaves no file.
pub(crate) fn write_new<P: WriteProof>(proof: &P, output: &Path, bytes: &[u8]) -> Result<(), AnalysisError> {
    let mut file = mixdog_fsio::File::create_new(proof, output).map_err(|error| {
        AnalysisError::plain(if error.kind() == std::io::ErrorKind::AlreadyExists {
            format!("output already exists and is not written over: {}; pass another output", output.display())
        } else {
            error.to_string()
        })
    })?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = mixdog_fsio::remove_file(proof, output);
        return Err(AnalysisError::plain(error.to_string()));
    }
    Ok(())
}

/// Puts `bytes` in the place of the file `output` while that one has the fingerprint `held`: a file somebody saved meanwhile stays.
fn replace_held<P: WriteProof>(proof: &P, output: &Path, bytes: &[u8], held: String) -> std::io::Result<()> {
    let built = build_name(output);
    let landed = mixdog_fsio::write(proof, &built, bytes).and_then(|()| land(proof, &built, output, &Replace::Own(held)));
    match landed {
        Ok(earlier) => {
            if let Some(earlier) = earlier {
                earlier.let_go(proof);
            }
            Ok(())
        }
        Err(error) => {
            let _ = mixdog_fsio::remove_file(proof, &built);
            Err(error)
        }
    }
}

/// A file one call made.
#[derive(Debug)]
struct Made {
    file: PathBuf,
    /// The digest of what the call wrote there.
    digest: String,
    /// What the file held that was replaced; none when there was no file.
    before: Option<Vec<u8>>,
}

/// The files one call made, each with the digest of what it wrote there.
#[derive(Debug, Default)]
pub struct MadeFiles {
    made: Vec<Made>,
    /// The outputs whose next write may replace the file that is there: their operation said `overwrite:true`.
    replaceable: Vec<PathBuf>,
}

impl MadeFiles {
    /// The file `target` names for `operation`, which must not be the document itself. It is in the document's folder unless the
    /// operation's own `output` is a full path, and it is not there yet unless the operation says `overwrite:true`: then the next
    /// [`create`](Self::create) of it replaces that file.
    pub(crate) fn sibling_target<P: WriteProof>(&mut self, proof: &P, path: &Path, target: &str, operation: &Value) -> Result<PathBuf, AnalysisError> {
        let output = target_beside(path, target)?;
        let chosen = operation.get("output").is_some_and(|output| Path::new(js_trim(&value_to_string(output))).is_absolute());
        if !chosen && !output.starts_with(resolve_beside(path, ".")) {
            return Err(AnalysisError::plain(format!("{target} is outside the document's folder; pass output with the full path to write there")));
        }
        if operation.get("overwrite") == Some(&Value::Bool(true)) {
            self.replaceable.push(output.clone());
        } else if mixdog_fsio::exists(proof, &output).map_err(|error| AnalysisError::plain(error.to_string()))? {
            return Err(AnalysisError::plain(format!(
                "output already exists and is not written over: {}; pass another output, or overwrite:true to replace it",
                output.display()
            )));
        }
        Ok(output)
    }

    /// Creates the file `output` with `bytes`; a file that is there already is an error, unless its operation may replace it.
    pub fn create<P: WriteProof>(&mut self, proof: &P, output: &Path, bytes: &[u8]) -> Result<(), AnalysisError> {
        let mut before = None;
        if let Some(asked) = self.replaceable.iter().position(|file| file == output) {
            self.replaceable.swap_remove(asked);
            if mixdog_fsio::exists(proof, output).unwrap_or(false) {
                before = Some(read_file(proof, output)?);
            }
        }
        match &before {
            Some(before) => replace_held(proof, output, bytes, sha256(before)).map_err(|error| AnalysisError::plain(error.to_string()))?,
            None => write_new(proof, output, bytes)?,
        }
        self.made.push(Made { file: output.to_owned(), digest: sha256(bytes), before });
        Ok(())
    }

    /// Removes the files again after a failure, so the same call can be made once more; one that replaced a file gets back what that
    /// held. A file that holds something else by now is somebody else's and stays. What stays is named in a sentence for the end of
    /// the failure's message.
    pub fn take_back<P: WriteProof>(&mut self, proof: &P) -> String {
        let mut left = Vec::new();
        for Made { file, digest, before } in self.made.drain(..).rev() {
            let outcome = match mixdog_fsio::read(proof, &file) {
                Ok(bytes) if sha256(&bytes) == digest => match before {
                    Some(before) => replace_held(proof, &file, &before, digest).map_err(|error| error.to_string()),
                    None => mixdog_fsio::remove_file(proof, &file).map_err(|error| error.to_string()),
                },
                Ok(_) => Err("changed since".to_owned()),
                Err(error) if before.is_none() && error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error.to_string()),
            };
            if let Err(reason) = outcome {
                left.push(format!("{} ({reason})", file.display()));
            }
        }
        if left.is_empty() { String::new() } else { format!(" Files written before the failure are still there: {}.", left.join(", ")) }
    }
}

/// The file `target` names beside the document, or anywhere when it is a full path; the document itself is refused.
fn target_beside(path: &Path, target: &str) -> Result<PathBuf, AnalysisError> {
    let output = resolve_beside(path, target);
    let document = nodepath::resolve_host(&[&path.to_string_lossy()]);
    if js_to_lowercase(&output.to_string_lossy()) == js_to_lowercase(&document) {
        return Err(AnalysisError::plain("output must differ from the document being edited"));
    }
    Ok(output)
}

/// `writeSibling(path, target, bytes)`: the file `target` names (beside the document when it is relative), as [`MadeFiles::create`]
/// makes it. Its folder is made, the write is reported to the call's note before it happens, and the absolute path comes back.
pub fn write_sibling<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    made: &mut MadeFiles,
    path: &Path,
    target: &str,
    bytes: &[u8],
) -> Result<PathBuf, AnalysisError> {
    let output = target_beside(path, target)?;
    if let Some(folder) = output.parent().filter(|folder| !folder.as_os_str().is_empty()) {
        mixdog_fsio::create_dir_all(proof, folder).map_err(|error| AnalysisError::plain(error.to_string()))?;
    }
    note.note_write(&output);
    made.create(proof, &output, bytes)?;
    Ok(output)
}
