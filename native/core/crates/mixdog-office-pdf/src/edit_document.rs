//! The document under edit (`pdf/pdf-edit-document.mjs`): the guarded load, the pages of a call, the attachments as
//! the session lists them, the file a split or an extraction writes beside the document, and the quarter turns of a
//! page. The writing half itself (pages, attachments, bookmarks, the save) is `mixdog_pdf::write`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mixdog_fsio::WriteProof;
use mixdog_js::device_paths::is_windows_device_path;
use mixdog_js::{js_to_lowercase, nodepath, to_number, value_to_string};
use mixdog_office_base::values::truthy;
use mixdog_office_base::write_note::WriteNote;
use mixdog_pdf::codec_glue::CodecFilters;
use mixdog_pdf::write::{LoadOptions, PdfDocument, WriteError};
use mixdog_pdf::{Guard, Ref};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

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
    fn pages_come_from_pages_then_page_then_every_page() {
        let document = two_pages();
        let indexes = |operation: Value| -> Vec<usize> { selected_edit_pages(&document, &operation).expect("pages").iter().map(|page| page.index).collect() };
        assert_eq!(indexes(json!({})), [0, 1]);
        assert_eq!(indexes(json!({ "page": 2 })), [1]);
        assert_eq!(indexes(json!({ "pages": [2, 1, 2], "page": 1 })), [1, 0, 1]);
        assert_eq!(indexes(json!({ "pages": [], "page": 2 })), [1]);
        assert_eq!(indexes(json!({ "pages": ["1"] })), [0]);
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
    fn page_spin_is_the_rotation_modulo_a_full_turn() {
        let mut document = two_pages();
        let pages = document.pages();
        assert_eq!(page_spin(&document, pages[0]), 0);
        document.set_rotation(pages[0], -90.0).expect("rotate");
        document.set_rotation(pages[1], 450.0).expect("rotate");
        assert_eq!(page_spin(&document, pages[0]), 270);
        assert_eq!(page_spin(&document, pages[1]), 90);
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

/// The files one call made, each with the digest of what it wrote there.
#[derive(Debug, Default)]
pub struct MadeFiles(Vec<(PathBuf, [u8; 32])>);

impl MadeFiles {
    /// Creates the file `output` with `bytes`; a file that is there already is an error.
    pub fn create<P: WriteProof>(&mut self, proof: &P, output: &Path, bytes: &[u8]) -> Result<(), AnalysisError> {
        write_new(proof, output, bytes)?;
        self.add(output, bytes);
        Ok(())
    }

    fn add(&mut self, output: &Path, bytes: &[u8]) {
        self.0.push((output.to_owned(), Sha256::digest(bytes).into()));
    }

    /// Removes the files again after a failure, so the same call can be made once more. A file that holds something else by
    /// now is somebody else's and stays. What stays is named in a sentence for the end of the failure's message.
    pub fn take_back<P: WriteProof>(&mut self, proof: &P) -> String {
        let mut left = Vec::new();
        for (file, digest) in self.0.drain(..) {
            let outcome = match mixdog_fsio::read(proof, &file) {
                Ok(bytes) if <[u8; 32]>::from(Sha256::digest(&bytes)) == digest => mixdog_fsio::remove_file(proof, &file).map_err(|error| error.to_string()),
                Ok(_) => Err("changed since".to_owned()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error.to_string()),
            };
            if let Err(reason) = outcome {
                left.push(format!("{} ({reason})", file.display()));
            }
        }
        if left.is_empty() { String::new() } else { format!(" Files written before the failure are still there: {}.", left.join(", ")) }
    }
}

/// `writeSibling(path, target, bytes)`: the new file `target` names (beside the document when it is relative). Its folder
/// is made, the write is reported to the call's note before it happens, and the absolute path comes back.
pub fn write_sibling<P: WriteProof>(
    proof: &P,
    note: &dyn WriteNote,
    made: &mut MadeFiles,
    path: &Path,
    target: &str,
    bytes: &[u8],
) -> Result<PathBuf, AnalysisError> {
    let output = resolve_beside(path, target);
    let document = nodepath::resolve_host(&[&path.to_string_lossy()]);
    if js_to_lowercase(&output.to_string_lossy()) == js_to_lowercase(&document) {
        return Err(AnalysisError::plain("output must differ from the document being edited"));
    }
    let io = |error: std::io::Error| AnalysisError::plain(error.to_string());
    if let Some(folder) = output.parent().filter(|folder| !folder.as_os_str().is_empty()) {
        mixdog_fsio::create_dir_all(proof, folder).map_err(io)?;
    }
    note.note_write(&output);
    made.create(proof, &output, bytes)?;
    Ok(output)
}
