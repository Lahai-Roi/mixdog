//! What pages leave behind when they go: [`PdfDocument::save`] writes every object of the store, so an object that only
//! a removed page used is taken out of the store here, and with it the page's text and images.
//!
//! * [`PdfDocument::discard_pages`] deletes pages that left the page tree, their annotations, what the structure tree
//!   repeats of their text, and every object that nothing else in the document reaches any more.
//! * [`PdfDocument::drop_unpainted_xobjects`] does the same for the images, forms and patterns that copied pages brought along
//!   and do not paint. Writers share one resource dictionary between all pages, so a page reaches the images of every
//!   other one; an image counts as used when a content stream paints it (`Do`) that has the image under that name in its
//!   resources, or in those of its painter.
//! * What cannot be told stays and is counted for [`PdfDocument::take_left_behind`]: the images a content stream that cannot
//!   be read, or one whose resources are not known, may paint, and the text of an element that covers a kept page too.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::sync::Arc;

use flate2::read::DeflateDecoder;

use crate::codec_glue::CodecFilters;
use crate::error::{Guard, PdfError};
use crate::lexer::{Lexer, special_char};
use crate::object::{Dict, Obj, Ref};
use crate::parser::Parser;
use crate::stream::{ByteStream, PdfStream, StreamFilters};
use crate::text::operators::known_commands;
use crate::write::store::ObjectStore;
use crate::write::{PdfDocument, WriteError};

/// The entries of a structure element that repeat what its page says, and its title.
const STRUCTURE_TEXT: [&str; 4] = ["ActualText", "Alt", "E", "T"];

/// The entries of a marked-content or object reference that lead to what it is about.
const STRUCTURE_LINKS: [&str; 3] = ["Stm", "StmOwn", "Obj"];

/// What had to stay in a document of the pages that left it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LeftBehind {
    /// The images, forms, patterns, soft masks and glyphs a page that stays may paint.
    pub images: usize,
    /// The elements of the structure tree whose text covers a page that stays, too.
    pub texts: usize,
}

fn has_type(store: &ObjectStore, obj: &Obj, wanted: &[&str]) -> bool {
    matches!(obj, Obj::Dict(dict) if store.lookup(dict, "Type").and_then(Obj::as_name).is_some_and(|name| wanted.contains(&name)))
}

/// Every object `starts` lead to. With `enter_pages` off the walk ends at the pages and the nodes of the page tree.
fn reachable(store: &ObjectStore, starts: Vec<Obj>, enter_pages: bool) -> HashSet<Ref> {
    let mut found = HashSet::new();
    let mut open = starts;
    while let Some(obj) = open.pop() {
        match &obj {
            Obj::Ref(r) => {
                if let Some(target) = store.get(*r)
                    && (enter_pages || !has_type(store, target, &["Page", "Pages"]))
                    && found.insert(*r)
                {
                    open.push(target.clone());
                }
            }
            Obj::Array(items) => open.extend(items.iter().cloned()),
            Obj::Dict(dict) => open.extend(dict.iter().map(|(_, value)| value.clone())),
            Obj::Stream(stream) => open.extend(stream.dict.iter().map(|(_, value)| value.clone())),
            _ => {}
        }
    }
    found
}

/// `obj` with its references to objects in `gone` made `null`; `None` when it has none.
fn without_references(obj: &Obj, gone: &HashSet<Ref>) -> Option<Obj> {
    let changed_dict = |dict: &Dict| {
        let changed: Vec<(&str, Obj)> = dict.iter().filter_map(|(key, value)| Some((key, without_references(value, gone)?))).collect();
        (!changed.is_empty()).then(|| {
            let mut out = dict.clone();
            changed.into_iter().for_each(|(key, value)| out.set(key, value));
            Arc::new(out)
        })
    };
    match obj {
        Obj::Ref(r) => gone.contains(r).then_some(Obj::Null),
        Obj::Array(items) => {
            let changed: Vec<Option<Obj>> = items.iter().map(|item| without_references(item, gone)).collect();
            changed
                .iter()
                .any(Option::is_some)
                .then(|| Obj::Array(Arc::new(changed.into_iter().zip(items.iter()).map(|(new, old)| new.unwrap_or_else(|| old.clone())).collect())))
        }
        Obj::Dict(dict) => changed_dict(dict).map(Obj::Dict),
        Obj::Stream(stream) => changed_dict(&stream.dict).map(|dict| {
            let mut out = (**stream).clone();
            out.dict = dict;
            Obj::Stream(Arc::new(out))
        }),
        _ => None,
    }
}

/// The entries that leave the dictionaries of the structure tree, by where these are.
type Marked = HashMap<*const Dict, Vec<&'static str>>;

/// `obj` without the entries in `marked`; `None` when it has none. The references that leave go to `dropped`.
fn without_entries(obj: &Obj, marked: &Marked, dropped: &mut Vec<Obj>) -> Option<Obj> {
    match obj {
        Obj::Dict(dict) => {
            let mut out: Option<Dict> = None;
            for (key, value) in dict.iter() {
                if let Some(value) = without_entries(value, marked, dropped) {
                    out.get_or_insert_with(|| (**dict).clone()).set(key, value);
                }
            }
            if let Some(keys) = marked.get(&Arc::as_ptr(dict)) {
                for key in keys {
                    if let Some(value) = dict.get_raw(key) {
                        dropped.extend(value.as_ref_value().map(Obj::Ref));
                        out.get_or_insert_with(|| (**dict).clone()).delete(key);
                    }
                }
            }
            out.map(|dict| Obj::Dict(Arc::new(dict)))
        }
        Obj::Array(items) => {
            let mut out: Option<Vec<Obj>> = None;
            for (at, item) in items.iter().enumerate() {
                if let Some(item) = without_entries(item, marked, dropped) {
                    out.get_or_insert_with(|| (**items).clone())[at] = item;
                }
            }
            out.map(|items| Obj::Array(Arc::new(items)))
        }
        _ => None,
    }
}

/// Whether a stream says itself that it holds drawing operators: a form, a tiling pattern.
fn is_drawing(store: &ObjectStore, dict: &Dict) -> bool {
    store.lookup(dict, "Subtype").is_some_and(|kind| kind.is_name("Form")) || dict.has("PatternType") || dict.has("Resources")
}

/// Whether a stream says itself that it holds no drawing operators: image samples, a font program, a function, a mesh, a
/// character map, an attached file, metadata.
fn is_data_stream(store: &ObjectStore, dict: &Dict) -> bool {
    let named = |key: &str, values: &[&str]| store.lookup(dict, key).and_then(Obj::as_name).is_some_and(|name| values.contains(&name));
    if is_drawing(store, dict) {
        return false;
    }
    named("Subtype", &["Image", "Type1C", "CIDFontType0C", "OpenType"])
        || named("Type", &["EmbeddedFile", "Metadata", "CMap"])
        || ["Length1", "FunctionType", "ShadingType", "HalftoneType"].iter().any(|key| dict.has(key))
}

/// How many bytes the zlib stream `data` holds; `None` when it is damaged or cut off. The reader's own decoder gives what
/// comes before the damage and does not tell.
fn inflated_length(data: &[u8], limit: usize) -> Option<u64> {
    let limit = u64::try_from(limit).unwrap_or(u64::MAX);
    std::io::copy(&mut DeflateDecoder::new(data.get(2..)?).take(limit), &mut std::io::sink()).ok()
}

/// The decoded bytes of a stream, `None` when they are not all known.
fn readable_bytes(stream: &PdfStream, guard: &Guard) -> Result<Option<Vec<u8>>, PdfError> {
    let limit = guard.budget().max_bytes;
    let mut bytes = stream.raw().to_vec();
    for spec in stream.chain() {
        guard.check_now()?;
        if bytes.is_empty() {
            break;
        }
        let name = spec.name.as_str();
        let length = match name {
            "Fl" | "FlateDecode" => match inflated_length(&bytes, limit) {
                Some(length) => length,
                None => return Ok(None),
            },
            "LZW" | "LZWDecode" => {
                let early_change =
                    spec.params.as_ref().and_then(|params| params.get_raw("EarlyChange")).and_then(Obj::as_num).map_or(1, |change| change as i64);
                if !mixdog_pdf_codec::lzw::is_whole(&bytes, early_change, limit) {
                    return Ok(None);
                }
                1
            }
            "A85" | "ASCII85Decode" | "AHx" | "ASCIIHexDecode" | "RL" | "RunLengthDecode" | "BrotliDecode" => 1,
            _ => return Ok(None),
        };
        bytes = match CodecFilters.decode(name, &bytes, spec.params.as_deref(), None, limit) {
            Ok(Some(out)) if length == 0 || !out.is_empty() => out,
            Err(PdfError::Cancelled) => return Err(PdfError::Cancelled),
            _ => return Ok(None),
        };
    }
    Ok(Some(bytes))
}

/// The kinds of resources a content draws by name.
const DRAWN_BY_NAME: [&str; 4] = ["XObject", "Pattern", "ExtGState", "Font"];

/// Names of resources, each with its kind out of [`DRAWN_BY_NAME`].
type Names = HashSet<(&'static str, Arc<str>)>;

/// The names of what the content in `streams` draws, the operands of `Do`, and of the patterns, graphics states and fonts it
/// selects; `None` when it cannot be told, because a stream cannot be read for sure or says something the reader does not
/// know.
fn names_in(streams: &[&PdfStream], guard: &Arc<Guard>) -> Result<Option<Names>, PdfError> {
    let mut content = Vec::new();
    for stream in streams {
        let Some(bytes) = readable_bytes(stream, guard)? else {
            return Ok(None);
        };
        content.extend(bytes);
        content.push(b'\n');
    }
    match drawn_names(content, guard) {
        Err(PdfError::Cancelled) => Err(PdfError::Cancelled),
        Err(_) => Ok(None),
        Ok(names) => Ok(names),
    }
}

/// Whether `image`, read out of `content`, ends where its data does: an `EI` follows it and none is in it. The reader goes on
/// to a later `EI`, or to the end, when it does not know what follows the first one.
fn ends_at_its_end(image: &PdfStream, content: &[u8]) -> bool {
    let ends = |bytes: &[u8]| bytes.starts_with(b"EI") && bytes.get(2).is_none_or(|byte| special_char(i32::from(*byte)) != 0);
    let data = image.raw();
    let behind = content.get(image.end()..).unwrap_or_default();
    let space = behind.iter().take_while(|byte| special_char(i32::from(**byte)) == 1).count();
    ends(&behind[space..]) && !(0..data.len()).any(|at| ends(&data[at..]))
}

/// Whether an operator stands inside an array or a dictionary, whose end is missing then.
fn holds_operator(operand: &Obj) -> bool {
    match operand {
        Obj::Cmd(_) => true,
        Obj::Array(items) => items.iter().any(holds_operator),
        Obj::Dict(dict) => dict.iter().any(|(_, value)| holds_operator(value)),
        _ => false,
    }
}

fn drawn_names(content: Vec<u8>, guard: &Arc<Guard>) -> Result<Option<Names>, PdfError> {
    let known = known_commands();
    let content = ByteStream::from_vec(content);
    let lexer = Lexer::with_known_commands(content.clone(), guard.clone(), Some(known.clone()));
    let mut parser = Parser::new(lexer, None, false, false)?;
    let mut names = Names::new();
    let mut operands: Vec<Obj> = Vec::new();
    loop {
        match parser.get_obj(None)? {
            Obj::Eof => return Ok((!parser.overran()).then_some(names)),
            Obj::Cmd(command) if &*command == "Do" => {
                let Some(Obj::Name(name)) = operands.pop() else {
                    return Ok(None);
                };
                names.insert(("XObject", name));
                operands.clear();
            }
            Obj::Cmd(command) if known.contains_key(&*command) => {
                let kind = match &*command {
                    "scn" | "SCN" => Some("Pattern"),
                    "gs" => Some("ExtGState"),
                    "Tf" => Some("Font"),
                    _ => None,
                };
                if kind == Some("Font") {
                    // Its size stands behind the font.
                    operands.pop();
                }
                if let (Some(kind), Some(Obj::Name(name))) = (kind, operands.pop()) {
                    names.insert((kind, name));
                }
                operands.clear();
            }
            Obj::Cmd(_) => return Ok(None),
            Obj::Stream(image) if !ends_at_its_end(&image, content.data()) => return Ok(None),
            other if holds_operator(&other) => return Ok(None),
            other => operands.push(other),
        }
    }
}

fn resources_of<'a>(store: &'a ObjectStore, dict: &'a Dict) -> Option<&'a Arc<Dict>> {
    store.lookup(dict, "Resources").and_then(Obj::as_dict)
}

/// The dictionary of `resources` with the resources of the `kind`.
fn pool_of<'a>(store: &'a ObjectStore, resources: &'a Dict, kind: &str) -> Option<&'a Arc<Dict>> {
    store.lookup(resources, kind).and_then(Obj::as_dict)
}

/// The glyphs of a Type 3 font.
fn glyphs_of(store: &ObjectStore, font: &Dict) -> Vec<Ref> {
    let glyphs = store.lookup(font, "CharProcs").and_then(Obj::as_dict);
    glyphs.into_iter().flat_map(|glyphs| glyphs.iter()).filter_map(|(_, glyph)| glyph.as_ref_value()).collect()
}

/// What a graphics state or font selected with `resources` draws with: the group of its soft mask, the glyphs of a Type 3
/// font.
fn drawn_with(store: &ObjectStore, dict: &Dict, resources: Option<&Arc<Dict>>) -> Vec<Painting> {
    let mask = store.lookup(dict, "SMask").and_then(Obj::as_dict);
    let group = mask.and_then(|mask| mask.get_raw("G")).and_then(Obj::as_ref_value);
    let font = resources_of(store, dict);
    let glyphs = glyphs_of(store, dict).into_iter().map(|glyph| Painting::glyph(glyph, font, resources));
    group.into_iter().map(|group| Painting::of(group, resources.cloned())).chain(glyphs).collect()
}

/// The dictionaries of what is drawn by name in all resource dictionaries, by where they are, and the streams that are used
/// as a drawing and need not say so: the appearances of an annotation, the glyphs of Type 3 fonts with the resources of
/// each font that has them.
#[derive(Default)]
struct Pools {
    dicts: HashMap<*const Dict, (&'static str, Arc<Dict>)>,
    drawings: HashSet<Ref>,
    glyphs: HashMap<Ref, Vec<Option<Arc<Dict>>>>,
}

impl Pools {
    fn collect(&mut self, store: &ObjectStore, obj: &Obj) {
        if let Some(dict) = obj.dict_or_stream_dict() {
            for key in ["Resources", "DR"] {
                if let Some(Obj::Dict(resources)) = store.lookup(dict, key) {
                    for kind in DRAWN_BY_NAME {
                        self.dicts.extend(pool_of(store, resources, kind).map(|pool| (Arc::as_ptr(pool), (kind, pool.clone()))));
                    }
                }
            }
            for glyph in glyphs_of(store, dict) {
                self.glyphs.entry(glyph).or_default().push(resources_of(store, dict).cloned());
            }
            if let Some(Obj::Dict(drawings)) = store.lookup(dict, "AP") {
                for (_, drawing) in drawings.iter() {
                    self.drawings.extend(drawing.as_ref_value());
                    // An appearance of several states.
                    if let Some(Obj::Dict(states)) = store.resolve(drawing) {
                        self.drawings.extend(states.iter().filter_map(|(_, state)| state.as_ref_value()));
                    }
                }
            }
            dict.iter().for_each(|(_, value)| self.collect(store, value));
        } else if let Obj::Array(items) = obj {
            items.iter().for_each(|item| self.collect(store, item));
        }
    }

    /// `stream`, which no name leads to, as what it is used for.
    fn unnamed(&self, stream: Ref) -> Vec<Painting> {
        match self.glyphs.get(&stream) {
            Some(fonts) => fonts.iter().map(|font| Painting::glyph(stream, font.as_ref(), None)).collect(),
            None => vec![Painting::of(stream, None)],
        }
    }

    /// The ones of `wanted` that `obj` refers to other than as a resource drawn by name.
    fn referred_outside(&self, obj: &Obj, wanted: &HashSet<Ref>, found: &mut HashSet<Ref>) {
        match obj {
            Obj::Ref(r) if wanted.contains(r) => {
                found.insert(*r);
            }
            Obj::Array(items) => items.iter().for_each(|item| self.referred_outside(item, wanted, found)),
            _ => {
                if let Some(dict) = obj.dict_or_stream_dict() {
                    let is_pool = self.dicts.contains_key(&Arc::as_ptr(dict));
                    let values = dict.iter().map(|(_, value)| value).filter(|value| !is_pool || value.as_ref_value().is_none());
                    values.for_each(|value| self.referred_outside(value, wanted, found));
                }
            }
        }
    }
}

/// Something to read for what it paints: the streams of one page's content, or one other stream.
struct Painting {
    streams: Vec<Ref>,
    is_page: bool,
    is_glyph: bool,
    /// The resources of the page, or of what paints the stream, the nearest first; none when these are not known.
    around: Vec<Arc<Dict>>,
}

impl Painting {
    fn of(stream: Ref, painter: Option<Arc<Dict>>) -> Self {
        Painting { streams: vec![stream], is_page: false, is_glyph: false, around: painter.into_iter().collect() }
    }

    /// A glyph is drawn with the resources of its font, or those of the page when the font has none.
    fn glyph(stream: Ref, font: Option<&Arc<Dict>>, page: Option<&Arc<Dict>>) -> Self {
        Painting { streams: vec![stream], is_page: false, is_glyph: true, around: font.into_iter().chain(page).cloned().collect() }
    }
}

/// An element of the structure tree: the page its content is on when that does not say, and whether it has content on a
/// removed page and on another one, the elements below it included.
struct Element {
    dict: Arc<Dict>,
    parent: Option<usize>,
    page: Option<Ref>,
    gone: bool,
    stays: bool,
}

impl PdfDocument {
    /// What of the pages that are no longer part of the document had to stay in it since the last call, because it cannot be
    /// told from what the pages that stay use.
    pub fn take_left_behind(&mut self) -> LeftBehind {
        std::mem::take(&mut self.left_behind)
    }

    /// Everything the document is made of: what its trailer and the pages `beside` the page tree lead to.
    fn live_objects(&self, beside: &[Ref]) -> HashSet<Ref> {
        let trailer = &self.store.trailer;
        let mut starts: Vec<Obj> = [trailer.root, trailer.encrypt, trailer.info].into_iter().flatten().chain(beside.iter().copied()).map(Obj::Ref).collect();
        starts.extend(trailer.id.clone());
        reachable(&self.store, starts, true)
    }

    /// The resource dictionaries of `pages`, each once however many pages share it.
    fn page_resources(&self, pages: &[Ref]) -> Vec<Arc<Dict>> {
        let mut seen = HashSet::new();
        pages
            .iter()
            .filter_map(|page| self.inherited(*page, "Resources").and_then(Obj::as_dict))
            .filter(|resources| seen.insert(Arc::as_ptr(resources)))
            .cloned()
            .collect()
    }

    /// Everything that belongs to `pages` or that they use, the resources they inherit included.
    fn page_objects(&self, pages: &[Ref]) -> HashSet<Ref> {
        let mut starts: Vec<Obj> = self.page_resources(pages).into_iter().map(Obj::Dict).collect();
        for page in pages {
            if let Some(dict) = self.store.dict(*page) {
                starts.extend(dict.iter().filter(|(key, _)| !matches!(*key, "Parent" | "Resources")).map(|(_, value)| value.clone()));
                starts.extend(dict.get_raw("Resources").and_then(Obj::as_ref_value).map(Obj::Ref));
            }
        }
        reachable(&self.store, starts, false)
    }

    /// The images, forms and tiling patterns the resource dictionaries of `pages` name.
    fn page_drawings(&self, pages: &[Ref]) -> HashSet<Ref> {
        let mut seen = HashSet::new();
        let mut found = HashSet::new();
        for resources in self.page_resources(pages) {
            for pool in DRAWN_BY_NAME.into_iter().filter_map(|kind| pool_of(&self.store, &resources, kind)) {
                if seen.insert(Arc::as_ptr(pool)) {
                    let refs = pool.iter().filter_map(|(_, value)| value.as_ref_value());
                    found.extend(refs.filter(|r| matches!(self.store.get(*r), Some(Obj::Stream(_)))));
                }
            }
        }
        found
    }

    /// Everything the resource dictionaries of `pages` lead to.
    fn resource_objects(&self, pages: &[Ref]) -> HashSet<Ref> {
        reachable(&self.store, self.page_resources(pages).into_iter().map(Obj::Dict).collect(), false)
    }

    /// Deletes `gone` and makes the references to them `null`: a number that is free again after a save may be given to
    /// another object, and a link must not lead there.
    fn delete_objects(&mut self, gone: &HashSet<Ref>) {
        if gone.is_empty() {
            return;
        }
        for r in gone {
            self.store.delete(*r);
        }
        let changed: Vec<(Ref, Obj)> = self.store.iter().filter_map(|(r, obj)| Some((r, without_references(obj, gone)?))).collect();
        for (r, obj) in changed {
            self.store.assign(r, obj);
        }
    }

    /// The content streams of `page`.
    fn page_contents(&self, page: Ref) -> Vec<Ref> {
        let Some(contents) = self.store.dict(page).and_then(|dict| dict.get_raw("Contents")) else {
            return Vec::new();
        };
        match self.store.resolve(contents) {
            Some(Obj::Array(items)) => items.iter().filter_map(Obj::as_ref_value).collect(),
            _ => contents.as_ref_value().into_iter().collect(),
        }
    }

    /// Deletes the ones of `candidates` that only resource dictionaries refer to and that nothing paints: neither `pages`
    /// nor another content stream among `users`. A name is looked up in the resources of the stream that says it, then in
    /// those of its painter. The ones a stream may paint that cannot be read, or whose name is in neither, stay and are
    /// counted, and so are those of a stream in `shared` that nothing selects (the group of a soft mask, the glyph of a
    /// font): a page that is gone may have been the only one to use it. These streams come back, for the caller to count
    /// the ones that stay.
    fn delete_unpainted(&mut self, candidates: &HashSet<Ref>, users: &HashSet<Ref>, pages: &[Ref], shared: &HashSet<Ref>) -> Result<HashSet<Ref>, WriteError> {
        let mut undecided: HashSet<Ref> = candidates.intersection(users).copied().collect();
        let store = &self.store;
        let mut pools = Pools::default();
        let mut elsewhere = HashSet::new();
        let in_use: Vec<&Obj> = store.iter().filter(|(r, obj)| users.contains(r) || has_type(store, obj, &["Page", "Pages"])).map(|(_, obj)| obj).collect();
        for obj in &in_use {
            self.guard.tick()?;
            pools.collect(store, obj);
        }
        for obj in &in_use {
            self.guard.tick()?;
            pools.referred_outside(obj, &undecided, &mut elsewhere);
        }
        let named: HashSet<Ref> = pools.dicts.values().flat_map(|(_, pool)| pool.iter()).filter_map(|(_, value)| value.as_ref_value()).collect();

        let mut open: Vec<Painting> = Vec::new();
        let mut contents = HashSet::new();
        for page in pages {
            let streams = self.page_contents(*page);
            contents.extend(streams.iter().copied());
            let around = self.inherited(*page, "Resources").and_then(Obj::as_dict).cloned().into_iter().collect();
            open.push(Painting { streams, is_page: true, is_glyph: false, around });
        }
        // The streams that are not painted by name: those without resources wait for a painter that has some, and those of
        // which it cannot be told whether they are used come last.
        let mut without_resources = Vec::new();
        let mut unsure = Vec::new();
        for r in users.iter().filter(|r| !undecided.contains(*r) && !contents.contains(*r)) {
            if let Some(Obj::Stream(stream)) = store.get(*r)
                && (is_drawing(store, &stream.dict) || pools.drawings.contains(r) || pools.glyphs.contains_key(r))
            {
                for painting in pools.unnamed(*r) {
                    let list = if shared.contains(r) {
                        &mut unsure
                    } else if stream.dict.has("Resources") || !painting.around.is_empty() {
                        &mut open
                    } else {
                        &mut without_resources
                    };
                    list.push(painting);
                }
            }
        }
        if undecided.is_empty() && unsure.is_empty() {
            return Ok(HashSet::new());
        }
        undecided.retain(|r| {
            let used = elsewhere.contains(r) || !named.contains(r);
            if used {
                open.extend(pools.unnamed(*r));
            }
            !used
        });

        let mut later = vec![unsure, without_resources];
        let mut names_of: HashMap<Vec<Ref>, Option<Names>> = HashMap::new();
        let mut read: HashSet<(Vec<Ref>, Vec<*const Dict>)> = HashSet::new();
        let mut unplaced: HashMap<&str, HashSet<Arc<str>>> = HashMap::new();
        // The resources of what cannot be read, by the dictionary they have of a kind.
        let mut unread: HashMap<*const Dict, (Arc<Dict>, Arc<Dict>)> = HashMap::new();
        let mut any = self.encrypted;
        let mut left = 0;
        let mut unselected = HashSet::new();
        let mut doubtful = false;
        loop {
            while let Some(Painting { streams, is_page, is_glyph, around }) = open.pop() {
                self.guard.tick()?;
                let found: Vec<&PdfStream> = streams
                    .iter()
                    .filter_map(|r| match store.get(*r) {
                        Some(Obj::Stream(stream)) if is_page || !is_data_stream(store, &stream.dict) => Some(&**stream),
                        _ => None,
                    })
                    .collect();
                let own = found.first().filter(|_| !is_page).and_then(|stream| resources_of(store, &stream.dict)).cloned();
                let mut scopes = around;
                if let Some(own) = own {
                    // The reader passes over the resources a glyph has of its own.
                    scopes.insert(if is_glyph { scopes.len() } else { 0 }, own);
                }
                if found.is_empty() || !read.insert((streams.clone(), scopes.iter().map(Arc::as_ptr).collect())) {
                    continue;
                }
                let names: &Option<Names> = match names_of.entry(streams) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => entry.insert(names_in(&found, &self.guard)?),
                };
                let Some(names) = names else {
                    any |= scopes.is_empty();
                    for resources in scopes {
                        for pool in DRAWN_BY_NAME.into_iter().filter_map(|kind| pool_of(store, &resources, kind).cloned()) {
                            unread.entry(Arc::as_ptr(&pool)).or_insert((pool, resources.clone()));
                        }
                    }
                    continue;
                };
                for (kind, name) in names {
                    self.guard.tick()?;
                    match scopes.iter().find_map(|resources| pool_of(store, resources, kind)?.get_raw(name)) {
                        Some(value) => {
                            if let Some(Obj::Dict(selected)) = store.resolve(value) {
                                open.extend(drawn_with(store, selected, scopes.first()));
                            }
                            let Some(target) = value.as_ref_value() else {
                                continue;
                            };
                            if undecided.remove(&target) && doubtful {
                                left += 1;
                            }
                            open.push(Painting::of(target, scopes.first().cloned()));
                        }
                        // A page has no other resources than its own.
                        None if is_page && !scopes.is_empty() => {}
                        None => {
                            unplaced.entry(*kind).or_default().insert(name.clone());
                        }
                    }
                }
            }
            if let Some(list) = later.pop() {
                doubtful = later.is_empty();
                let painted: HashSet<Ref> = read.iter().flat_map(|(streams, _)| streams.iter().copied()).collect();
                open.extend(list.into_iter().filter(|painting: &Painting| painting.streams.iter().all(|r| !painted.contains(r))));
                if doubtful {
                    unselected.extend(open.iter().flat_map(|painting| painting.streams.iter().copied()));
                }
                continue;
            }
            let mut next: Vec<(Ref, Option<Arc<Dict>>)> = Vec::new();
            for (_, (pool, resources)) in unread.drain() {
                next.extend(pool.iter().filter_map(|(_, value)| Some((value.as_ref_value()?, Some(resources.clone())))));
            }
            if any {
                next.extend(undecided.iter().map(|r| (*r, None)));
            }
            for (names, pool) in pools.dicts.values().filter_map(|(kind, pool)| Some((unplaced.get(kind)?, pool))) {
                self.guard.tick()?;
                next.extend(pool.iter().filter(|(name, _)| names.contains(*name)).filter_map(|(_, value)| Some((value.as_ref_value()?, None))));
            }
            unplaced.clear();
            next.retain(|(r, _)| undecided.remove(r));
            if next.is_empty() {
                break;
            }
            left += next.len();
            open = next.into_iter().map(|(r, painter)| Painting::of(r, painter)).collect();
        }
        self.left_behind.images += left;
        self.delete_objects(&undecided);
        Ok(unselected)
    }

    /// Counts the ones of `streams` that are still in the document.
    fn count_left(&mut self, streams: &HashSet<Ref>) {
        self.left_behind.images += streams.iter().filter(|r| self.store.get(**r).is_some()).count();
    }

    /// Deletes the ones of `candidates` that neither the document nor the pages `beside` its page tree lead to.
    fn delete_unreachable(&mut self, candidates: HashSet<Ref>, beside: &[Ref]) {
        let live = self.live_objects(beside);
        self.delete_objects(&candidates.difference(&live).copied().collect());
    }

    /// Deletes what `dropped` leads to and neither the document nor the pages `beside` its page tree do.
    pub(super) fn delete_unused(&mut self, dropped: Vec<Obj>, beside: &[Ref]) {
        if !dropped.is_empty() {
            self.delete_unreachable(reachable(&self.store, dropped, false), beside);
        }
    }

    /// The structure tree from the top down, and the elements on a page of `removed` that it does not list. The links of the
    /// references on such a page that lead to a stream, a drawing of the page, go to `marked`.
    fn structure_elements(&self, removed: &HashSet<Ref>, annotations: &HashSet<Ref>, marked: &mut Marked) -> Result<Vec<Element>, WriteError> {
        let page_of = |dict: &Dict| dict.get_raw("Pg").and_then(Obj::as_ref_value);
        let on_removed = |dict: &Dict| page_of(dict).is_some_and(|page| removed.contains(&page));
        let mut open: Vec<(Arc<Dict>, Option<usize>, Option<Ref>)> =
            self.store.iter().filter_map(|(_, obj)| obj.as_dict()).filter(|dict| on_removed(dict)).map(|dict| (dict.clone(), None, None)).collect();
        let catalog = self.store.trailer.root.and_then(|root| self.store.dict(root));
        if let Some(Obj::Dict(root)) = catalog.and_then(|catalog| self.store.lookup(catalog, "StructTreeRoot")) {
            open.push((root.clone(), None, None));
        }
        let mut elements: Vec<Element> = Vec::new();
        let mut seen = HashSet::new();
        while let Some((dict, parent, inherited)) = open.pop() {
            self.guard.tick()?;
            if !seen.insert(Arc::as_ptr(&dict)) {
                continue;
            }
            let page = page_of(&dict).or(inherited);
            let is_gone = |page: Option<Ref>| page.map(|page| removed.contains(&page));
            let mut covers: Vec<Option<bool>> = vec![is_gone(page_of(&dict))];
            let kids = match self.store.lookup(&dict, "K") {
                Some(Obj::Array(items)) => (**items).clone(),
                other => other.cloned().into_iter().collect(),
            };
            for kid in &kids {
                match self.store.resolve(kid) {
                    Some(Obj::Num(_)) => covers.push(is_gone(page)),
                    Some(Obj::Dict(kid)) => match self.store.lookup(kid, "Type").and_then(Obj::as_name) {
                        Some("MCR" | "OBJR") => {
                            let on_annotation = kid.get_raw("Obj").and_then(Obj::as_ref_value).is_some_and(|object| annotations.contains(&object));
                            let gone = if on_annotation { Some(true) } else { is_gone(page_of(kid).or(page)) };
                            covers.push(gone);
                            if gone == Some(true) {
                                let links = STRUCTURE_LINKS.into_iter().filter(|key| matches!(self.store.lookup(kid, key), Some(Obj::Stream(_))));
                                marked.entry(Arc::as_ptr(kid)).or_default().extend(links);
                            }
                        }
                        _ => open.push((kid.clone(), Some(elements.len()), page)),
                    },
                    _ => {}
                }
            }
            elements.push(Element { dict, parent, page, gone: covers.contains(&Some(true)), stays: covers.contains(&Some(false)) });
        }
        for at in (0..elements.len()).rev() {
            let (gone, stays) = (elements[at].gone, elements[at].stays);
            if let Some(parent) = elements[at].parent {
                elements[parent].gone |= gone;
                elements[parent].stays |= stays;
            }
        }
        Ok(elements)
    }

    /// Takes the text and the drawings of the pages in `removed` out of the structure tree. An element that covers another page, too, keeps
    /// its text and is counted.
    fn clear_structure_text(&mut self, removed: &HashSet<Ref>, annotations: &HashSet<Ref>) -> Result<(), WriteError> {
        let mut marked = Marked::new();
        let elements = self.structure_elements(removed, annotations, &mut marked)?;
        let mut texts = 0;
        let mut only_removed: Vec<bool> = Vec::with_capacity(elements.len());
        for element in &elements {
            let on_removed = element.page.is_some_and(|page| removed.contains(&page));
            let whole = if element.gone || element.stays {
                element.gone && !element.stays
            } else {
                on_removed || element.parent.is_some_and(|parent| only_removed[parent])
            };
            only_removed.push(whole);
            if whole {
                marked.entry(Arc::as_ptr(&element.dict)).or_default().extend(STRUCTURE_TEXT);
            } else if element.gone {
                // The title of a chapter is no page's own; that of an element named on the removed page may be.
                let titled_there = element.dict.has("Pg") && on_removed;
                texts += usize::from(STRUCTURE_TEXT.iter().any(|key| element.dict.has(key) && (*key != "T" || titled_there)));
            }
        }
        self.left_behind.texts += texts;
        if marked.is_empty() {
            return Ok(());
        }
        let mut dropped = Vec::new();
        let changed: Vec<(Ref, Obj)> = self.store.iter().filter_map(|(r, obj)| Some((r, without_entries(obj, &marked, &mut dropped)?))).collect();
        for (r, obj) in changed {
            self.store.assign(r, obj);
        }
        self.delete_unused(dropped, &[]);
        Ok(())
    }

    /// Deletes the pages of `removed` that are not in the page tree, with everything only they used. What still refers
    /// to such a page (a link, a bookmark) refers to nothing afterwards.
    pub fn discard_pages(&mut self, removed: &[Ref]) -> Result<(), WriteError> {
        let kept: HashSet<Ref> = self.pages().into_iter().collect();
        let removed: Vec<Ref> = removed.iter().filter(|page| !kept.contains(*page)).copied().collect();
        if removed.is_empty() {
            return Ok(());
        }
        let used = self.page_objects(&removed);
        let drawings = self.page_drawings(&removed);
        let shared = self.resource_objects(&removed);
        let placed = self.placed_annotations();
        let annotations: HashSet<Ref> =
            removed.iter().flat_map(|page| self.page_annotations(*page)).filter_map(|entry| entry.as_ref_value()).filter(|r| !placed.contains(r)).collect();
        let mut gone: HashSet<Ref> = removed.into_iter().collect();
        self.clear_structure_text(&gone, &annotations)?;
        gone.extend(annotations);
        self.delete_objects(&gone);

        let live = self.live_objects(&[]);
        let unselected = self.delete_unpainted(&drawings, &live, &self.pages(), &shared)?;
        self.delete_unreachable(used, &[]);
        self.count_left(&unselected);
        Ok(())
    }

    /// Deletes the images, forms and patterns that the resources of the copied `pages` name and that no content of these pages
    /// paints, with everything only they used.
    pub fn drop_unpainted_xobjects(&mut self, pages: &[Ref]) -> Result<(), WriteError> {
        let drawings = self.page_drawings(pages);
        let shared = self.resource_objects(pages);
        let used = reachable(&self.store, drawings.iter().map(|r| Obj::Ref(*r)).collect(), false);
        let users = self.page_objects(pages);
        let unselected = self.delete_unpainted(&drawings, &users, pages, &shared)?;
        self.delete_unreachable(used, &[]);
        self.count_left(&unselected);
        Ok(())
    }
}
