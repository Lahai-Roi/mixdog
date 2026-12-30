//! What the operations of a batch write to disk and what they leave alone: the document itself, its neighbours and the
//! folders around it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use mixdog_fsio::Unlaned;
use mixdog_office_base::write_note::NoWriteNote;
use mixdog_office_pdf::ocr::OcrContext;
use mixdog_office_pdf::{ContentOperations, LayoutOptions, PdfSource, apply_batch, extract_pdf_text_layout};
use mixdog_pdf::Guard;
use mixdog_pdf::codec_glue::CodecFilters;
use mixdog_pdf::embed::FontEnv;
use mixdog_pdf::write::{LoadOptions, PdfDocument};
use mixdog_raster::svg::SvgFonts;
use serde_json::{Value, json};

/// A PDF of `objects`, numbered from 1; the first is the catalog.
fn pdf(objects: &[String]) -> Vec<u8> {
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
    for (at, body) in objects.iter().enumerate() {
        table.push_str(&format!("{:010} 00000 n \n", out.len()));
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", at + 1).as_bytes());
    }
    let xref = out.len();
    out.extend_from_slice(format!("{table}trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes());
    out
}

/// Three pages that say `Page one`, `Page two` and `Page three`.
fn three_pages() -> Vec<u8> {
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R] /Count 3 /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];
    objects.extend((7..10).map(|content| format!("<< /Type /Page /Parent 2 0 R /Contents {content} 0 R >>")));
    for word in ["one", "two", "three"] {
        let content = format!("BT /F1 12 Tf 20 100 Td (Page {word}) Tj ET");
        objects.push(format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()));
    }
    pdf(&objects)
}

/// `folder/doc.pdf` with `bytes`; the folder above it goes with the first value.
fn placed(bytes: &[u8]) -> (tempfile::TempDir, PathBuf) {
    let root = tempfile::tempdir().expect("folder");
    let path = root.path().join("folder").join("doc.pdf");
    mixdog_testkit::create_dir_all(path.parent().expect("folder"));
    mixdog_testkit::write(&path, bytes);
    (root, path)
}

fn run_with(path: &Path, operations: &[Value], ocr: Option<OcrContext>) -> Result<Vec<Value>, String> {
    let content = ContentOperations::new(FontEnv::default(), SvgFonts::none(), ocr, None);
    apply_batch(&Unlaned, &NoWriteNote, path, operations, &content).map(|(rows, _)| rows).map_err(|error| error.to_string())
}

fn run(path: &Path, operations: &[Value]) -> Result<Vec<Value>, String> {
    run_with(path, operations, None)
}

fn words(path: &Path) -> String {
    let layout = extract_pdf_text_layout(&Unlaned, PdfSource::Path(path), &LayoutOptions::default()).expect("a layout");
    layout.pages.iter().flat_map(|page| page.items.iter().map(|item| item.text.as_str())).collect::<Vec<_>>().join(" ")
}

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> =
        std::fs::read_dir(folder).expect("listed").map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

/// `doc.pdf` with one attachment whose name inside the document is `name`.
fn with_attachment(name: &str) -> (tempfile::TempDir, PathBuf) {
    let (root, path) = placed(&three_pages());
    let source = root.path().join("source.bin");
    mixdog_testkit::write(&source, b"ATTACHED");
    run(&path, &[json!({ "op": "add_attachment", "path": source.to_string_lossy(), "name": name })]).expect("attached");
    (root, path)
}

#[test]
fn an_attachment_lands_in_the_documents_folder_or_is_refused() {
    let extract = json!({ "op": "extract_attachment", "index": 1 });
    for (name, file) in [("up.txt", "up.txt"), ("inside/up.txt", "inside/up.txt"), (".", "attachment-1")] {
        let (root, path) = with_attachment(name);
        let folder = path.parent().expect("folder");
        run(&path, std::slice::from_ref(&extract)).unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(mixdog_testkit::read(folder.join(file)), b"ATTACHED", "{name}");
        assert_eq!(names(folder).len(), 2, "{name}");
        assert_eq!(names(root.path()), ["folder", "source.bin"], "{name}");
    }
    let mut outside = vec!["../up.txt", "/abs.txt", ".."];
    if cfg!(windows) {
        outside.extend(["..\\..\\up.txt", "C:\\temp\\abs.txt"]);
    }
    for name in outside {
        let (root, path) = with_attachment(name);
        let refused = run(&path, std::slice::from_ref(&extract)).unwrap_err();
        assert!(refused.contains("is outside the document's folder"), "{name}: {refused}");
        assert_eq!(names(path.parent().expect("folder")), ["doc.pdf"], "{name}");
        assert_eq!(names(root.path()), ["folder", "source.bin"], "{name}");
    }
}

#[test]
fn an_attachment_replaces_neither_the_document_nor_a_file_that_is_there() {
    let (_root, path) = with_attachment("doc.pdf");
    let before = mixdog_testkit::read(&path);
    assert!(run(&path, &[json!({ "op": "extract_attachment", "index": 1 })]).is_err());
    assert!(mixdog_testkit::read(&path) == before);

    let (_root, path) = with_attachment("notes.txt");
    let mine = path.with_file_name("notes.txt");
    mixdog_testkit::write(&mine, b"mine");
    let refused = run(&path, &[json!({ "op": "extract_attachment", "index": 1 })]).unwrap_err();
    assert!(refused.starts_with("output already exists and is not written over: "), "{refused}");
    assert_eq!(mixdog_testkit::read(&mine), b"mine");
}

#[test]
fn extracted_and_split_pages_replace_no_file() {
    let (_root, path) = placed(&three_pages());
    let mine = path.with_file_name("part.pdf");
    mixdog_testkit::write(&mine, b"mine");
    assert!(run(&path, &[json!({ "op": "extract_pages", "pages": [1], "output": "part.pdf" })]).is_err());
    assert_eq!(mixdog_testkit::read(&mine), b"mine");
    let third = path.with_file_name("doc-003.pdf");
    mixdog_testkit::write(&third, b"mine");
    assert!(run(&path, &[json!({ "op": "split_pages" })]).is_err());
    assert_eq!(mixdog_testkit::read(&third), b"mine");
    assert_eq!(names(path.parent().expect("folder")), ["doc-003.pdf", "doc.pdf", "part.pdf"], "the parts written before the refusal are gone");
}

#[test]
fn groups_of_a_split_with_the_same_pages_have_a_file_each() {
    let (_root, path) = placed(&three_pages());
    let rows = run(&path, &[json!({ "op": "split_pages", "pages": [1, 1] })]).expect("split");
    assert_eq!(rows[0]["count"], 2);
    assert_eq!(names(path.parent().expect("folder")), ["doc-001.pdf", "doc-001-2.pdf", "doc.pdf"]);
}

#[test]
fn a_page_named_twice_is_deleted_once() {
    let (_root, path) = placed(&three_pages());
    let rows = run(&path, &[json!({ "op": "delete_pages", "pages": [2, 2] })]).expect("deleted");
    assert_eq!(rows[0]["pageCount"], 2);
    let left = words(&path);
    assert!(left.contains("one") && left.contains("three") && !left.contains("two"), "{left}");
}

#[test]
fn a_batch_keeps_the_text_layer_an_ocr_pass_wrote() {
    let blank = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"];
    let (root, path) = placed(&pdf(&blank.map(str::to_owned)));
    let rows = run_with(&path, &[json!({ "op": "ocr_pages" })], Some(super::ocr::scripted_context(root.path().join("data")))).expect("recognised");
    assert_eq!(rows.len(), 1);
    assert!(words(&path).contains("Hello"), "the saved file has the recognised words");
}

#[test]
fn a_signature_field_nobody_signed_does_not_stop_a_flattening() {
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R 5 0 R] /DR << /Font << /Helv 6 0 R >> >> /DA (/Helv 12 Tf 0 g) >> >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R 5 0 R] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Sig /T (sign) /P 3 0 R /Rect [10 10 90 40] /F 4 >>",
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (who) /V (Ada) /DA (/Helv 12 Tf 0 g) /P 3 0 R /Rect [10 100 190 120] /F 4 >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let (_root, path) = placed(&pdf(&objects.map(str::to_owned)));
    run(&path, &[json!({ "op": "flatten_form" })]).expect("flattened");
    assert!(words(&path).contains("Ada"));
    let options = LoadOptions { ignore_encryption: false, filters: Arc::new(CodecFilters), guard: Guard::unbounded() };
    let document = PdfDocument::load(mixdog_testkit::read(&path), &options).expect("loads");
    assert!(document.form_fields().is_empty());
    assert!(document.page_annotations(document.pages()[0]).is_empty(), "no field is left on the page");
}

/// A signed document: `signature` are the entries of the signature field that say where it shows.
fn signed(signature: &str) -> (tempfile::TempDir, PathBuf) {
    placed(&pdf(&[
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>".to_owned(),
        format!("<< /Type /Annot /Subtype /Widget /FT /Sig /T (approval) /V 5 0 R /P 3 0 R /F 4 {signature} >>"),
        "<< /Type /Sig /Filter /Adobe.PPKLite /Contents <00> >>".to_owned(),
        "<< /Type /XObject /Subtype /Form /BBox [0 0 80 30] /Length 0 >>\nstream\n\nendstream".to_owned(),
    ]))
}

#[test]
fn a_signature_that_shows_nothing_stops_a_flattening() {
    for signature in ["/Rect [10 10 90 40]", "/Rect [0 0 0 0]", "/Rect [0 0 0 0] /AP << /N 6 0 R >>"] {
        let (_root, path) = signed(signature);
        let before = mixdog_testkit::read(&path);
        let refused = run(&path, &[json!({ "op": "flatten_form" })]).unwrap_err();
        assert!(refused.contains("signature approval"), "{refused}");
        assert!(mixdog_testkit::read(&path) == before);
    }
    let (_root, path) = signed("/Rect [10 10 90 40] /AP << /N 6 0 R >>");
    run(&path, &[json!({ "op": "flatten_form" })]).expect("a signature that shows stays as its picture");
}

#[test]
fn a_removal_says_that_images_may_be_left_when_a_page_cannot_be_read() {
    let document = |content: &str| {
        placed(&pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] /Resources << /XObject << /Im 7 0 R >> >> >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_owned(),
            content.to_owned(),
            "<< /Length 6 >>\nstream\n/Im Do\nendstream".to_owned(),
            "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\nx\nendstream".to_owned(),
        ]))
    };
    let delete = json!({ "op": "delete_pages", "pages": [2] });
    let part = json!({ "op": "extract_pages", "pages": [1], "output": "part.pdf" });
    for operation in [delete, part] {
        let (_root, path) = document("<< /Filter /FlateDecode /Length 7 >>\nstream\ngarbage\nendstream");
        let rows = run(&path, std::slice::from_ref(&operation)).expect("done");
        assert!(rows[0]["warning"].as_str().is_some_and(|warning| warning.contains("1 image(s)")), "{}", rows[0]);
        let (_root, path) = document("<< /Length 0 >>\nstream\n\nendstream");
        assert!(run(&path, &[operation]).expect("done")[0].get("warning").is_none());
    }
}

#[test]
fn a_batch_replaces_the_document_whole() {
    let (root, path) = placed(&three_pages());
    // Writing into the file would change it under its other name, too.
    let linked = root.path().join("linked.pdf");
    std::fs::hard_link(&path, &linked).expect("linked");
    run(&path, &[json!({ "op": "delete_pages", "pages": [2] })]).expect("deleted");
    assert!(mixdog_testkit::read(&linked) == three_pages());
    assert!(!words(&path).contains("two"));
    assert_eq!(names(path.parent().expect("folder")), ["doc.pdf"]);
}
