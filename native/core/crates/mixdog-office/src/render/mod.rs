//! The render action of the office engine (`render` of `core/office-actions-render.mjs` and what it calls): a session's document
//! exported to a PDF, drawn as page images and handed back with the review token that names those pixels.
//!
//! - [`preview`]: the export and the page images, the whole-result cache and the page-by-page reuse of a deck
//!   (`core/office-render-preview.mjs`).
//! - [`page_cache`]: the per-slide signatures that say which pages of a deck can be taken from the render before
//!   (`core/pptx-page-cache.mjs`).
//! - [`output`]: the name the PDF takes when a file is there already.
//! - [`toc_pages`]: the page numbers of a Word contents field, read from the rendered layout (`core/docx-toc-pages.mjs`).
//!
//! What touches the machine (the files, LibreOffice, Microsoft Office, the page rasteriser) is a [`RenderEngine`]; [`SystemRender`]
//! is the one a process uses, and a test supplies its own. The functions are async only for those calls and, like the snapshot,
//! their futures are driven by the caller.

mod output;
pub mod page_cache;
pub mod preview;
pub mod toc_pages;

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use mixdog_fonts::registry::Registry;
use mixdog_fsio::WriteProof;
use mixdog_js::{json_number, to_number, value_to_string};
use mixdog_office_author::review_artifacts::{Receipts, ReviewSession, pptx_review_artifacts};
use mixdog_office_base::values::truthy;
use mixdog_office_base::working_copy::{build_name, fingerprint, written_during};
use mixdog_office_base::write_note::WriteNote;
use mixdog_office_com::{CallOptions, OfficeCom};
use mixdog_office_pdf::render::{RenderPagesOptions, render_pdf_pages};
use mixdog_ooxml::package::{load_package, save_package};
use mixdog_ooxml::soffice::{RenderFormat, Soffice};
use mixdog_ooxml::text_metrics::TextMeasurer;
use mixdog_ooxml::xlsx::apply_xlsx;
use mixdog_ooxml::xlsx_recalculate::recalculate_portable_workbook;
use mixdog_rt::{CancellationToken, InLane, LaneToken, LaneTokens};
use serde_json::{Map, Value, json};

use self::page_cache::{PageSignature, pptx_page_signatures};
use self::preview::{PreviewOptions, Rewritten, View, render_office_preview};
use self::toc_pages::number_docx_table_of_contents;
use crate::session::registry::lock;
use crate::session::working_copy::{holds_own_file, note_own_write};
use crate::session::{Backend, RecalculationCache, SessionHandle};
use crate::transactions::unique_token;

pub use self::preview::{cached_office_preview, default_render_output_in};

/// What Microsoft Office may take to render a document (`timeoutMs: 300_000` of the render call).
const OFFICE_RENDER_TIMEOUT: Duration = Duration::from_millis(300_000);

/// What a render needs of the machine.
pub trait RenderEngine {
    /// The call's write ledger: told of a file before it is written, so the turn review can capture its prior state.
    fn note(&self) -> &dyn WriteNote;
    /// The faces the page numbers and the contact sheet are set in.
    fn fonts(&self) -> &Registry;
    fn exists(&self, path: &Path) -> impl Future<Output = bool>;
    /// `mkdir(dir, { recursive: true })`.
    fn make_directory(&self, directory: &Path) -> impl Future<Output = Result<(), String>>;
    /// `pptxPageSignatures(path)`.
    fn page_signatures(&self, target: &Path) -> impl Future<Output = Result<Vec<PageSignature>, String>>;
    /// The file the PDF of `session` is written to when `asked` is wanted: a file there that is not this render's own is not written
    /// over, and the PDF takes the next free name.
    fn render_target(&self, session: &View, asked: &Path) -> impl Future<Output = Result<PathBuf, String>>;
    /// `exportDocument(session, output)`: the whole document as a PDF where `asked` is wanted ([`RenderEngine::render_target`]; a PDF
    /// is copied, Microsoft Office renders its own documents, LibreOffice the portable ones; a portable Word document is drawn twice
    /// so its contents field learns its page numbers from the PDF layout). Answers the file written: another program may have taken
    /// the name since.
    fn export_document(&self, session: &View, asked: &Path) -> impl Future<Output = Result<PathBuf, String>>;
    /// `renderPdfPages(output, { pages, maxWidth, signal })`: `{ pageCount, images, visualCoverage }` as Node returns it.
    fn rasterize(&self, output: &Path, pages: Option<&[f64]>, max_width: f64, cancel: Option<CancellationToken>)
    -> impl Future<Output = Result<Value, String>>;
    /// `recalculatePortableWorkbook(path, { force, signal })`.
    fn recalculate_workbook(&self, target: &Path, force: bool, cancel: Option<CancellationToken>) -> impl Future<Output = Result<Value, String>>;
    /// `applyPortableOoxmlBatch(path, 'xlsx', operations)`: the operations applied to the workbook and the package saved.
    fn refit_columns(&self, target: &Path, operations: &[Value]) -> impl Future<Output = Result<Vec<Value>, String>>;
}

/// `recalculateForReview(session, signal)`: a portable workbook is calculated before it is read or drawn, so the pixels show the
/// values the file holds and finalize's own recalculation finds nothing to change, so the review token the caller brings back is
/// still the current one. A recalculation can change the file without a batch: the pre-recalculation pixels are never
/// acknowledged, and a successfully calculated version is never recalculated again. A session that reads the user's own file
/// writes nothing into it: its pages are drawn from a calculated copy ([`RenderEngine::export_document`]).
pub async fn recalculate_for_review<E: RenderEngine>(engine: &E, handle: &SessionHandle) -> Result<Option<Value>, String> {
    let (target, version, cancel) = {
        let session = lock(handle);
        if session.backend != Backend::MixdogOoxml || session.format != "xlsx" || session.reads_source {
            return Ok(None);
        }
        if let Some(cache) = session.caches.recalculation.as_ref().filter(|cache| cache.version == session.snapshot_version) {
            return Ok(Some(cache.result.clone()));
        }
        (session.target.clone(), session.snapshot_version, session.active_signal.clone())
    };
    let mut result = engine.recalculate_workbook(Path::new(&target), version > 0, cancel).await?;
    let flag = |name: &str| result.get(name).is_some_and(truthy);
    if flag("recalculated") {
        repeat_column_fit(engine, handle, &target, &mut result).await;
        let mut session = lock(handle);
        session.wrote_document = true;
        session.caches.render = None;
        session.design_state.rendered_version = Value::Null;
        session.design_state.review_token = Some(Value::String(String::new()));
    }
    if !result.get("needed").is_some_and(truthy) || result.get("recalculated").is_some_and(truthy) {
        lock(handle).caches.recalculation = Some(RecalculationCache { version, result: result.clone() });
    }
    Ok(Some(result))
}

/// A width measured before the values existed fits an empty cell, so the computed column renders as ###: the fit the caller
/// already asked for is repeated now that the numbers are there, and its outcome joins the recalculation's result.
async fn repeat_column_fit<E: RenderEngine>(engine: &E, handle: &SessionHandle, target: &str, result: &mut Value) {
    let ranges = lock(handle).authored.autofit_ranges.clone();
    if ranges.is_empty() {
        return;
    }
    let operations: Vec<Value> = ranges
        .iter()
        .map(|entry| {
            let mut operation = Map::new();
            operation.insert("op".to_owned(), Value::String("autofit_range".to_owned()));
            if let Value::Object(fields) = entry {
                operation.extend(fields.clone());
            }
            Value::Object(operation)
        })
        .collect();
    let outcome = engine.refit_columns(Path::new(target), &operations).await;
    if let Some(fields) = result.as_object_mut() {
        match outcome {
            Ok(refit) => {
                let columns: f64 = refit.iter().map(|entry| entry.get("columns").filter(|columns| truthy(columns)).map_or(0.0, to_number)).sum();
                fields.insert("refittedColumns".to_owned(), json_number(columns));
            }
            Err(error) => {
                fields.insert("refitError".to_owned(), Value::String(error));
            }
        }
    }
}

/// `render(session, args, cwd)`: the workbook calculated, the document drawn, and for a deck (or a PDF of designed pages) the
/// receipt and the contact sheet beside the pages, so a standalone render reads as the author call does. `proof` writes the
/// sheet; `receipts` are the engine's receipt functions.
pub async fn render<E: RenderEngine, P: WriteProof>(
    engine: &E,
    proof: &P,
    handle: &SessionHandle,
    args: &Value,
    cwd: &Path,
    receipts: &dyn Receipts,
) -> Result<Value, String> {
    let own_file = holds_own_file(proof, handle);
    let recalculated = recalculate_for_review(engine, handle).await?;
    if own_file && recalculated.is_some_and(|result| result.get("recalculated").is_some_and(truthy)) {
        note_own_write(proof, handle);
    }
    let preview = render_office_preview(engine, handle, args, cwd, PreviewOptions::default()).await?;
    let (reviewed, session) = {
        let session = lock(handle);
        (
            session.format == "pptx" || session.authored.frame,
            ReviewSession {
                authored_frame: session.authored.frame,
                frame_receipt: session.authored.frame_receipt.clone(),
                authored: session.authored.authored,
            },
        )
    };
    // A PDF of designed pages is reviewed as the deck it was measured as: receipt and contact sheet.
    if reviewed { Ok(pptx_review_artifacts(proof, engine.fonts(), engine.note(), &session, receipts, &preview)) } else { Ok(preview) }
}

/// Whether the Office host wrote the document for the render it answers, or why it drew nothing.
fn host_rendered(answer: &Value) -> Result<bool, String> {
    if !answer.get("ok").is_some_and(truthy) {
        return Err(answer.get("error").filter(|error| truthy(error)).map_or_else(|| "Microsoft Office render failed".to_owned(), value_to_string));
    }
    Ok(answer.get("wroteDocument").is_some_and(truthy))
}

/// Runs `work` on `lane` and waits for its answer.
pub(crate) async fn lane_job<L, R, F>(lane: L, work: F) -> Result<R, String>
where
    L: LaneToken,
    R: Send + 'static,
    F: FnOnce(&InLane<L>) -> R + Send + 'static,
{
    mixdog_office_base::lanes::lane_job(lane, &CancellationToken::new(), work).await
}

/// Raises a flag when a token is cancelled, for a blocking engine that reads a flag; the watcher ends with the guard.
struct CancelFlag {
    flag: Arc<AtomicBool>,
    watcher: tokio::task::JoinHandle<()>,
}

impl CancelFlag {
    fn follow(cancel: &CancellationToken) -> Self {
        let flag = Arc::new(AtomicBool::new(cancel.is_cancelled()));
        let (raised, token) = (Arc::clone(&flag), cancel.clone());
        let watcher = tokio::spawn(async move {
            token.cancelled().await;
            raised.store(true, Ordering::SeqCst);
        });
        Self { flag, watcher }
    }
}

impl Drop for CancelFlag {
    fn drop(&mut self) {
        self.watcher.abort();
    }
}

/// The engine of a process: files on the lanes, LibreOffice through the driver of `mixdog-ooxml`, Microsoft Office through COM and
/// the pages drawn by `mixdog-office-pdf`.
pub struct SystemRender {
    lanes: LaneTokens,
    office: OfficeCom,
    soffice: &'static Soffice,
    fonts: Arc<Registry>,
    note: Arc<dyn WriteNote>,
}

impl SystemRender {
    pub fn new(lanes: LaneTokens, office: OfficeCom, fonts: Arc<Registry>, note: Arc<dyn WriteNote>) -> Self {
        Self { lanes, office, soffice: Soffice::process(), fonts, note }
    }

    /// Draws a document its session only reads: what a drawing writes into the file (the values of a workbook, the page numbers of a
    /// contents field) goes into a private copy.
    async fn draw_unedited(&self, session: &View, output: &Path) -> Result<(), String> {
        let target = PathBuf::from(&session.target);
        let scratch = std::env::temp_dir().join(format!("mixdog-office-read-{}", unique_token()));
        // The copy keeps the name: a page header may print it.
        let copy = scratch.join(target.file_name().unwrap_or_default());
        let (folder, from, to) = (scratch.clone(), target, copy.clone());
        let copied: Result<(), String> = lane_job(self.lanes.durability_io, move |lane| {
            mixdog_fsio::create_dir(lane, &folder).and_then(|()| mixdog_fsio::copy(lane, &from, &to)).map(drop).map_err(|error| error.to_string())
        })
        .await?;
        let drawn = async {
            copied?;
            if session.format == "xlsx" {
                self.recalculate_workbook(&copy, false, session.cancel.clone()).await?;
            }
            self.draw_portable(&copy, output, session.format == "docx", &Mutex::default()).await
        }
        .await;
        let _ = lane_job(self.lanes.durability_io, move |lane| mixdog_fsio::remove_dir_all(lane, &scratch)).await;
        drawn
    }

    /// Draws the document of a session, any but a PDF, as the PDF `output`.
    async fn draw(&self, session: &View, target: &Path, output: &Path) -> Result<(), String> {
        if session.backend == Backend::MicrosoftOfficeCom {
            let request = json!({
                "action": "render",
                "session": session.id,
                "format": session.format,
                "mode": session.mode.as_str(),
                "path": session.target,
                "output": output.to_string_lossy(),
            });
            let options = CallOptions { timeout: OFFICE_RENDER_TIMEOUT, cancel: session.cancel.clone().unwrap_or_default() };
            let answer = self.office.call(&request, options).await.value;
            if host_rendered(&answer)? {
                session.office_wrote.store(true, Ordering::Relaxed);
            }
            return Ok(());
        }
        if session.reads_source {
            return self.draw_unedited(session, output).await;
        }
        self.draw_portable(target, output, session.format == "docx", &session.rewritten).await
    }

    /// The PDF `drawn` of the document at its place for `asked` ([`output::land_render`]).
    async fn land_render(&self, document: &Path, drawn: &Path, asked: &Path) -> Result<PathBuf, String> {
        let (note, document, drawn, asked) = (Arc::clone(&self.note), document.to_path_buf(), drawn.to_path_buf(), asked.to_path_buf());
        lane_job(self.lanes.durability_io, move |lane| {
            let bytes = mixdog_fsio::read(lane, &drawn).map_err(|error| error.to_string())?;
            output::land_render(lane, note.as_ref(), &document, &bytes, &asked)
        })
        .await?
    }

    async fn draw_portable(&self, target: &Path, output: &Path, docx: bool, rewritten: &Mutex<Option<Rewritten>>) -> Result<(), String> {
        let soffice = self.soffice;
        let (source, destination) = (target.to_path_buf(), output.to_path_buf());
        lane_job(self.lanes.maintenance_io, move |lane| soffice.render(lane, &source, &destination, RenderFormat::Pdf, None).map(|_| ())).await??;
        if !docx {
            return Ok(());
        }
        // The contents field learns its page numbers from this layout; a changed cache is drawn once more.
        let note = Arc::clone(&self.note);
        let (source, layout) = (target.to_path_buf(), output.to_path_buf());
        let (numbered, wrote) = lane_job(self.lanes.maintenance_io, move |lane| {
            let before = fingerprint(lane, &source);
            let (numbered, after) = written_during(&source, || number_docx_table_of_contents(lane, note.as_ref(), &source, &layout));
            (numbered, after.map(|after| Rewritten { before, after }))
        })
        .await?;
        *rewritten.lock().unwrap_or_else(PoisonError::into_inner) = wrote;
        if numbered? {
            let (source, destination) = (target.to_path_buf(), output.to_path_buf());
            lane_job(self.lanes.maintenance_io, move |lane| soffice.render(lane, &source, &destination, RenderFormat::Pdf, None).map(|_| ())).await??;
        }
        Ok(())
    }
}

impl RenderEngine for SystemRender {
    fn note(&self) -> &dyn WriteNote {
        self.note.as_ref()
    }

    fn fonts(&self) -> &Registry {
        &self.fonts
    }

    async fn exists(&self, path: &Path) -> bool {
        let path = path.to_path_buf();
        lane_job(self.lanes.interactive_io, move |lane| mixdog_fsio::exists(lane, &path).unwrap_or(false)).await.unwrap_or(false)
    }

    async fn make_directory(&self, directory: &Path) -> Result<(), String> {
        let directory = directory.to_path_buf();
        lane_job(self.lanes.durability_io, move |lane| mixdog_fsio::create_dir_all(lane, &directory).map_err(|error| error.to_string())).await?
    }

    async fn page_signatures(&self, target: &Path) -> Result<Vec<PageSignature>, String> {
        let target = target.to_path_buf();
        lane_job(self.lanes.maintenance_io, move |lane| pptx_page_signatures(lane, &target)).await?
    }

    async fn render_target(&self, session: &View, asked: &Path) -> Result<PathBuf, String> {
        let (document, asked) = (PathBuf::from(&session.target), asked.to_path_buf());
        lane_job(self.lanes.maintenance_io, move |lane| output::render_target(lane, &document, &asked)).await?
    }

    async fn export_document(&self, session: &View, asked: &Path) -> Result<PathBuf, String> {
        let target = PathBuf::from(&session.target);
        if session.format == "pdf" {
            return self.land_render(&target, &target, asked).await;
        }
        // Drawn beside its place first: a drawing that fails or is cut off leaves no half a PDF under the name.
        let drawn = build_name(asked);
        let landed = match self.draw(session, &target, &drawn).await {
            Ok(()) => self.land_render(&target, &drawn, asked).await,
            Err(error) => Err(error),
        };
        let _ = lane_job(self.lanes.durability_io, move |lane| mixdog_fsio::remove_file(lane, &drawn)).await;
        landed
    }

    async fn rasterize(&self, output: &Path, pages: Option<&[f64]>, max_width: f64, cancel: Option<CancellationToken>) -> Result<Value, String> {
        let options = RenderPagesOptions { pages: pages.map(<[f64]>::to_vec), max_width, cancel, ..RenderPagesOptions::default() };
        render_pdf_pages(self.lanes, Arc::clone(&self.fonts), Arc::clone(&self.note), output, options)
            .await
            .map(|rendered| rendered.to_json())
            .map_err(|error| error.to_string())
    }

    async fn recalculate_workbook(&self, target: &Path, force: bool, cancel: Option<CancellationToken>) -> Result<Value, String> {
        let (soffice, note, target) = (self.soffice, Arc::clone(&self.note), target.to_path_buf());
        let follow = cancel.as_ref().map(CancelFlag::follow);
        let flag = follow.as_ref().map(|follow| Arc::clone(&follow.flag));
        let done =
            lane_job(self.lanes.maintenance_io, move |lane| recalculate_portable_workbook(lane, note.as_ref(), soffice, &target, force, flag.as_deref())).await;
        drop(follow);
        done?
    }

    async fn refit_columns(&self, target: &Path, operations: &[Value]) -> Result<Vec<Value>, String> {
        let (note, fonts, target, operations) = (Arc::clone(&self.note), Arc::clone(&self.fonts), target.to_path_buf(), operations.to_vec());
        lane_job(self.lanes.maintenance_io, move |lane| -> Result<Vec<Value>, String> {
            let measurer = TextMeasurer::new(lane, &fonts);
            let mut zip = load_package(lane, &target)?;
            let results = apply_xlsx(lane, &measurer, &mut zip, &operations)?;
            save_package(lane, note.as_ref(), &zip, &target)?;
            Ok(results)
        })
        .await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deck_counts_as_written_only_when_the_host_says_it_saved_it() {
        assert_eq!(host_rendered(&json!({ "ok": true, "output": "a.pdf", "wroteDocument": true })), Ok(true));
        assert_eq!(host_rendered(&json!({ "ok": true, "output": "a.pdf", "wroteDocument": false })), Ok(false));
        assert_eq!(host_rendered(&json!({ "ok": true, "output": "a.pdf" })), Ok(false));
        assert_eq!(host_rendered(&json!({ "ok": false, "error": "busy" })), Err("busy".to_owned()));
    }
}
