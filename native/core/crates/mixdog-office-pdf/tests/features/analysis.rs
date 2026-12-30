//! Reading a written document back: text search with its geometry, and page images asserted by size, not by pixels.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mixdog_fonts::registry::Registry;
use mixdog_fsio::Unlaned;
use mixdog_office_base::write_note::WriteNote;
use mixdog_office_pdf::adapter::{SnapshotOptions, snapshot_pdf};
use mixdog_office_pdf::search::{SearchOptions, find_pdf_text};
use mixdog_office_pdf::writer::create_pdf;
use mixdog_office_pdf::{LayoutOptions, PdfFormView, PdfSource, RenderPagesOptions, RenderedPages, extract_pdf_text_layout, render_pdf_pages};
use mixdog_pdf::embed::FontEnv;
use mixdog_raster::svg::SvgFonts;
use serde_json::{Value, json};

fn scratch(name: &str) -> PathBuf {
    let directory = std::env::temp_dir().join(format!("mixdog-office-pdf-analysis-{}-{name}", std::process::id()));
    mixdog_testkit::create_dir_all(&directory);
    directory
}

fn document(name: &str, blocks: Vec<Value>) -> PathBuf {
    let path = scratch(name).join(format!("{name}.pdf"));
    create_pdf(&Unlaned, &FontEnv::default(), &SvgFonts::none(), &path.to_string_lossy(), &json!({ "blocks": blocks })).expect("written");
    path
}

fn paragraph(text: &str) -> Value {
    json!({ "type": "paragraph", "text": text })
}

fn layout(path: &Path) -> mixdog_office_pdf::PdfLayout {
    extract_pdf_text_layout(&Unlaned, PdfSource::Path(path), &LayoutOptions::default()).expect("a layout")
}

#[test]
fn a_search_finds_text_regardless_of_case_and_reports_its_page_line_and_box() {
    let path =
        document("search", vec![paragraph("Grand total due: 120 USD."), json!({ "type": "pagebreak" }), paragraph("The second page mentions the total once.")]);
    let found = find_pdf_text(&layout(&path), "TOTAL due", &SearchOptions::default()).expect("searched");
    assert_eq!(found.matches.len(), 1);
    let hit = &found.matches[0];
    assert_eq!(hit.page, 1);
    assert_eq!(hit.text.to_lowercase(), "total due");
    assert!(hit.line.contains("Grand total due"), "{}", hit.line);
    assert!(hit.rect.width > 0.0 && hit.rect.height > 0.0);
    let two = find_pdf_text(&layout(&path), "total", &SearchOptions::default()).expect("searched");
    assert_eq!(two.matches.iter().map(|m| m.page).collect::<Vec<_>>(), [1, 2]);
    assert!(!two.truncated);
}

struct Noted(Mutex<Vec<PathBuf>>);

impl WriteNote for Noted {
    fn note_write(&self, path: &Path) {
        self.0.lock().expect("lock").push(path.to_path_buf());
    }
}

fn render(path: &Path, options: RenderPagesOptions) -> (Result<RenderedPages, mixdog_office_pdf::AnalysisError>, Arc<Noted>) {
    let note = Arc::new(Noted(Mutex::new(Vec::new())));
    let lanes = mixdog_rt::testing::tokens();
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
    let note_for_call: Arc<dyn WriteNote> = Arc::clone(&note) as Arc<dyn WriteNote>;
    (runtime.block_on(render_pdf_pages(lanes, Arc::new(Registry::new()), note_for_call, path, options)), note)
}

#[test]
fn a_page_is_drawn_to_the_width_asked_for_in_the_pages_own_proportion_and_written_beside_the_pdf() {
    let path = document("render", vec![paragraph("first"), json!({ "type": "pagebreak" }), paragraph("second")]);
    let (rendered, note) = render(&path, RenderPagesOptions { max_width: 300.0, ..RenderPagesOptions::default() });
    let rendered = rendered.expect("rendered").to_json();
    assert_eq!(rendered["pageCount"], 2);
    let images = rendered["images"].as_array().expect("images");
    assert_eq!(images.len(), 2);
    for (at, image) in images.iter().enumerate() {
        let (width, height) = (image["width"].as_f64().expect("width"), image["height"].as_f64().expect("height"));
        assert!((width - 300.0).abs() <= 1.0, "scaled to the requested width: {width}");
        assert!((height / width - 842.0 / 595.0).abs() < 0.02, "an A4 page keeps its proportion: {width}x{height}");
        assert_eq!(image["page"], at + 1);
    }
    assert_eq!(rendered["visualCoverage"]["total"], 2);
    let stem = path.file_stem().expect("stem").to_string_lossy().into_owned();
    for page in 1..=2 {
        let file = path.with_file_name(format!("{stem}-page-{page}.png"));
        assert!(file.exists(), "{}", file.display());
        assert!(note.0.lock().expect("lock").contains(&file), "the write is reported before it happens");
    }
}

#[test]
fn a_render_writes_over_its_own_earlier_images_and_over_no_other_file() {
    let path = document("render-again", vec![paragraph("first")]);
    let stem = path.file_stem().expect("stem").to_string_lossy().into_owned();
    let (taken, numbered) = (path.with_file_name(format!("{stem}-page-1.png")), path.with_file_name(format!("{stem}-page-1_2.png")));
    mixdog_testkit::write(&taken, b"mine");
    let draw = |width: f64| {
        let (rendered, _) = render(&path, RenderPagesOptions { max_width: width, ..RenderPagesOptions::default() });
        rendered.expect("rendered").to_json()["images"][0]["path"].as_str().map(PathBuf::from).expect("path")
    };
    for width in [300.0, 200.0] {
        assert_eq!(draw(width), numbered);
        let image = mixdog_raster::Image::decode(&mixdog_testkit::read(&numbered)).expect("a png");
        assert!((f64::from(image.width()) - width).abs() <= 1.0, "the file is the last render");
    }
    assert_eq!(mixdog_testkit::read(&taken), b"mine");
}

#[test]
fn a_render_replaces_neither_an_edited_image_nor_a_copy_and_leaves_other_names_of_a_file_alone() {
    let path = document("render-edited", vec![paragraph("first")]);
    let named = |suffix: &str| path.with_file_name(format!("render-edited-page-1{suffix}.png"));
    let draw = |width: f64| {
        let (rendered, _) = render(&path, RenderPagesOptions { max_width: width, ..RenderPagesOptions::default() });
        rendered.expect("rendered").to_json()["images"][0]["path"].as_str().map(PathBuf::from).expect("path")
    };
    assert_eq!(draw(300.0), named(""));
    let mut edited = mixdog_testkit::read(named(""));
    *edited.last_mut().expect("a byte") ^= 1;
    mixdog_testkit::write(named(""), &edited);
    assert_eq!(draw(300.0), named("_2"));
    assert_eq!(mixdog_testkit::read(named("")), edited);

    let copy = mixdog_testkit::read(named("_2"));
    mixdog_testkit::write(named(""), &copy);
    assert_eq!(draw(200.0), named("_2"), "a copy of an image under another name is the user's");
    assert_eq!(mixdog_testkit::read(named("")), copy);

    let linked = mixdog_testkit::read(named("_2"));
    std::fs::hard_link(named("_2"), named("-linked")).expect("linked");
    assert_eq!(draw(300.0), named("_2"));
    assert_eq!(mixdog_testkit::read(named("-linked")), linked);

    #[cfg(unix)]
    {
        std::fs::rename(named("_2"), named("-real")).expect("moved");
        let real = mixdog_testkit::read(named("-real"));
        std::os::unix::fs::symlink(named("-real"), named("_2")).expect("linked");
        assert_eq!(draw(200.0), named("_3"));
        assert_eq!(mixdog_testkit::read(named("-real")), real);
    }
}

#[test]
fn an_image_name_the_file_system_refuses_is_an_error() {
    let source = document("render-long", vec![paragraph("first")]);
    let path = source.with_file_name(format!("{}.pdf", "n".repeat(248)));
    mixdog_testkit::write(&path, &mixdog_testkit::read(&source));
    let (rendered, _) = render(&path, RenderPagesOptions::default());
    assert!(rendered.is_err());
}

#[test]
fn a_snapshot_reads_a_window_of_pages_with_their_text_and_offers_the_next_one() {
    let path = document(
        "snapshot",
        vec![paragraph("First page."), json!({ "type": "pagebreak" }), paragraph("Second page."), json!({ "type": "pagebreak" }), paragraph("Third page.")],
    );
    let options = SnapshotOptions::from_json(&json!({ "paged": true, "limit": 2 }));
    let snapshot = snapshot_pdf(&Unlaned, &path, &options, &PdfFormView).expect("a snapshot");
    assert_eq!(snapshot["pageCount"], json!(3));
    assert_eq!(snapshot["pages"].as_array().map(Vec::len), Some(2));
    assert!(snapshot["pages"][1]["text"].as_str().expect("text").contains("Second page."));
    assert!(snapshot["pages"][0]["width"].is_number());
    assert_eq!(snapshot["pagination"]["returned"], json!(2));
    assert_eq!(snapshot["pagination"]["total"], json!(3));
    assert_eq!(snapshot["pagination"]["nextOffset"], json!(2));
    assert_eq!(snapshot["encrypted"], json!(false));
    assert_eq!(snapshot["ocrRequired"], json!(false));
    let named = SnapshotOptions::from_json(&json!({ "paged": true, "pages": [3] }));
    let third = snapshot_pdf(&Unlaned, &path, &named, &PdfFormView).expect("a snapshot");
    assert_eq!(third["pages"][0]["index"], json!(3));
    assert_eq!(third["pagination"]["nextOffset"], Value::Null);
}
