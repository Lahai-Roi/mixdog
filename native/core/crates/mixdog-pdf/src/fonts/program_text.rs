//! The text of the codes of a CID font the file says nothing about: a font with no `/ToUnicode`, no predefined CMap and
//! none of the Adobe CJK orderings, or a code its `/ToUnicode` leaves out. pdf.js reads each as the character of that
//! number; the codes of such a font are mostly glyph ids, and the page then reads as letters nobody wrote. The embedded
//! program often knows better: its `cmap` table (or its glyph names) leads from the glyph back to the character. A glyph
//! id of a program that does not say is unreadable, and its text is U+FFFD. A writer may also have numbered the glyphs by
//! their characters. The codes are not read as characters when most glyphs whose character is known have another number.
//! A program that knows no character of any glyph does not tell the two kinds apart: its codes are read as pdf.js does,
//! which is right for the one and wrong letters for the other, but for the control characters it draws something for.

use std::collections::{BTreeMap, BTreeSet};

use super::data::{self, glyphlist::GLYPHS_UNICODE};
use crate::fontfile::cff::{Cff, CffProperties, CharsetEntry, read_cff_font};
use crate::fontfile::truetype::TrueTypeFont;

/// What a code reads as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CodeText {
    /// The character of its own number: it is that character, or nothing shows that it is not.
    Itself,
    Character(char),
    Unreadable,
}

/// The characters an embedded font program gives its glyphs.
#[derive(Debug, Default)]
pub(super) struct ProgramText {
    /// The glyph of each character of the `cmap` table.
    characters: BTreeMap<u32, u32>,
    /// The character of each glyph, by what a CID selects it with (the glyph id, or the CID of a CID-keyed CFF).
    glyphs: BTreeMap<u32, Option<char>>,
    /// Most glyphs whose character is known have another number.
    numbered_otherwise: bool,
    /// The numbers of control characters under which something is drawn, which no text has as characters.
    drawn_controls: BTreeSet<u32>,
}

/// How long the outline of a CFF glyph is at least; a blank one is its width and an `endchar`.
const MIN_CFF_OUTLINE: usize = 9;

/// Whether no writing has the character numbered `id`: a control character. Glyph 0 is the missing glyph in every font.
fn is_control_id(id: u32) -> bool {
    matches!(id, 1..=0x1f | 0x7f..=0x9f)
}

/// The character `code` stands for, unless it tells a reader nothing (a control or a private-use character).
fn readable(code: i64) -> Option<char> {
    u32::try_from(code).ok().and_then(char::from_u32).filter(|c| !c.is_control() && !matches!(*c, '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{10ffff}'))
}

fn is_cjk_radical(c: char) -> bool {
    matches!(c, '\u{2e80}'..='\u{2fdf}')
}

impl ProgramText {
    /// Reads `file`, an sfnt or a bare CFF; `None` for a program that is neither or cannot be read.
    pub(super) fn read(file: &[u8], font_name: &str, is_sfnt: bool) -> Option<Self> {
        if !is_sfnt {
            let cff = read_cff_font(file, &mut CffProperties::default()).ok()?;
            let mut text = ProgramText::default();
            text.add_glyphs(cff.char_string_count, Some(&cff), &BTreeMap::new(), &[], None);
            return Some(text);
        }
        let ttf = TrueTypeFont::parse(file, font_name).ok()?;
        let cff = ttf.table_data("CFF ").and_then(|data| read_cff_font(data, &mut CffProperties::default()).ok());
        let from_cff = cff.as_ref().map(|cff| i32::try_from(cff.char_string_count).unwrap_or(i32::MAX));
        let info = ttf.glyph_info(from_cff).ok()?;
        let count = info.num_glyphs;
        let mut text = ProgramText::default();
        let mut by_glyph: BTreeMap<u32, char> = BTreeMap::new();
        if let Ok(cmap) = ttf.read_cmap_table(false, true) {
            // A Macintosh subtable has Mac OS Roman codes, which are Unicode in the ASCII range only.
            let last = if cmap.platform_id == 1 { 0x7e } else { 0x10_ffff };
            for mapping in cmap.mappings.iter().filter(|mapping| mapping.char_code <= last) {
                let (Some(character), Ok(glyph @ 1..)) = (readable(mapping.char_code), u32::try_from(mapping.glyph_id)) else {
                    continue;
                };
                text.characters.insert(u32::from(character), glyph);
                // One glyph often serves a CJK radical and the ideograph of the same shape, which is what texts use.
                let kept = by_glyph.entry(glyph).or_insert(character);
                if is_cjk_radical(*kept) {
                    *kept = character;
                }
            }
        }
        let names = ttf.read_post_script_table(count).and_then(|post| post.glyph_names).unwrap_or_default();
        text.add_glyphs(usize::try_from(count).unwrap_or(0), cff.as_ref(), &by_glyph, &names, info.missing_glyphs.as_deref());
        Some(text)
    }

    /// `blank` tells for each glyph of a TrueType program whether it has no outline.
    fn add_glyphs(&mut self, count: usize, cff: Option<&Cff>, by_glyph: &BTreeMap<u32, char>, names: &[Option<String>], blank: Option<&[bool]>) {
        // Glyph 0 is what a character the font lacks is drawn with, and stands for none.
        self.glyphs.insert(0, None);
        let (mut same, mut other) = (0usize, 0usize);
        for glyph in 1..count {
            let entry = cff.and_then(|cff| cff.charset.charset.get(glyph));
            let id = match entry {
                Some(CharsetEntry::Cid(cid)) => *cid,
                _ => glyph as u32,
            };
            let name = match entry {
                Some(CharsetEntry::Name(name)) => name.as_deref(),
                _ => names.get(glyph).and_then(Option::as_deref),
            };
            let named = || readable(i64::from(data::get_unicode_for_glyph(name?, &GLYPHS_UNICODE)?));
            let character = by_glyph.get(&(glyph as u32)).copied().or_else(named);
            let drawn = match (cff, blank) {
                (Some(cff), _) => cff.char_strings.object_length(glyph).is_some_and(|length| length >= MIN_CFF_OUTLINE),
                (None, Some(blank)) => blank.get(glyph) == Some(&false),
                (None, None) => false,
            };
            match character {
                Some(character) if u32::from(character) == id => same += 1,
                Some(_) => other += 1,
                None if drawn && is_control_id(id) => {
                    self.drawn_controls.insert(id);
                }
                None => {}
            }
            self.glyphs.insert(id, character);
        }
        self.numbered_otherwise = other > same;
    }

    /// The text of the character code `code`, which the font's CMap makes the CID `cid`. `cid_to_gid` is the font's own
    /// `CIDToGIDMap`; a writer that has one chose the CIDs, and may have chosen the characters.
    pub(super) fn of_code(&self, code: u32, cid: u32, cid_to_gid: Option<&BTreeMap<u32, u32>>) -> CodeText {
        let glyph = match cid_to_gid {
            None => cid,
            Some(map) => match map.get(&cid) {
                Some(glyph) => *glyph,
                None => return CodeText::Itself,
            },
        };
        if self.characters.get(&code) == Some(&glyph) {
            return CodeText::Itself;
        }
        match self.glyphs.get(&glyph) {
            Some(Some(character)) => CodeText::Character(*character),
            Some(None) if code == glyph && (glyph == 0 || self.numbered_otherwise || self.drawn_controls.contains(&glyph)) => CodeText::Unreadable,
            _ => CodeText::Itself,
        }
    }
}
