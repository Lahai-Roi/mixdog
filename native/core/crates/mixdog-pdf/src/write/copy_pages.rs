//! Copying pages between documents (pdf-lib 1.17.1's `PDFDocument.copyPages` over `PDFObjectCopier`) and the form
//! fields that come with the copied widgets (`registerCopiedFields` and `dropFieldsOffThePages` of
//! `pdf-batch-structure.mjs`), with the part of pdf-lib's form model they need.
//!
//! * [`PdfDocument::copy_pages`] copies each page dictionary with everything it references, into this document, as
//!   new objects. As `PDFObjectCopier` does: the inheritable entries (`Resources`, `MediaBox`, `CropBox`, `Rotate`)
//!   the page takes from its page-tree ancestors are written into the copy, `Parent` is dropped (so the donor's
//!   page tree is not copied), every reference met is copied once per call (the objects pages of one call share stay
//!   shared) and a reference that leads nowhere stays a reference to a new, empty number.
//! * A reference to a page (the target of a link, a widget's `P`) leads to the copy of that page when the call copies
//!   it, and is `null` when it does not: a page nobody asked for is not carried along. A link to a named destination
//!   gets the destination itself, because the names stay with the source's catalog.
//! * The copies are not in the page tree: [`PdfDocument::insert_page`] puts them there.
//! * The form: [`PdfDocument::form_fields`] lists the terminal fields `PDFForm.getFields` lists (type `Btn`, `Ch`,
//!   `Tx` or `Sig`, in the order of a depth-first walk of `AcroForm /Fields`), each with its fully qualified name as
//!   pdf-lib's `getName()` gives it (a part without a `T` reads `undefined`, as JavaScript's concatenation does).
//!   Like pdf-lib's `getForm()` and `getFields()`, [`PdfDocument::register_copied_fields`] and
//!   [`PdfDocument::drop_fields_off_the_pages`] make the form's `Fields` array when it is missing, and the first
//!   makes the form when there is none.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::error::Guard;
use crate::object::{Dict, Obj, Ref};
use crate::write::pages::{edit_child_array, edit_child_dict, invalid, write_array};
use crate::write::store::ObjectStore;
use crate::write::{MAX_PAGE_TREE_DEPTH, PdfDocument, WriteError, decode_text_string, encode_text_string};

/// How deep a copy may nest (references and containers) before it gives up: a structure that deep would overflow
/// the stack of the copy.
const MAX_COPY_DEPTH: usize = 1000;

/// `PDFPageLeaf.InheritableEntries`.
const INHERITABLE_ENTRIES: [&str; 4] = ["Resources", "MediaBox", "CropBox", "Rotate"];

/// The state of one `PDFObjectCopier`: the objects copied so far, by the reference they had in the source.
struct Copier<'a> {
    source: &'a ObjectStore,
    dest: &'a mut ObjectStore,
    mapped: HashMap<Ref, Ref>,
    depth: usize,
    guard: &'a Guard,
    /// The named destinations of the source, read when the first link by name is met.
    destinations: Option<HashMap<Vec<u8>, Obj>>,
}

/// The bytes of a destination's name: a string, or a name object (one byte per character).
fn destination_name(obj: &Obj) -> Option<Vec<u8>> {
    match obj {
        Obj::Str(bytes) => Some(bytes.to_vec()),
        Obj::Name(name) => Some(name.chars().map(|c| u8::try_from(u32::from(c)).unwrap_or(b'?')).collect()),
        _ => None,
    }
}

/// The named destinations of a document: the `Dests` dictionary of the catalog and the `Dests` name tree.
fn named_destinations(store: &ObjectStore) -> HashMap<Vec<u8>, Obj> {
    let mut found = HashMap::new();
    let Some(catalog) = store.trailer.root.and_then(|root| store.dict(root)) else {
        return found;
    };
    let mut add = |name: Vec<u8>, value: &Obj| {
        let explicit = match store.resolve(value) {
            Some(Obj::Dict(dict)) => store.lookup(dict, "D"),
            other => other,
        };
        if let Some(array @ Obj::Array(_)) = explicit {
            found.entry(name).or_insert_with(|| array.clone());
        }
    };
    if let Some(Obj::Dict(dests)) = store.lookup(catalog, "Dests") {
        for (key, value) in dests.iter() {
            add(destination_name(&Obj::name(key)).unwrap_or_default(), value);
        }
    }
    let tree = match store.lookup(catalog, "Names") {
        Some(Obj::Dict(names)) => names.get_raw("Dests"),
        _ => None,
    };
    let mut nodes: Vec<&Obj> = tree.into_iter().collect();
    let mut seen = HashSet::new();
    while let Some(node) = nodes.pop() {
        let Some(Obj::Dict(node)) = store.resolve(node) else {
            continue;
        };
        if !seen.insert(Arc::as_ptr(node)) {
            continue;
        }
        if let Some(Obj::Array(pairs)) = store.lookup(node, "Names") {
            for pair in pairs.chunks_exact(2) {
                if let Some(name) = store.resolve(&pair[0]).and_then(destination_name) {
                    add(name, &pair[1]);
                }
            }
        }
        if let Some(Obj::Array(kids)) = store.lookup(node, "Kids") {
            nodes.extend(kids.iter());
        }
    }
    found
}

fn is_page(store: &ObjectStore, dict: &Dict) -> bool {
    matches!(store.lookup(dict, "Type"), Some(Obj::Name(name)) if &**name == "Page")
}

impl Copier<'_> {
    fn copy(&mut self, obj: &Obj) -> Result<Obj, WriteError> {
        if self.depth >= MAX_COPY_DEPTH {
            return Err(invalid("the object nests too deeply to copy"));
        }
        self.guard.tick()?;
        self.depth += 1;
        let copied = self.copy_value(obj);
        self.depth -= 1;
        copied
    }

    fn copy_value(&mut self, obj: &Obj) -> Result<Obj, WriteError> {
        match obj {
            Obj::Ref(r) if !self.mapped.contains_key(r) && matches!(self.source.get(*r), Some(Obj::Dict(dict)) if is_page(self.source, dict)) => Ok(Obj::Null),
            Obj::Ref(r) => Ok(Obj::Ref(self.copy_ref(*r)?)),
            Obj::Dict(dict) if is_page(self.source, dict) => Ok(Obj::Dict(Arc::new(self.copy_page(dict)?))),
            Obj::Dict(dict) => Ok(Obj::Dict(Arc::new(self.copy_dict(dict)?))),
            Obj::Array(items) => {
                let mut copied = Vec::with_capacity(items.len());
                for item in items.iter() {
                    copied.push(self.copy(item)?);
                }
                Ok(Obj::Array(Arc::new(copied)))
            }
            Obj::Stream(stream) => {
                let mut clone = (**stream).clone();
                clone.dict = Arc::new(self.copy_dict(&stream.dict)?);
                Ok(Obj::Stream(Arc::new(clone)))
            }
            other => Ok(other.clone()),
        }
    }

    fn copy_dict(&mut self, dict: &Dict) -> Result<Dict, WriteError> {
        let go_to = matches!(self.source.lookup(dict, "S"), Some(Obj::Name(kind)) if &**kind == "GoTo");
        let mut copied = Dict::new();
        for (key, value) in dict.iter() {
            let explicit = if key == "Dest" || (key == "D" && go_to) { self.named_destination(value) } else { None };
            copied.set(key, self.copy(explicit.as_ref().unwrap_or(value))?);
        }
        Ok(copied)
    }

    /// The explicit destination `value` names, `None` when it names none of the source's.
    fn named_destination(&mut self, value: &Obj) -> Option<Obj> {
        let source = self.source;
        let name = destination_name(source.resolve(value)?)?;
        self.destinations.get_or_insert_with(|| named_destinations(source)).get(&name).cloned()
    }

    /// `copyPDFIndirectObject`: a number is taken in the destination before the object is copied (so a reference
    /// back to it finds it), and an object the source does not have leaves that number empty.
    fn copy_ref(&mut self, r: Ref) -> Result<Ref, WriteError> {
        if let Some(mapped) = self.mapped.get(&r) {
            return Ok(*mapped);
        }
        let new_ref = self.dest.next_ref();
        self.mapped.insert(r, new_ref);
        let source = self.source;
        if let Some(value) = source.get(r) {
            let copied = self.copy(value)?;
            self.dest.assign(new_ref, copied);
        }
        Ok(new_ref)
    }

    /// The value `page` inherits for `key` from its page-tree ancestors, as it is written there (a reference stays
    /// one).
    fn inherited(&self, page: &Dict, key: &str) -> Option<Obj> {
        let mut ancestor = match self.source.lookup(page, "Parent") {
            Some(Obj::Dict(dict)) => Some(dict.clone()),
            _ => None,
        };
        for _ in 0..=MAX_PAGE_TREE_DEPTH {
            let node = ancestor?;
            if let Some(value) = node.get_raw(key) {
                return Some(value.clone());
            }
            ancestor = match self.source.lookup(&node, "Parent") {
                Some(Obj::Dict(dict)) => Some(dict.clone()),
                _ => None,
            };
        }
        None
    }

    /// `copyPDFPage`.
    fn copy_page(&mut self, page: &Dict) -> Result<Dict, WriteError> {
        let mut clone = page.clone();
        for key in INHERITABLE_ENTRIES {
            if !clone.has(key)
                && let Some(value) = self.inherited(page, key)
            {
                clone.set(key, value);
            }
        }
        clone.delete("Parent");
        self.copy_dict(&clone)
    }
}

/// A terminal form field that `PDFForm.getFields` lists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormField {
    /// The field dictionary's reference.
    pub reference: Ref,
    /// `getName()`: the fully qualified name (empty when the field has no name at all).
    pub name: String,
    /// The field type: `Btn`, `Ch`, `Tx` or `Sig`.
    pub field_type: String,
    /// The inheritable `V` as text: a string decoded, a name, a number; anything else is `None`.
    pub value: Option<String>,
}

fn value_text(value: &Obj) -> Option<String> {
    match value {
        Obj::Str(bytes) => Some(decode_text_string(bytes)),
        Obj::Name(name) => Some(name.to_string()),
        Obj::Num(number) => Some(if number.fract() == 0.0 && number.abs() < 1e15 { format!("{}", *number as i64) } else { number.to_string() }),
        _ => None,
    }
}

impl PdfDocument {
    fn acro_form_dict(&self) -> Option<&Arc<Dict>> {
        let catalog = self.store.dict(self.store.trailer.root?)?;
        match self.store.lookup(catalog, "AcroForm")? {
            Obj::Dict(form) => Some(form),
            _ => None,
        }
    }

    /// `catalog.getAcroForm()` is defined: the document has a form.
    pub fn has_acro_form(&self) -> bool {
        self.acro_form_dict().is_some()
    }

    /// The annotations of a page (`page.node.Annots()`), as the page's array holds them.
    pub fn page_annotations(&self, page: Ref) -> Vec<Obj> {
        let Some(dict) = self.store.dict(page) else {
            return Vec::new();
        };
        match self.store.lookup(dict, "Annots") {
            Some(Obj::Array(items)) => (**items).clone(),
            _ => Vec::new(),
        }
    }

    /// `catalog.getOrCreateAcroForm()`: a form with an empty `Fields` array, made and named in the catalog when
    /// there is none.
    fn ensure_acro_form(&mut self) -> Result<(), WriteError> {
        if self.has_acro_form() {
            return Ok(());
        }
        let root = self.store.trailer.root.ok_or_else(|| invalid("the file has no catalog"))?;
        let mut form = Dict::new();
        form.set("Fields", Obj::Array(Arc::new(Vec::new())));
        let form_ref = self.store.register(Obj::Dict(Arc::new(form)));
        self.store.modify_dict(root, |catalog| catalog.set("AcroForm", Obj::Ref(form_ref))).ok_or_else(|| invalid("the catalog is not a dictionary"))
    }

    /// `PDFAcroForm.normalizedEntries`: `Fields` is an array afterwards.
    fn normalize_form_fields(&mut self) -> Result<(), WriteError> {
        self.edit_catalog(|store, catalog| {
            edit_child_dict(store, catalog, "AcroForm", false, |store, form| {
                if !matches!(store.lookup(form, "Fields"), Some(Obj::Array(_))) {
                    form.set("Fields", Obj::Array(Arc::new(Vec::new())));
                }
                Ok(())
            })
        })
    }

    /// `PDFAcroForm.addField`.
    fn add_form_field(&mut self, field: Ref) -> Result<(), WriteError> {
        self.edit_catalog(|store, catalog| {
            edit_child_dict(store, catalog, "AcroForm", false, |store, form| {
                if !matches!(store.lookup(form, "Fields"), Some(Obj::Array(_))) {
                    form.set("Fields", Obj::Array(Arc::new(Vec::new())));
                }
                edit_child_array(store, form, "Fields", false, |items| items.push(Obj::Ref(field)))
            })
        })
    }

    /// `lookupMaybe(Parent, PDFDict)`.
    fn parent_dict(&self, dict: &Dict) -> Option<Arc<Dict>> {
        match self.store.lookup(dict, "Parent") {
            Some(Obj::Dict(parent)) => Some(parent.clone()),
            _ => None,
        }
    }

    /// `getInheritableAttribute`: the first value for `key` from the field up its parents, as written.
    fn inheritable_raw(&self, dict: &Dict, key: &str) -> Option<Obj> {
        if let Some(value) = dict.get_raw(key) {
            return Some(value.clone());
        }
        let mut ancestor = self.parent_dict(dict);
        for _ in 0..=MAX_PAGE_TREE_DEPTH {
            let node = ancestor?;
            if let Some(value) = node.get_raw(key) {
                return Some(value.clone());
            }
            ancestor = self.parent_dict(&node);
        }
        None
    }

    /// `PDFAcroField.getParent`: the parent when the entry is a reference to a dictionary.
    fn parent_field(&self, dict: &Dict) -> Option<Ref> {
        let parent = dict.get_raw("Parent")?.as_ref_value()?;
        matches!(self.store.get(parent), Some(Obj::Dict(_))).then_some(parent)
    }

    fn partial_name(&self, dict: &Dict) -> Option<String> {
        match self.store.lookup(dict, "T") {
            Some(Obj::Str(bytes)) => Some(decode_text_string(bytes)),
            _ => None,
        }
    }

    /// `getFullyQualifiedName`: the names of the field and its parents joined by dots.
    fn fully_qualified_name(&self, field: Ref, depth: usize) -> Option<String> {
        if depth > MAX_PAGE_TREE_DEPTH {
            return None;
        }
        let dict = self.store.dict(field)?;
        let own = self.partial_name(dict);
        match self.parent_field(dict) {
            None => own,
            Some(parent) => {
                let parent_name = self.fully_qualified_name(parent, depth + 1);
                Some(format!("{}.{}", parent_name.as_deref().unwrap_or("undefined"), own.as_deref().unwrap_or("undefined")))
            }
        }
    }

    /// `isNonTerminalAcroField`: a kid that is a dictionary with a `T` makes the field a parent.
    fn is_non_terminal(&self, dict: &Dict) -> bool {
        let Some(Obj::Array(kids)) = self.store.lookup(dict, "Kids") else {
            return false;
        };
        kids.iter().any(|kid| matches!(self.store.resolve(kid), Some(Obj::Dict(kid)) if kid.has("T")))
    }

    fn collect_fields(&self, entries: &[Obj], depth: usize, out: &mut Vec<FormField>) {
        if depth > MAX_PAGE_TREE_DEPTH {
            return;
        }
        for entry in entries {
            let Obj::Ref(reference) = entry else {
                continue;
            };
            let Some(Obj::Dict(dict)) = self.store.get(*reference) else {
                continue;
            };
            if self.is_non_terminal(dict) {
                if let Some(Obj::Array(kids)) = self.store.lookup(dict, "Kids") {
                    self.collect_fields(kids, depth + 1, out);
                }
                continue;
            }
            let field_type = match self.inheritable_raw(dict, "FT").and_then(|raw| self.store.resolve(&raw).and_then(Obj::as_name).map(str::to_owned)) {
                Some(name) if matches!(name.as_str(), "Btn" | "Ch" | "Tx" | "Sig") => name,
                _ => continue,
            };
            let value = self.inheritable_raw(dict, "V").and_then(|raw| self.store.resolve(&raw).and_then(value_text));
            out.push(FormField { reference: *reference, name: self.fully_qualified_name(*reference, 0).unwrap_or_default(), field_type, value });
        }
    }

    /// `PDFForm.getFields`: the terminal fields of the form, depth first.
    pub fn form_fields(&self) -> Vec<FormField> {
        let mut fields = Vec::new();
        if let Some(form) = self.acro_form_dict()
            && let Some(Obj::Array(entries)) = self.store.lookup(form, "Fields")
        {
            self.collect_fields(entries, 0, &mut fields);
        }
        fields
    }

    /// `PDFAcroTerminal.getWidgets` as references: the kids of the field, or the field itself when it is its own
    /// widget. A kid that is not an indirect object has no reference (`None`).
    fn field_widgets(&self, field: Ref) -> Vec<Option<Ref>> {
        let Some(dict) = self.store.dict(field) else {
            return Vec::new();
        };
        match self.store.lookup(dict, "Kids") {
            Some(Obj::Array(kids)) => kids.iter().map(Obj::as_ref_value).collect(),
            _ => vec![Some(field)],
        }
    }

    /// `PDFAcroForm.removeField`: the field leaves its parent's `Kids` (or the form's `Fields`), and a parent left
    /// without kids leaves with it.
    fn remove_form_field(&mut self, field: Ref, depth: usize) -> Result<(), WriteError> {
        if depth > MAX_PAGE_TREE_DEPTH {
            return Err(invalid("the form fields nest too deeply"));
        }
        let missing = |document: &PdfDocument| {
            let name = document.fully_qualified_name(field, 0);
            invalid(format!("Tried to remove inexistent field {}", name.as_deref().unwrap_or("undefined")))
        };
        let holds = move |item: &Obj| matches!(item, Obj::Ref(r) if *r == field);
        let parent = self.store.dict(field).and_then(|dict| self.parent_field(dict));
        let Some(parent) = parent else {
            let removed = self.edit_catalog(|store, catalog| {
                edit_child_dict(store, catalog, "AcroForm", false, |store, form| {
                    if !matches!(store.lookup(form, "Fields"), Some(Obj::Array(_))) {
                        form.set("Fields", Obj::Array(Arc::new(Vec::new())));
                    }
                    edit_child_array(store, form, "Fields", false, |items| {
                        let at = items.iter().position(holds);
                        at.map(|at| items.remove(at)).is_some()
                    })
                })
            })?;
            return if removed { Ok(()) } else { Err(missing(self)) };
        };
        let kids = self.store.dict(parent).and_then(|dict| self.store.lookup(dict, "Kids")).and_then(Obj::as_array).map(|items| (**items).clone());
        let Some(mut kids) = kids else {
            return Err(missing(self));
        };
        let Some(at) = kids.iter().position(holds) else {
            return Err(missing(self));
        };
        kids.remove(at);
        let emptied = kids.is_empty();
        write_array(&mut self.store, parent, "Kids", kids);
        if emptied {
            self.remove_form_field(parent, depth + 1)?;
        }
        Ok(())
    }

    /// `registerCopiedFields` of `pdf-batch-structure.mjs`: the top fields of the widgets on the copied pages join
    /// the document's form. A name the form already holds, for a field or for a group of fields, takes a numbered suffix
    /// (`name_2`, `name_3`, ...) so two copies of one form stay two sets of fields. The number of fields joined is
    /// returned.
    pub fn register_copied_fields(&mut self, pages: &[Ref]) -> Result<usize, WriteError> {
        self.ensure_acro_form()?;
        self.normalize_form_fields()?;
        let mut names: HashSet<String> = self.form_fields().into_iter().map(|field| field.name).collect();
        names.extend(self.top_field_names());
        let roots = self.widget_field_roots(pages);
        for field_ref in &roots {
            let mut name = self.store.dict(*field_ref).and_then(|dict| self.partial_name(dict)).unwrap_or_default();
            if !name.is_empty() && names.contains(&name) {
                let mut suffix = 2;
                while names.contains(&format!("{name}_{suffix}")) {
                    suffix += 1;
                }
                name = format!("{name}_{suffix}");
                let text = Obj::Str(Arc::from(encode_text_string(&name)));
                self.store.modify_dict(*field_ref, |dict| dict.set("T", text));
            }
            if !name.is_empty() {
                names.insert(name);
            }
            self.add_form_field(*field_ref)?;
        }
        Ok(roots.len())
    }

    /// The names of the entries of the form's `Fields`, groups included.
    fn top_field_names(&self) -> Vec<String> {
        let fields = self.acro_form_dict().and_then(|form| self.store.lookup(form, "Fields")).and_then(Obj::as_array);
        fields.into_iter().flat_map(|entries| entries.iter()).filter_map(|entry| self.partial_name(self.store.resolve_dict(entry)?)).collect()
    }

    /// Every annotation the pages of the page tree list.
    pub(super) fn placed_annotations(&self) -> HashSet<Ref> {
        self.pages().into_iter().flat_map(|page| self.page_annotations(page)).filter_map(|entry| entry.as_ref_value()).collect()
    }

    /// Takes the widgets `gone` out of the fields that list them, and a field or a group of fields that is left without
    /// kids out of its parent, and deletes what only they used. The copied `pages` need not be in the page tree yet.
    fn drop_copied_widgets(&mut self, gone: HashSet<Ref>, pages: &[Ref]) {
        let mut dropped = gone.clone();
        let mut open = gone;
        while !open.is_empty() {
            let mut by_parent: HashMap<Ref, HashSet<Ref>> = HashMap::new();
            for kid in open.drain() {
                if let Some(parent) = self.store.dict(kid).and_then(|dict| self.parent_field(dict)) {
                    by_parent.entry(parent).or_default().insert(kid);
                }
            }
            for (parent, gone) in by_parent {
                let Some(kids) = self.store.dict(parent).and_then(|dict| self.store.lookup(dict, "Kids")).and_then(Obj::as_array).cloned() else {
                    continue;
                };
                let kept: Vec<Obj> = kids.iter().filter(|kid| kid.as_ref_value().is_none_or(|kid| !gone.contains(&kid))).cloned().collect();
                if kept.is_empty() && !kids.is_empty() && dropped.insert(parent) {
                    open.insert(parent);
                }
                if kept.len() != kids.len() {
                    write_array(&mut self.store, parent, "Kids", kept);
                }
            }
        }
        self.delete_unused(dropped.into_iter().map(Obj::Ref).collect(), pages);
    }
    /// The topmost ancestor dictionary of every widget annotation on `pages`, each once, in order of appearance.
    fn widget_field_roots(&self, pages: &[Ref]) -> Vec<Ref> {
        let mut roots: Vec<Ref> = Vec::new();
        for page in pages {
            for entry in self.page_annotations(*page) {
                let Obj::Ref(widget_ref) = entry else {
                    continue;
                };
                let is_widget = matches!(
                    self.store.get(widget_ref),
                    Some(Obj::Dict(widget)) if matches!(widget.get_raw("Subtype"), Some(Obj::Name(kind)) if &**kind == "Widget")
                );
                if !is_widget {
                    continue;
                }
                let mut field_ref = widget_ref;
                for _ in 0..=MAX_PAGE_TREE_DEPTH {
                    let Some(Obj::Dict(dict)) = self.store.get(field_ref) else {
                        break;
                    };
                    let Some(Obj::Ref(parent)) = dict.get_raw("Parent") else {
                        break;
                    };
                    if !matches!(self.store.get(*parent), Some(Obj::Dict(_))) {
                        break;
                    }
                    field_ref = *parent;
                }
                if !roots.contains(&field_ref) {
                    roots.push(field_ref);
                }
            }
        }
        roots
    }

    /// `dropFieldsOffThePages` of `pdf-batch-structure.mjs`: a field whose widgets sat only on the pages `removed` from the
    /// page tree leaves the form with them, and a widget on such a page leaves its field. A field no page shows stays.
    pub fn drop_fields_off_the_pages(&mut self, removed: &[Ref]) -> Result<(), WriteError> {
        if !self.has_acro_form() {
            return Ok(());
        }
        self.normalize_form_fields()?;
        let placed = self.placed_annotations();
        let listed: HashSet<Ref> = removed.iter().flat_map(|page| self.page_annotations(*page)).filter_map(|entry| entry.as_ref_value()).collect();
        for field in self.form_fields() {
            let widgets = self.field_widgets(field.reference);
            let on_removed = |widget: &Ref| {
                let page = self.store.dict(*widget).and_then(|dict| dict.get_raw("P")).and_then(Obj::as_ref_value);
                !placed.contains(widget) && (listed.contains(widget) || page.is_some_and(|page| removed.contains(&page)))
            };
            let gone: Vec<Ref> = widgets.iter().flatten().copied().filter(on_removed).collect();
            if gone.is_empty() {
                continue;
            }
            if gone.len() == widgets.len() {
                self.remove_form_field(field.reference, 0)?;
                continue;
            }
            let kids = self.store.dict(field.reference).and_then(|dict| self.store.lookup(dict, "Kids")).and_then(Obj::as_array).map(|items| (**items).clone());
            let Some(mut kids) = kids else {
                continue;
            };
            for widget in gone {
                if let Some(at) = kids.iter().position(|kid| matches!(kid, Obj::Ref(r) if *r == widget)) {
                    kids.remove(at);
                }
            }
            write_array(&mut self.store, field.reference, "Kids", kids);
        }
        Ok(())
    }

    /// `copyPages(srcDoc, indices)`: the pages of `source` named by `indices` (a page may be named twice), copied
    /// into this document as new, parentless page objects, in that order.
    pub fn copy_pages(&mut self, source: &PdfDocument, indices: &[usize]) -> Result<Vec<Ref>, WriteError> {
        self.copy_pages_beside(source, indices, &[])
    }

    /// [`PdfDocument::copy_pages`] of a document's own pages (`source` is a clone of this document): a link to one of
    /// the pages in `present` stays on that page.
    pub(super) fn copy_pages_beside(&mut self, source: &PdfDocument, indices: &[usize], present: &[Ref]) -> Result<Vec<Ref>, WriteError> {
        let source_pages = source.pages();
        for index in indices {
            if *index >= source_pages.len() {
                return Err(invalid(format!("PDF page out of range: {}", index + 1)));
            }
        }
        let mut mapped: HashMap<Ref, Ref> = present.iter().map(|page| (*page, *page)).collect();
        let mut targets = Vec::with_capacity(indices.len());
        let mut named = HashSet::new();
        for index in indices {
            let target = self.store.next_ref();
            if named.insert(*index) {
                mapped.insert(source_pages[*index], target);
            }
            targets.push(target);
        }
        let mut copier = Copier { source: &source.store, dest: &mut self.store, mapped, depth: 0, guard: &self.guard, destinations: None };
        let mut copied = Vec::with_capacity(indices.len());
        for (index, target) in indices.iter().zip(targets) {
            let Some(page) = source.store.dict(source_pages[*index]) else {
                return Err(invalid(format!("PDF page out of range: {}", index + 1)));
            };
            let clone = copier.copy_page(page)?;
            copier.dest.assign(target, Obj::Dict(Arc::new(clone)));
            copied.push(target);
        }
        // A field brings its other widgets along, those on pages that are not copied too. A field without a widget stays.
        let mapped = copier.mapped;
        let wanted: HashSet<Ref> = indices.iter().map(|index| source_pages[*index]).collect();
        let annotations = |page: &Ref| source.page_annotations(*page).into_iter().filter_map(|entry| entry.as_ref_value());
        let placed: HashSet<Ref> = wanted.iter().flat_map(annotations).collect();
        let elsewhere = source_pages.iter().filter(|page| !wanted.contains(*page)).flat_map(annotations).filter(|widget| !placed.contains(widget));
        let gone: HashSet<Ref> = elsewhere.filter_map(|widget| mapped.get(&widget).copied()).collect();
        if !gone.is_empty() {
            self.drop_copied_widgets(gone, &copied);
        }
        Ok(copied)
    }
}
