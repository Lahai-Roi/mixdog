//! Session lifecycle actions: save, close, and finalize, the gated pipeline recalculate, review, hold checks, save, validate, close
//! (`core/office-actions-lifecycle.mjs`; each stage is in [`super::finalize`]).

use std::io::ErrorKind;
use std::path::Path;
use std::time::Instant;

use mixdog_fsio::WriteProof;
use mixdog_js::js_to_lowercase;
use mixdog_office_base::formats::document_format;
use mixdog_office_base::values::{sha256, truthy};
use mixdog_office_base::working_copy::{Replace, build_name, fingerprint, land};
use mixdog_office_base::write_note::NoWriteNote;
use mixdog_ooxml::package::load_package;
use mixdog_ooxml::soffice::awaits_calculation;
use mixdog_rt::CancellationToken;
use serde_json::{Map, Value, json};

use super::finalize::StepMetrics;
use super::finalize::holds::{HoldContext, finalize_hold, review_hold};
use super::finalize::review_stage::briefed_document;
use super::finalize::session_save::{close_session, failure, save_session};
use super::{Host, Machine};
use crate::batch::BatchHost;
use crate::hwp;
use crate::render::{RenderEngine, recalculate_for_review};
use crate::session::open::{SessionCloser, free_output};
use crate::session::registry::lock;
use crate::session::working_copy::{
    assert_document_output, dirname, exists, full_path, holds_own_file, materialize_working_copy, note_own_write, output_exists, remember_edit,
    settle_on_output,
};
use crate::session::{Backend, SessionHandle, document_session_key};
use crate::transactions::TransactionError;

fn js_extension(extension: &std::ffi::OsStr) -> String {
    js_to_lowercase(&extension.to_string_lossy())
}
impl<P: WriteProof, H: Host, C: SessionCloser, R: RenderEngine, B: BatchHost> Machine<'_, P, H, C, R, B> {
    /// `save(session)`.
    /// With `output`, the saved document is also written there. A working copy nobody asked for then goes, and the session goes on from
    /// `output` ([`settle_on_output`]); else it stays on its own file. A file that is there is replaced only with `overwrite:true`, when
    /// it still is the copy this session saved there before, or when it is the Hangul document the session was opened from, unchanged.
    pub async fn save(&self, handle: &SessionHandle, args: &Value, signal: Option<&CancellationToken>) -> Result<Value, TransactionError> {
        let (lane, env) = (self.design().lane, self.environment());
        let own_file = holds_own_file(lane, handle);
        let mut saved = save_session(self.host(), handle).await?;
        if own_file {
            note_own_write(lane, handle);
        }
        remember_edit(lane, env, handle);
        let output = args.get("output").and_then(Value::as_str).map(mixdog_js::js_trim).filter(|output| !output.is_empty());
        let Some(output) = output else {
            // The caller asked for the copy itself: it stays, edited or not.
            lock(handle).working_copy_created = false;
            return Ok(saved);
        };
        let output = &full_path(output, self.author.env.cwd)?;
        let (source, target, hangul) = {
            let session = lock(handle);
            (session.source.clone(), session.target.clone(), session.format == "hwp")
        };
        if !hangul && document_format(output) == Ok("hwp") {
            return Err(hwp::NO_CREATE.into());
        }
        let path = Path::new(output);
        let there = exists(lane, &assert_document_output(lane, output.to_owned(), &target)?);
        let key = document_session_key(env, output);
        let same_file = key == document_session_key(env, &target);
        let overwrite = args.get("overwrite") == Some(&Value::Bool(true));
        let held = fingerprint(lane, path);
        let saved_there = lock(handle).saved_copies.get(&key).cloned();
        if hangul && (same_file || !overwrite) {
            let known = lock(handle).known_files.clone();
            known.assert_unchanged(lane, path)?;
        }
        let mut settled = false;
        if same_file {
            // The session's own file was just saved; there is no copy to make of it onto itself.
            if !hangul && lock(handle).reads_source && saved_there.is_some() && saved_there != held {
                return Err(format!(
                    "{output} was changed by another program since this session saved it there, and the session has no other copy that overwrite:true could put in its place: open {output} again to go on from it as it is now"
                )
                .into());
            }
        } else {
            let own = if hangul && key == document_session_key(env, &source) { held.clone() } else { saved_there.filter(|copy| held.as_ref() == Some(copy)) };
            let replace = match own {
                _ if !there => Replace::Nothing,
                _ if overwrite => Replace::Any,
                Some(copy) => Replace::Own(copy),
                None => return Err(output_exists(output).into()),
            };
            let (copy, lost) = self.save_copy(handle, path, &replace, signal).await?;
            // The output holds all the copy does.
            let whole = lost.is_empty() && (hangul || path.extension().map(js_extension) == Path::new(&target).extension().map(js_extension));
            if !lost.is_empty()
                && let Some(fields) = saved.as_object_mut()
            {
                fields.insert("lost".to_owned(), json!(lost));
            }
            settled = whole && fingerprint(lane, path).as_ref() == Some(&copy) && settle_on_output(lane, self.note(), env, self.registry(), handle, output);
            lock(handle).saved_copies.insert(key, copy);
        }
        if let Some(fields) = saved.as_object_mut() {
            if settled {
                fields.insert("path".to_owned(), Value::String(output.clone()));
            }
            fields.insert("output".to_owned(), Value::String(output.clone()));
        }
        Ok(saved)
    }

    /// Writes the document of the session as the file `path`, over one there as `replace` allows. Answers the fingerprint of what was
    /// written, and what the format of that name could not take of a Hangul document.
    async fn save_copy(
        &self,
        handle: &SessionHandle,
        path: &Path,
        replace: &Replace,
        signal: Option<&CancellationToken>,
    ) -> Result<(String, Vec<String>), TransactionError> {
        let lane = self.design().lane;
        let (id, format, mode, target, microsoft_office) = {
            let session = lock(handle);
            (session.id.clone(), session.format.clone(), session.mode.as_str(), session.target.clone(), session.is_microsoft_office())
        };
        let output = path.to_string_lossy();
        mixdog_fsio::create_dir_all(lane, dirname(&output)).map_err(|error| error.to_string())?;
        free_output(self.registry(), self.environment(), &output)?;
        let built = build_name(path);
        let filled = if format == "hwp" {
            hwp::save_as(lane, &NoWriteNote, &mut hwp::KnownFiles::default(), Path::new(&target), &built)
        } else if microsoft_office {
            let request = json!({ "action": "save_copy", "session": id, "format": format, "mode": mode, "path": target, "output": built.to_string_lossy() });
            let answer = self.host().call(&request, signal, Some(std::time::Duration::from_millis(120_000))).await;
            if answer.get("ok").is_some_and(truthy) { Ok(Vec::new()) } else { Err(failure(&answer, "Microsoft Office save-copy failed")) }
        } else {
            mixdog_fsio::copy(lane, &target, &built).map(|_| Vec::new()).map_err(|error| error.to_string())
        };
        let landed = filled.and_then(|lost| {
            let bytes = mixdog_fsio::read(lane, &built).map_err(|error| error.to_string())?;
            self.note().note_write(path);
            let earlier = land(lane, &built, path, replace).map_err(|error| {
                if error.kind() == ErrorKind::AlreadyExists && *replace != Replace::Any { output_exists(&output) } else { error.to_string() }
            })?;
            Ok((earlier, bytes, lost))
        });
        match landed {
            Ok((earlier, bytes, lost)) => {
                if let Some(earlier) = earlier {
                    earlier.let_go(lane);
                }
                if format == "hwp" {
                    lock(handle).known_files.learn(path, &bytes);
                }
                Ok((sha256(bytes), lost))
            }
            Err(error) => {
                let _ = mixdog_fsio::remove_file(lane, &built);
                Err(error.into())
            }
        }
    }

    /// `closeSession(session, { save, signal })`: the session closed and forgotten.
    pub async fn close(&self, handle: &SessionHandle, save: bool, signal: Option<&CancellationToken>) -> Result<Value, TransactionError> {
        let closed = close_session(self.design().lane, self.host(), self.registry(), self.environment(), handle, save, !save, signal).await?;
        self.forget(handle);
        Ok(closed)
    }

    /// The values finalize computes are written into the workbook: a session that only read it takes its working copy first.
    fn copy_before_calculating(&self, handle: &SessionHandle) -> Result<(), String> {
        let target = {
            let session = lock(handle);
            if !session.reads_source || session.backend != Backend::MixdogOoxml || session.format != "xlsx" {
                return Ok(());
            }
            session.target.clone()
        };
        if awaits_calculation(&load_package(self.design().lane, Path::new(&target))?) {
            materialize_working_copy(self.design().lane, self.note(), self.environment(), self.registry(), handle)?;
        }
        Ok(())
    }

    /// The workbook calculated for the review ([`recalculate_for_review`]); the values it then holds are the session's own.
    pub(crate) async fn recalculate(&self, handle: &SessionHandle) -> Result<Option<Value>, String> {
        let own_file = holds_own_file(self.design().lane, handle);
        let recalculated = recalculate_for_review(self.engine(), handle).await?;
        if own_file && recalculated.as_ref().is_some_and(|result| result.get("recalculated").is_some_and(truthy)) {
            note_own_write(self.design().lane, handle);
        }
        Ok(recalculated)
    }

    /// `finalize(session, args, cwd, signal)`: the gated delivery of a document, or the hold that says what stands in its way.
    pub async fn finalize(&self, handle: &SessionHandle, args: &Value, cwd: &str) -> Result<Value, TransactionError> {
        let mut metrics = StepMetrics::default();
        let (id, format, created, authored, authored_frame, briefed, requires_review) = {
            let session = lock(handle);
            if session.state.transaction().is_some() {
                return Err("Commit or roll back the active Office transaction before finalizing".into());
            }
            let native = session.design.as_ref().and_then(|design| design.get("authoring")).and_then(Value::as_str) == Some("native");
            (
                session.id.clone(),
                session.format.clone(),
                session.created,
                session.authored.authored || native,
                session.authored.frame,
                briefed_document(&session.format, session.authored.brief.as_ref()),
                session.design_state.requires_visual_review,
            )
        };
        let fail_on = match args.get("failOn").filter(|value| truthy(value)) {
            Some(value) => js_to_lowercase(&mixdog_js::value_to_string(value)),
            None if created && !authored => "warning".to_owned(),
            None => "error".to_owned(),
        };
        // A PDF of designed pages is the author's deck on paper and owes the deck's critique.
        let requires_visual_review = authored_frame || briefed || (format == "pptx" && requires_review);
        let started = Instant::now();
        self.copy_before_calculating(handle)?;
        let recalculated = self.recalculate(handle).await;
        metrics.record("recalculation", started);
        let recalculation = recalculated?.unwrap_or(Value::Null);
        if recalculation.get("needed").is_some_and(truthy) && !recalculation.get("recalculated").is_some_and(truthy) {
            let next = recalculation
                .get("reason")
                .filter(|reason| truthy(reason))
                .cloned()
                .unwrap_or_else(|| json!("Open the workbook in Microsoft Office background mode and finalize again."));
            let context = HoldContext { session: &id, fail_on: &fail_on, recalculation: &recalculation, metrics: &metrics, requires_visual_review };
            return Ok(finalize_hold(&context, "recalculation_failed", vec![("nextAction", next)]));
        }
        let stage = self.review_for_finalize(handle, args, cwd, &mut metrics, &fail_on, authored).await?;
        let hold = {
            let context = HoldContext { session: &id, fail_on: &fail_on, recalculation: &recalculation, metrics: &metrics, requires_visual_review };
            review_hold(&context, args, &stage)
        };
        if let Some(hold) = hold {
            return Ok(hold);
        }
        let started = Instant::now();
        let saved = self.save_for_finalize(handle, args, stage.reviewed.as_ref()).await;
        metrics.record("save", started);
        let saved = saved?;
        let started = Instant::now();
        let validation = self.validate_for_finalize(handle, args).await;
        metrics.record("validation", started);
        let validation = validation?;
        let review = stage.review.clone().unwrap_or(Value::Null);
        let design = lock(handle).design.clone();
        if !validation.get("ok").is_some_and(truthy) {
            let context = HoldContext { session: &id, fail_on: &fail_on, recalculation: &recalculation, metrics: &metrics, requires_visual_review };
            let mut extra = vec![("review", review), ("validation", validation)];
            if let Some(design) = design {
                extra.push(("design", design));
            }
            extra.push(("nextAction", json!("Fix the validation failure, then call finalize again.")));
            extra.push(("_images", Value::Array(stage.review_images.clone())));
            return Ok(finalize_hold(&context, "validation_failed", extra));
        }
        let closing = self.close_for_finalize(handle, &mut metrics).await?;
        let target = lock(handle).target.clone();
        let flag = |value: &Value, key: &str| value.get(key) == Some(&Value::Bool(true));
        let mut result = Map::new();
        result.insert("ok".to_owned(), Value::Bool(true));
        result.insert("finalized".to_owned(), Value::Bool(true));
        result.insert("session".to_owned(), Value::String(id));
        result.insert("path".to_owned(), Value::String(target));
        result.insert("failOn".to_owned(), Value::String(fail_on));
        result.insert("saved".to_owned(), Value::Bool(flag(&saved, "saved")));
        result.insert("saveSkipped".to_owned(), Value::Bool(flag(&saved, "skipped")));
        result.insert("closed".to_owned(), Value::Bool(flag(&closing.closed, "closed")));
        if let Some(cleanup) = closing.closed.get("cleanup").filter(|cleanup| truthy(cleanup)) {
            result.insert("cleanup".to_owned(), cleanup.clone());
        }
        result.insert("recalculation".to_owned(), recalculation);
        result.insert("review".to_owned(), review);
        result.insert("validation".to_owned(), validation);
        if let Some(design) = design {
            result.insert("design".to_owned(), design);
        }
        result.insert("composition".to_owned(), closing.composition);
        result.insert("compositionHistory".to_owned(), closing.composition_history);
        if !closing.composition_history_warning.is_empty() {
            result.insert("compositionHistoryWarning".to_owned(), Value::String(closing.composition_history_warning));
        }
        result.insert("stepMetrics".to_owned(), metrics.to_value());
        result.insert("_images".to_owned(), Value::Array(stage.review_images));
        Ok(Value::Object(result))
    }
}
