//! What a document is made to do beyond reading and editing: `Save-DocumentCopy`, `Restore-ExcelCheckpoint`,
//! `Rollback-LiveDocument` and `Render-Document` of `office-com-host.ps1`. (`Save-Document` is [`crate::office::save_document`].)

use std::time::Duration;

use mixdog_fsio::WriteProof;

use super::Actions;
use super::null_call;
use super::saved;
use super::text;
use crate::com::Error;
use crate::com::Obj;
use crate::com::Result;
use crate::com::Value as Com;
use crate::excel::cells::copied_sheet;
use crate::excel::cells::sheets_by_name;
use crate::office::file_name;
use crate::office::save_format_for_path;
use crate::office::text_of;

/// How long a rendered file is waited for.
const RENDER_WAIT: Duration = Duration::from_secs(30);

/// How long the wait pauses between looks.
const RENDER_POLL_MS: u32 = 150;

/// The PDF type of a workbook's export (`xlTypePDF`) and of a document's (`wdExportFormatPDF`).
const EXCEL_PDF: i32 = 0;
const WORD_PDF: i32 = 17;
/// `ppSaveAsPDF`.
const POWERPOINT_PDF: i32 = 32;

/// `$collection.Item($index)`: a parameterized property read; `$null` has no method to call.
pub(crate) fn item_with(collection: &Com, index: Com) -> Result<Com> {
    match collection.as_obj() {
        Some(collection) => collection.get_with("Item", &[index]),
        None => Err(null_call()),
    }
}

/// `@($collection)`: the items of a collection, or the one value that is not one.
pub(crate) fn items_of(value: &Com) -> Result<Vec<Com>> {
    match value.as_obj() {
        Some(collection) => collection.items(),
        None => Ok(vec![value.clone()]),
    }
}

/// `Save-DocumentCopy`: a workbook's `SaveCopyAs(path)` and a deck's `SaveCopyAs(path, format)`. Word has no copy command (`SaveAs2`
/// would move the document to the new file), so its document is saved where it is and that file is copied: the session stays on
/// its own target and a later edit and save land there.
pub fn save_document_copy(document: &Obj, format: &str, output: &str) -> Result<()> {
    match format {
        "docx" => {
            document.call("Save", &[])?;
            let full_name = document.get("FullName")?;
            let source = full_name.as_str().ok_or_else(|| Error::host("The document has no file to copy".to_owned()))?;
            copy_saved_file(source, output)
        }
        "xlsx" => document.call("SaveCopyAs", &[Com::from(output)]).map(|_| ()),
        "pptx" => {
            let save_format = save_format_for_path(format, output).unwrap_or(24);
            document.call("SaveCopyAs", &[Com::from(output), Com::I4(save_format)]).map(|_| ())
        }
        other => Err(Error::host(format!("Save-copy is unsupported for .{other}"))),
    }
}

/// A saved document's file copied to `output`.
fn copy_saved_file(source: &str, output: &str) -> Result<()> {
    mixdog_fsio::copy(&mixdog_fsio::Unlaned, source, output)
        .map(|_| ())
        .map_err(|error| Error::host(format!("Save-copy of {source} to {output} failed: {error}")))
}

/// `xlSheetVisible`.
const SHEET_VISIBLE: i32 = -1;
/// `xlExcelLinks`: formulas that read another workbook.
const EXCEL_LINKS: i32 = 1;

/// A sheet of the workbook as the failed batch left it, which makes way for the checkpoint's.
struct Original {
    sheet: Com,
    name: String,
    tables: Vec<(Com, String)>,
    /// What it is called until it goes.
    aside: String,
}

/// A sheet of the checkpoint in the workbook, with what it is to have there: its name, its tables' names and how visible it is.
struct SheetCopy {
    sheet: Com,
    name: String,
    tables: Vec<(Com, String)>,
    visible: Com,
}

/// A name of the workbook itself and what it stands for.
struct WorkbookName {
    name: String,
    visible: Com,
    refers_to: Com,
}

/// The tables of a sheet by name; a chart sheet has none.
fn tables_of(sheet: &Com) -> Result<Vec<(Com, String)>> {
    let tables = sheet.member("ListObjects")?;
    let Some(tables) = tables.as_obj() else { return Ok(Vec::new()) };
    tables
        .items()?
        .into_iter()
        .map(|table| {
            let name = text_of(&table.member("Name")?);
            Ok((table, name))
        })
        .collect()
}

/// Excel neither copies nor deletes a very hidden sheet, so a sheet is shown first; answers how visible it was.
fn show_sheet(sheet: &Com) -> Result<Com> {
    let visible = sheet.member("Visible")?;
    if visible.as_i64() != Some(i64::from(SHEET_VISIBLE)) {
        sheet.set_member("Visible", Com::I4(SHEET_VISIBLE))?;
    }
    Ok(visible)
}

/// Deletes a sheet, hidden or not. One that stays is as visible as before.
fn delete_sheet(sheet: &Com) -> Result<()> {
    let visible = show_sheet(sheet)?;
    let deleted = match sheet.call_member("Delete", &[]) {
        Ok(Com::Bool(false)) => Err(Error::host("Excel did not delete the sheet")),
        answer => answer.map(drop),
    };
    deleted.map_err(|error| match sheet.set_member("Visible", visible) {
        Ok(()) => error,
        Err(_) => Error::host(format!("{}, and a hidden sheet may now show", error.message())),
    })
}

fn give_name(item: &Com, name: &str) -> Result<()> {
    if text_of(&item.member("Name")?) == name { Ok(()) } else { item.set_member("Name", Com::from(name)) }
}

fn give_names(sheet: &Com, name: &str, tables: &[(Com, String)]) -> Result<()> {
    give_name(sheet, name)?;
    tables.iter().try_for_each(|(table, name)| give_name(table, name))
}

/// The first of `prefix` 1, 2, ... that is not `taken`, which it then is. Excel tells names apart without regard to case.
fn free_name(prefix: &str, taken: &mut Vec<String>) -> String {
    let mut number = 1;
    loop {
        let name = format!("{prefix}{number}");
        if !taken.iter().any(|other| other.eq_ignore_ascii_case(&name)) {
            taken.push(name.clone());
            return name;
        }
        number += 1;
    }
}

/// The names of a workbook itself: a sheet's own names (`Sheet1!Total`) come and go with the sheet, and `_xl...` ones are Excel's.
fn workbook_names(names: &Com) -> Result<Vec<WorkbookName>> {
    let mut found = Vec::new();
    for item in items_of(names)? {
        let name = text_of(&item.member("Name")?);
        if !name.contains('!') && !name.starts_with("_xl") {
            // R1C1: a reference relative to the active cell means the same whatever cell is active.
            found.push(WorkbookName { name, visible: item.member("Visible")?, refers_to: item.member("RefersToR1C1")? });
        }
    }
    Ok(found)
}

/// Gives the workbook these names, and no other of its own.
fn set_workbook_names(book: &Obj, wanted: &[WorkbookName]) -> Result<()> {
    let names = book.get("Names")?;
    for WorkbookName { name, visible, refers_to } in wanted {
        let mut arguments = vec![Com::Missing; 10];
        arguments[0] = Com::from(name.as_str());
        arguments[2] = visible.clone();
        arguments[9] = refers_to.clone();
        names.call_member("Add", &arguments)?;
    }
    for item in items_of(&names)? {
        let name = text_of(&item.member("Name")?);
        if !name.contains('!') && !name.starts_with("_xl") && !wanted.iter().any(|kept| kept.name.eq_ignore_ascii_case(&name)) {
            item.call_member("Delete", &[])?;
        }
    }
    Ok(())
}

/// A sheet copied from another workbook keeps reading that workbook's other sheets. These links to the checkpoint become the workbook's
/// own references again, now that its sheets have their names.
fn link_to_itself(book: &Obj, checkpoint: &str) -> Result<()> {
    let Com::Array(links) = book.call("LinkSources", &[Com::I4(EXCEL_LINKS)])? else { return Ok(()) };
    for link in links.data() {
        if text_of(link).to_lowercase().ends_with(&file_name(checkpoint).to_lowercase()) {
            book.call("ChangeLink", &[link.clone(), book.get("FullName")?, Com::I4(EXCEL_LINKS)])?;
        }
    }
    Ok(())
}

/// A workbook on its way back to a checkpoint. Its own sheets stand aside under other names until the checkpoint's have everything, their
/// names and what refers to them included: every step before the deletes, which come last, can be taken back.
struct Exchange<'a> {
    book: &'a Obj,
    originals: Vec<Original>,
    copies: Vec<SheetCopy>,
    names: Vec<WorkbookName>,
    names_replaced: bool,
}

impl<'a> Exchange<'a> {
    fn of(book: &'a Obj) -> Result<Self> {
        let originals = sheets_by_name(&book.get("Sheets")?)?
            .into_iter()
            .map(|(name, sheet)| Ok(Original { tables: tables_of(&sheet)?, aside: name.clone(), sheet, name }))
            .collect::<Result<Vec<_>>>()?;
        Ok(Self { book, originals, copies: Vec::new(), names: workbook_names(&book.get("Names")?)?, names_replaced: false })
    }

    /// Copies the checkpoint's sheets into the workbook, each after the one before.
    fn copy_in(&mut self, opened: &Com) -> Result<()> {
        let mut known: Vec<String> = self.originals.iter().map(|original| original.name.clone()).collect();
        let mut after = self.originals.last().map_or(Com::Missing, |original| original.sheet.clone());
        for source in items_of(&opened.member("Sheets")?)? {
            let name = text_of(&source.member("Name")?);
            let wanted = tables_of(&source)?;
            let visible = show_sheet(&source)?;
            source.call_member("Copy", &[Com::Missing, after])?;
            let (copied_as, sheet) = self
                .book
                .get("Sheets")
                .and_then(|sheets| copied_sheet(&sheets, &known))
                .map_err(|error| Error::host(format!("a copy of \"{name}\" may be left in the workbook: {}", error.message())))?;
            known.push(copied_as);
            after = sheet.clone();
            self.copies.push(SheetCopy { sheet, name, tables: Vec::new(), visible });
            let copy = self.copies.last_mut().expect("just added");
            copy.tables = tables_of(&copy.sheet)?.into_iter().zip(wanted).map(|((table, _), (_, name))| (table, name)).collect();
        }
        Ok(())
    }

    fn put_checkpoint_in_place(&mut self, opened: &Com, checkpoint: &str) -> Result<()> {
        self.copy_in(opened)?;
        let wanted = workbook_names(&opened.member("Names")?)?;
        let sheets = self.originals.iter().map(|original| &original.name).chain(self.copies.iter().map(|copy| &copy.name));
        let tables = self.originals.iter().map(|original| &original.tables).chain(self.copies.iter().map(|copy| &copy.tables)).flatten().map(|(_, name)| name);
        let names = self.names.iter().chain(&wanted).map(|name| &name.name);
        let mut taken: Vec<String> = sheets.chain(tables).chain(names).cloned().collect();
        for original in &mut self.originals {
            original.aside = free_name("mixdog old ", &mut taken);
            original.sheet.set_member("Name", Com::from(original.aside.as_str()))?;
            for (table, _) in &original.tables {
                table.set_member("Name", Com::from(free_name("mixdog_old_", &mut taken)))?;
            }
        }
        for copy in &self.copies {
            give_names(&copy.sheet, &copy.name, &copy.tables)?;
        }
        self.names_replaced = true;
        set_workbook_names(self.book, &wanted)?;
        link_to_itself(self.book, checkpoint)?;
        for copy in &self.copies {
            if copy.visible.as_i64() != Some(i64::from(SHEET_VISIBLE)) {
                copy.sheet.set_member("Visible", copy.visible.clone())?;
            }
        }
        self.book.put("Saved", Com::Bool(false))
    }

    /// Takes everything back that `error` has stopped: the copies out, and the workbook's own sheets under their names. What does not go
    /// back is in the error.
    fn take_back(&self, error: &Error) -> Error {
        let mut told = vec![error.message().to_owned()];
        for copy in &self.copies {
            if let Err(error) = delete_sheet(&copy.sheet) {
                told.push(format!("a copy of \"{}\" is left in the workbook: {}", copy.name, error.message()));
            }
        }
        for original in self.originals.iter().filter(|original| original.aside != original.name) {
            if let Err(error) = give_names(&original.sheet, &original.name, &original.tables) {
                told.push(format!(
                    "the sheet \"{}\" or a table on it may be left with a name such as \"{}\": {}",
                    original.name,
                    original.aside,
                    error.message()
                ));
            }
        }
        if self.names_replaced
            && let Err(error) = set_workbook_names(self.book, &self.names)
        {
            told.push(format!("a defined name of the workbook may be missing: {}", error.message()));
        }
        Error::host(told.join("; "))
    }

    /// Deletes the workbook's sheets, now that the checkpoint's are in their place. Once one is gone there is no way back, and none is
    /// needed: one that Excel does not delete is named.
    fn delete_originals(&self) -> Result<()> {
        let mut left = Vec::new();
        for (at, original) in self.originals.iter().enumerate() {
            match delete_sheet(&original.sheet) {
                Ok(()) => {}
                Err(error) if at == 0 => return Err(self.take_back(&error)),
                Err(error) => left.push(format!("\"{}\" ({})", original.aside, error.message())),
            }
        }
        if left.is_empty() {
            return Ok(());
        }
        Err(Error::host(format!("every sheet is there as it was, but what the batch left of them could not all be deleted: {}", left.join(", "))))
    }
}

/// The sheets of a workbook put back from a checkpoint copy: the checkpoint's take the place of its own, so every cell, name and chart is
/// as it was when the copy was taken.
fn replace_sheets(book: &Obj, app: &Com, checkpoint: &str, source: &mut Option<Com>) -> Result<()> {
    let opened = app.member("Workbooks")?.call_member("Open", &[Com::from(checkpoint), Com::Null, Com::Bool(true)])?;
    let opened = &*source.insert(opened);
    let mut exchange = Exchange::of(book)?;
    if let Err(error) = exchange.put_checkpoint_in_place(opened, checkpoint) {
        return Err(exchange.take_back(&error));
    }
    exchange.delete_originals()
}

/// `Restore-ExcelCheckpoint`: with the application's alerts off (and put back as they were), the checkpoint opened read-only, its sheets
/// put in the place of the workbook's, and the workbook marked edited. When it fails, the workbook has the sheets it had, or the
/// checkpoint's; the error says what differs.
pub fn restore_excel_checkpoint(book: &Obj, checkpoint: &str) -> Result<()> {
    let app = book.get("Application")?;
    let alerts = app.member("DisplayAlerts")?;
    app.set_member("DisplayAlerts", Com::Bool(false))?;
    let mut source: Option<Com> = None;
    let outcome = replace_sheets(book, &app, checkpoint, &mut source);
    if let Some(source) = &source {
        let _ = source.call_member("Close", &[Com::Bool(false)]);
    }
    outcome.and(app.set_member("DisplayAlerts", alerts))
}

/// A workbook in the user's Excel after a batch that failed. One that was saved before it, still is and that no operation `changed` was
/// never touched (an edit clears `Saved`, but AutoSave or a macro may set it again): its sheets stay the ones they are.
pub fn take_back_workbook(book: &Obj, was_saved: bool, changed: bool, checkpoint: &str) -> Result<()> {
    if was_saved && !changed && saved(book).unwrap_or(false) {
        return Ok(());
    }
    restore_excel_checkpoint(book, checkpoint)
}

/// `Rollback-LiveDocument`: Word's undo stack, a workbook's checkpoint, or PowerPoint's Undo command, once per unit.
pub fn rollback_live_document(document: &Obj, format: &str, checkpoint: &str, undo_units: i32) -> Result<()> {
    match format {
        "docx" => {
            if undo_units > 0 {
                document.call("Undo", &[Com::I4(undo_units)])?;
            }
            Ok(())
        }
        "xlsx" => restore_excel_checkpoint(document, checkpoint),
        "pptx" => {
            for _ in 0..undo_units {
                document.get("Application")?.member("CommandBars")?.call_member("ExecuteMso", &[Com::from("Undo")])?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// What a sheet's page setup was before the render changed it.
struct PageSetupBefore {
    page_setup: Com,
    zoom: Com,
    fit_wide: Com,
    fit_tall: Com,
}

/// `$pageSetup.Zoom -eq $false`: a sheet that declares a fit has no zoom.
fn zoom_is_off(zoom: &Com) -> bool {
    match zoom {
        Com::Bool(flag) => !*flag,
        other => other.as_i64() == Some(0),
    }
}

/// One sheet previewed one page wide, when it has no fit of its own (a sheet that declares a fit prints by it, and the
/// review shows that print); its page setup is kept in `states` to be put back.
fn fit_sheet_to_one_page_wide(sheet: &Com, states: &mut Vec<PageSetupBefore>) -> Result<()> {
    let page_setup = sheet.member("PageSetup")?;
    if zoom_is_off(&page_setup.member("Zoom")?) {
        return Ok(());
    }
    let before = PageSetupBefore {
        page_setup: page_setup.clone(),
        zoom: page_setup.member("Zoom")?,
        fit_wide: page_setup.member("FitToPagesWide")?,
        fit_tall: page_setup.member("FitToPagesTall")?,
    };
    states.push(before);
    page_setup.set_member("Zoom", Com::Bool(false))?;
    page_setup.set_member("FitToPagesWide", Com::I4(1))?;
    page_setup.set_member("FitToPagesTall", Com::Bool(false))
}

fn export_workbook(document: &Obj, output: &str, states: &mut Vec<PageSetupBefore>) -> Result<()> {
    for sheet in items_of(&document.get("Worksheets")?)? {
        let _ = fit_sheet_to_one_page_wide(&sheet, states);
    }
    document.call("ExportAsFixedFormat", &[Com::I4(EXCEL_PDF), Com::from(output)]).map(|_| ())
}

fn restore_page_setups(states: Vec<PageSetupBefore>) {
    for before in states {
        let restore = || -> Result<()> {
            before.page_setup.set_member("Zoom", before.zoom.clone())?;
            before.page_setup.set_member("FitToPagesWide", before.fit_wide.clone())?;
            before.page_setup.set_member("FitToPagesTall", before.fit_tall.clone())
        };
        let _ = restore();
    }
}

/// `Render-Document`: the PDF export of the format, then the wait for the file. PowerPoint honours only the first
/// `SaveCopyAs` PDF export per open presentation and silently ignores later ones, so a session host reopens the deck
/// before every repeat export.
pub fn render_document<P: WriteProof>(actions: &Actions<'_, P>, document: &Obj, format: &str, output: &str) -> std::result::Result<(), String> {
    match format {
        "docx" => {
            document.call("ExportAsFixedFormat", &[Com::from(output), Com::I4(WORD_PDF)]).map_err(text)?;
        }
        "xlsx" => {
            let mut states = Vec::new();
            let exported = export_workbook(document, output, &mut states);
            restore_page_setups(states);
            exported.map_err(text)?;
        }
        "pptx" => {
            document.call("SaveCopyAs", &[Com::from(output), Com::I4(POWERPOINT_PDF)]).map_err(text)?;
        }
        _ => {}
    }
    wait_for_file(actions, output)
}

/// `SaveCopyAs` can return before the PDF is on disk: waits for the file to exist with a stable, non-zero size.
fn wait_for_file<P: WriteProof>(actions: &Actions<'_, P>, output: &str) -> std::result::Result<(), String> {
    let platform = actions.env.platform;
    let deadline = platform.now() + RENDER_WAIT;
    let mut last_size: i64 = -1;
    while platform.now() < deadline {
        if actions.exists(output) {
            let length = mixdog_fsio::metadata(actions.proof, output).map_err(|error| error.to_string())?.len();
            let size = i64::try_from(length).unwrap_or(i64::MAX);
            if size > 0 && size == last_size {
                return Ok(());
            }
            last_size = size;
        }
        platform.sleep(RENDER_POLL_MS);
    }
    Err(format!("Rendered PDF did not appear at {output} within 30 seconds."))
}
