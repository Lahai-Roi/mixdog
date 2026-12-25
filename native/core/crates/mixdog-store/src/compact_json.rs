//! Shared zstd-compressed JSON slab storage for cold/finished session maps and summaries.
//! Keeps finished-session heap under ~100 bytes per map while preserving 100% exact JSON fidelity.

use std::borrow::Cow;
use std::sync::Arc;

use serde_json::Map;
use serde_json::Value;

const SLAB_PAGE_BYTES: usize = 128 * 1024;

#[derive(Debug)]
struct SlabPage {
    bytes: Box<[u8]>,
    original_len: usize,
}

impl SlabPage {
    fn pack(raw: &[u8]) -> Arc<Self> {
        let packed = zstd::bulk::compress(raw, 3).ok().filter(|p| p.len() < raw.len());
        Arc::new(Self { bytes: packed.map_or_else(|| raw.into(), Vec::into_boxed_slice), original_len: raw.len() })
    }

    fn unpack(&self) -> Cow<'_, [u8]> {
        if self.bytes.len() == self.original_len {
            Cow::Borrowed(&self.bytes)
        } else {
            Cow::Owned(zstd::bulk::decompress(&self.bytes, self.original_len).expect("internally compressed JSON slab"))
        }
    }
}

/// 16-byte handle to a JSON object stored inside a shared zstd-compressed [`SlabPage`].
#[derive(Clone, Debug)]
pub struct SlabRow {
    page: Arc<SlabPage>,
    start: u32,
    end: u32,
}

impl SlabRow {
    /// Packs a single standalone map (used when adding one cold entry outside a batch).
    pub fn pack_one(map: &Map<String, Value>) -> Self {
        let raw = serde_json::to_vec(map).expect("JSON map serializes");
        let len = u32::try_from(raw.len()).expect("JSON map fits u32");
        Self { page: SlabPage::pack(&raw), start: 0, end: len }
    }

    pub fn decode(&self) -> Map<String, Value> {
        let unpacked = self.page.unpack();
        serde_json::from_slice(&unpacked[self.start as usize..self.end as usize]).expect("internally encoded JSON map")
    }

    pub fn decode_with<'a>(&'a self, reader: &mut SlabReader<'a>) -> Map<String, Value> {
        serde_json::from_slice(reader.bytes(self)).expect("internally encoded JSON map")
    }

    /// Reads the raw UTF-8 slice stored in this slab row via `reader` without parsing JSON.
    pub fn as_str_with<'r, 'a>(&'a self, reader: &'r mut SlabReader<'a>) -> &'r str {
        std::str::from_utf8(reader.bytes(self)).expect("internally stored UTF-8 slab slice")
    }

    /// The page the row is in, by address, and the bytes that page holds.
    #[cfg(test)]
    pub(crate) fn page(&self) -> (usize, usize) {
        (Arc::as_ptr(&self.page) as usize, self.page.bytes.len())
    }

    pub fn same_slice(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.page, &other.page) && self.start == other.start && self.end == other.end
    }
}

impl PartialEq for SlabRow {
    fn eq(&self, other: &Self) -> bool {
        if self.same_slice(other) {
            return true;
        }
        self.decode() == other.decode()
    }
}

/// Reuses the last inflated slab page across sequential reads.
#[derive(Default)]
pub struct SlabReader<'a> {
    current: Option<&'a SlabPage>,
    bytes: Cow<'a, [u8]>,
}

impl<'a> SlabReader<'a> {
    pub fn bytes(&mut self, row: &'a SlabRow) -> &[u8] {
        if !self.current.is_some_and(|p| std::ptr::eq(p, row.page.as_ref())) {
            self.current = None;
            self.bytes = Cow::Borrowed(&[]);
            self.bytes = row.page.unpack();
            self.current = Some(&row.page);
        }
        &self.bytes[row.start as usize..row.end as usize]
    }
}

/// Batches many JSON maps into shared 128 KiB zstd pages.
#[derive(Default)]
pub struct SlabPacker<K> {
    buf: Vec<u8>,
    pending: Vec<(K, u32, u32)>,
    out: Vec<(K, SlabRow)>,
}

impl<K> SlabPacker<K> {
    pub fn with_capacity(cap: usize) -> Self {
        Self { buf: Vec::new(), pending: Vec::new(), out: Vec::with_capacity(cap) }
    }

    pub fn push(&mut self, key: K, map: &Map<String, Value>) {
        let start = u32::try_from(self.buf.len()).expect("slab page offset fits u32");
        serde_json::to_writer(&mut self.buf, map).expect("JSON map serializes");
        let end = u32::try_from(self.buf.len()).expect("slab page offset fits u32");
        self.pending.push((key, start, end));
        if self.buf.len() >= SLAB_PAGE_BYTES {
            self.flush_page();
        }
    }

    pub fn push_bytes(&mut self, key: K, raw: &[u8]) {
        let start = u32::try_from(self.buf.len()).expect("slab page offset fits u32");
        self.buf.extend_from_slice(raw);
        let end = u32::try_from(self.buf.len()).expect("slab page offset fits u32");
        self.pending.push((key, start, end));
        if self.buf.len() >= SLAB_PAGE_BYTES {
            self.flush_page();
        }
    }

    fn flush_page(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let page = SlabPage::pack(&self.buf);
        for (key, start, end) in self.pending.drain(..) {
            self.out.push((key, SlabRow { page: page.clone(), start, end }));
        }
        self.buf.clear();
    }

    pub fn finish(mut self) -> Vec<(K, SlabRow)> {
        self.flush_page();
        self.out
    }
}

/// Either a live `Arc<Map>` (for active/hot sessions) or a compact [`SlabRow`] (for finished/cold sessions).
#[derive(Clone, Debug)]
pub enum CompactRow {
    Hot(Arc<Map<String, Value>>),
    Cold(SlabRow),
}

impl CompactRow {
    pub fn hot(map: Map<String, Value>) -> Self {
        Self::Hot(Arc::new(map))
    }

    pub fn cold(row: SlabRow) -> Self {
        Self::Cold(row)
    }

    pub fn to_arc(&self) -> Arc<Map<String, Value>> {
        match self {
            Self::Hot(arc) => arc.clone(),
            Self::Cold(slab) => Arc::new(slab.decode()),
        }
    }

    pub fn to_owned_map(&self) -> Map<String, Value> {
        match self {
            Self::Hot(arc) => (**arc).clone(),
            Self::Cold(slab) => slab.decode(),
        }
    }

    pub fn to_cow(&self) -> Cow<'_, Map<String, Value>> {
        match self {
            Self::Hot(arc) => Cow::Borrowed(arc.as_ref()),
            Self::Cold(slab) => Cow::Owned(slab.decode()),
        }
    }

    pub fn decode_with<'a>(&'a self, reader: &mut SlabReader<'a>) -> Cow<'a, Map<String, Value>> {
        match self {
            Self::Hot(arc) => Cow::Borrowed(arc.as_ref()),
            Self::Cold(slab) => Cow::Owned(slab.decode_with(reader)),
        }
    }
}

impl PartialEq for CompactRow {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Hot(a), Self::Hot(b)) => Arc::ptr_eq(a, b) || a == b,
            (Self::Cold(a), Self::Cold(b)) => a == b,
            (Self::Hot(a), Self::Cold(b)) => **a == b.decode(),
            (Self::Cold(a), Self::Hot(b)) => a.decode() == **b,
        }
    }
}
