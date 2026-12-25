//! Text extraction: how a font turns codes into characters (ToUnicode maps, encodings with differences, the named
//! encodings, composite fonts, an embedded TrueType program), how glyph widths and the text state decide the width of
//! an item, where an item sits under the text and current matrices, the order of the items, and right-to-left text.

use mixdog_pdf::document::{Document, OpenOptions};
use mixdog_pdf::fontfile::cff::{CffProperties, CharsetEntry, read_cff_font};
use mixdog_pdf::fontfile::truetype::TrueTypeFont;
use mixdog_pdf::inspect::{Detail, InspectOptions, inspect_pdf_buffer};
use mixdog_pdf::text::{TextContent, font_loader};

use crate::read_support::{FONT_RESOURCES, one_page, stream};

fn extract(content: &str, resources: &str, extra: &[(u32, Vec<u8>)]) -> TextContent {
    let document = Document::open(one_page(content, resources, extra), &OpenOptions::default()).expect("a document");
    let fonts = font_loader(&document);
    document.page(0).expect("a page").text_content(&document, &fonts).expect("the text")
}

fn strings(text: &TextContent) -> Vec<String> {
    text.items.iter().map(|item| item.text()).collect()
}

fn near(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

const DESCRIPTOR: &str =
    "<< /Type /FontDescriptor /FontName /CustomFont /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>";

/// A font of codes 1 to 3 with widths 500, 600, 700 whose characters come from `map` (`bfchar` lines).
fn mapped_font(map: &str) -> Vec<(u32, Vec<u8>)> {
    let cmap = format!(
        "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Test def /CMapType 2 def \
         1 begincodespacerange <00> <FF> endcodespacerange {map} endcmap CMapName currentdict /CMap defineresource pop end end"
    );
    vec![
        (
            6,
            b"<< /Type /Font /Subtype /Type1 /BaseFont /CustomFont /FirstChar 1 /LastChar 3 /Widths [500 600 700] /FontDescriptor 7 0 R /ToUnicode 8 0 R >>"
                .to_vec(),
        ),
        (7, DESCRIPTOR.as_bytes().to_vec()),
        (8, stream("", cmap.as_bytes())),
    ]
}

const CUSTOM: &str = "<< /Font << /F1 6 0 R >> >>";

#[test]
fn a_to_unicode_map_decides_the_characters_and_may_give_several_for_one_code() {
    let font = mapped_font("2 beginbfchar <01> <0041> <02> <00660069> endbfchar 1 beginbfrange <03> <03> <0058> endbfrange");
    let text = extract("BT /F1 10 Tf 20 100 Td (\\001\\002\\003) Tj ET", CUSTOM, &font);
    assert_eq!(strings(&text), vec!["AfiX"]);
}

#[test]
fn the_width_of_an_item_is_the_sum_of_the_glyph_widths_times_the_size() {
    let font = mapped_font("3 beginbfchar <01> <0041> <02> <0042> <03> <0043> endbfchar");
    let text = extract("BT /F1 10 Tf 20 100 Td (\\001\\002\\003) Tj ET", CUSTOM, &font);
    assert!(near(text.items[0].width, (500.0 + 600.0 + 700.0) * 10.0 / 1000.0), "{}", text.items[0].width);
    assert_eq!(text.items[0].height, 10.0);
}

#[test]
fn character_spacing_and_horizontal_scaling_widen_and_narrow_the_item() {
    let font = mapped_font("1 beginbfchar <01> <0041> endbfchar");
    // The item spans its glyphs and the character spacing between them (three glyphs of 5, two gaps of Tc); the
    // spacing after the last glyph moves the pen for what follows and is not part of the item. Tz scales all of it.
    let spaced = extract("BT /F1 10 Tf 2 Tc 20 100 Td (\\001\\001\\001) Tj ET", CUSTOM, &font);
    assert!(near(spaced.items[0].width, 3.0 * 5.0 + 2.0 * 2.0), "{}", spaced.items[0].width);
    let squeezed = extract("BT /F1 10 Tf 2 Tc 50 Tz 20 100 Td (\\001\\001\\001) Tj ET", CUSTOM, &font);
    assert!(near(squeezed.items[0].width, (3.0 * 5.0 + 2.0 * 2.0) * 0.5), "{}", squeezed.items[0].width);
}

#[test]
fn the_standard_fonts_have_their_published_metrics() {
    // Adobe's font metrics: Helvetica A is 667, Courier is 600 everywhere, Times-Roman A is 722.
    let courier = b"<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>".to_vec();
    let times = b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>".to_vec();
    let text = extract(
        "BT /F1 10 Tf 20 100 Td (AA) Tj /F2 10 Tf 0 -20 Td (AAA) Tj /F3 10 Tf 0 -20 Td (A) Tj ET",
        "<< /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >>",
        &[(6, courier), (7, times)],
    );
    // A move to a new line leaves an empty item that only marks the line end.
    let shown: Vec<_> = text.items.iter().filter(|item| !item.units.is_empty()).collect();
    assert_eq!(shown.iter().map(|item| item.text()).collect::<Vec<_>>(), vec!["AA", "AAA", "A"]);
    assert!(near(shown[0].width, 13.34), "{}", shown[0].width);
    assert!(near(shown[1].width, 18.0), "{}", shown[1].width);
    assert!(near(shown[2].width, 7.22), "{}", shown[2].width);
    assert_eq!(text.styles.len(), 3);
}

#[test]
fn an_encoding_with_differences_renames_the_codes_it_lists() {
    let font = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /germandbls /Euro 70 /uni0416] >> >>".to_vec();
    let text = extract("BT /F1 12 Tf 20 100 Td (ABCF) Tj ET", "<< /Font << /F1 6 0 R >> >>", &[(6, font)]);
    assert_eq!(strings(&text), vec!["\u{df}\u{20ac}C\u{416}"]);
}

#[test]
fn the_named_encodings_map_the_upper_half_differently() {
    let mac = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding >>".to_vec();
    let text = extract("BT /F1 12 Tf 20 100 Td (\\200\\225) Tj /F2 12 Tf (\\212\\245) Tj ET", "<< /Font << /F1 5 0 R /F2 6 0 R >> >>", &[(6, mac)]);
    // WinAnsi: 0x80 is the euro sign, 0x95 a bullet. MacRoman: 0x8A is a with diaeresis, 0xA5 a bullet.
    // Both shows continue on one line, so they make one item.
    assert_eq!(strings(&text).concat(), "\u{20ac}\u{2022}\u{e4}\u{2022}");
}

#[test]
fn a_composite_font_reads_two_byte_codes_with_their_own_widths_and_the_default_width() {
    let cmap = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def /CMapType 2 def \
        1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <0001> <0078> <0002> <0079> <0003> <007A> endbfchar \
        endcmap CMapName currentdict /CMap defineresource pop end end";
    let extra = vec![
        (
            6,
            b"<< /Type /Font /Subtype /Type0 /BaseFont /CustomCID /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 9 0 R >>".to_vec(),
        ),
        (
            7,
            b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /CustomCID /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 8 0 R /DW 1000 /W [1 [250 750]] >>".to_vec(),
        ),
        (8, DESCRIPTOR.as_bytes().to_vec()),
        (9, stream("", cmap.as_bytes())),
    ];
    let text = extract("BT /F1 10 Tf 20 100 Td <000100020003> Tj ET", CUSTOM, &extra);
    assert_eq!(strings(&text), vec!["xyz"]);
    // 250 + 750 from /W, 1000 from /DW.
    assert!(near(text.items[0].width, (250.0 + 750.0 + 1000.0) * 10.0 / 1000.0), "{}", text.items[0].width);
}

#[test]
fn a_right_to_left_text_is_reported_as_such_in_visual_order() {
    let font = mapped_font("2 beginbfchar <01> <05D0> <02> <05D1> endbfchar");
    let text = extract("BT /F1 10 Tf 20 100 Td (\\001\\002) Tj ET", CUSTOM, &font);
    assert_eq!(text.items.len(), 1);
    assert_eq!(text.items[0].dir.as_str(), "rtl");
    assert_eq!(text.items[0].text(), "\u{5d1}\u{5d0}");
}

#[test]
fn the_text_and_current_matrices_place_the_item() {
    let rotated = extract("BT /F1 12 Tf 0 1 -1 0 100 50 Tm (up) Tj ET", FONT_RESOURCES, &[]);
    assert_eq!(rotated.items[0].transform, [0.0, 12.0, -12.0, 0.0, 100.0, 50.0]);
    let scaled = extract("0.5 0 0 0.5 0 0 cm BT /F1 12 Tf 20 100 Td (half) Tj ET", FONT_RESOURCES, &[]);
    assert_eq!(scaled.items[0].transform, [6.0, 0.0, 0.0, 6.0, 10.0, 50.0]);
}

#[test]
fn items_come_in_the_order_of_the_content_not_of_the_page() {
    let text = extract("BT /F1 12 Tf 20 20 Td (bottom) Tj 0 150 Td (top) Tj ET BT /F1 12 Tf 20 100 Td (middle) Tj ET", FONT_RESOURCES, &[]);
    assert_eq!(strings(&text), vec!["bottom", "top", "middle"]);
}

#[test]
fn text_of_an_embedded_truetype_program_is_read_through_its_character_map() {
    let program = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/assets/standard_fonts/LiberationSans-Regular.ttf")).expect("the tracked font");
    let extra = vec![
        (
            6,
            b"<< /Type /Font /Subtype /TrueType /BaseFont /AAAAAA+Embedded /FirstChar 72 /LastChar 73 /Widths [722 278] /Encoding /WinAnsiEncoding /FontDescriptor 7 0 R >>".to_vec(),
        ),
        (
            7,
            b"<< /Type /FontDescriptor /FontName /AAAAAA+Embedded /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 8 0 R >>".to_vec(),
        ),
        (8, stream(&format!("/Length1 {}", program.len()), &program)),
    ];
    let text = extract("BT /F1 10 Tf 20 100 Td (HI) Tj ET", CUSTOM, &extra);
    assert_eq!(strings(&text), vec!["HI"]);
    assert!(near(text.items[0].width, (722.0 + 278.0) * 10.0 / 1000.0), "{}", text.items[0].width);
}

/// The objects of a two-byte font over an embedded program: `entries` go into the CID font's dictionary.
fn embedded_cid_font(kind: &str, file: &str, file_dict: &str, program: &[u8], entries: &str) -> Vec<(u32, Vec<u8>)> {
    vec![
        (6, b"<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+Embedded /Encoding /Identity-H /DescendantFonts [7 0 R] >>".to_vec()),
        (
            7,
            format!(
                "<< /Type /Font /Subtype /{kind} /BaseFont /AAAAAA+Embedded /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) \
                 /Supplement 0 >> /FontDescriptor 8 0 R /DW 500 {entries} >>"
            )
            .into_bytes(),
        ),
        (
            8,
            format!(
                "<< /Type /FontDescriptor /FontName /AAAAAA+Embedded /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 900 \
                 /Descent -200 /CapHeight 700 /StemV 80 /{file} 9 0 R >>"
            )
            .into_bytes(),
        ),
        (9, stream(file_dict, program)),
    ]
}

fn liberation() -> Vec<u8> {
    std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/assets/standard_fonts/LiberationSans-Regular.ttf")).expect("the tracked font")
}

fn glyphs_of(program: &[u8], text: &str) -> Vec<u16> {
    let cmap = TrueTypeFont::parse(program, "Liberation").expect("parses").read_cmap_table(false, true).expect("cmap");
    let glyph = |c: char| cmap.mappings.iter().find(|mapping| mapping.char_code == i64::from(u32::from(c))).expect("a glyph").glyph_id;
    text.chars().map(|c| glyph(c) as u16).collect()
}

/// The program without the tables that lead from a glyph back to a character.
fn without_characters(program: Vec<u8>) -> Vec<u8> {
    without_tables(program, &[b"cmap", b"post"])
}

/// The program without `tags`: they are changed.
fn without_tables(mut program: Vec<u8>, tags: &[&[u8; 4]]) -> Vec<u8> {
    let tables = usize::from(u16::from_be_bytes([program[4], program[5]]));
    for entry in program[12..12 + tables * 16].chunks_exact_mut(16) {
        if tags.iter().any(|tag| entry[..4] == tag[..]) {
            entry[0] = b'x';
        }
    }
    program
}

fn show(codes: &[u16]) -> String {
    let hex: String = codes.iter().map(|code| format!("{code:04X}")).collect();
    format!("BT /F1 10 Tf 20 100 Td <{hex}> Tj ET")
}

const SENTENCE: &str = "Readable-sentence";

#[test]
fn glyph_ids_without_a_map_are_read_through_the_embedded_program() {
    let program = liberation();
    let font = embedded_cid_font("CIDFontType2", "FontFile2", "", &program, "/CIDToGIDMap /Identity");
    let text = extract(&show(&glyphs_of(&program, SENTENCE)), CUSTOM, &font);
    assert_eq!(strings(&text), vec![SENTENCE]);
}

#[test]
fn glyph_names_of_an_embedded_cff_program_give_the_characters() {
    let program = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/assets/standard_fonts/FoxitSerif.pfb")).expect("the tracked font");
    let cff = read_cff_font(&program, &mut CffProperties::default()).expect("a CFF program");
    let glyph = |name: &str| {
        let wanted = CharsetEntry::Name(Some(name.to_owned()));
        cff.charset.charset.iter().position(|entry| *entry == wanted).expect("a glyph") as u16
    };
    let font = embedded_cid_font("CIDFontType0", "FontFile3", "/Subtype /CIDFontType0C", &program, "");
    let text = extract(&show(&[glyph("H"), glyph("i"), glyph("germandbls")]), CUSTOM, &font);
    assert_eq!(strings(&text), vec!["Hi\u{df}"]);
}

#[test]
fn glyph_ids_of_a_program_that_knows_other_characters_are_no_text_layer() {
    let codes = glyphs_of(&liberation(), SENTENCE);
    let program = without_tables(knowing_only_b(liberation()), &[b"post"]);
    let font = embedded_cid_font("CIDFontType2", "FontFile2", "", &program, "/CIDToGIDMap /Identity");
    let page = one_page(&show(&codes), CUSTOM, &font);
    let counts = inspect_pdf_buffer(&page, &InspectOptions { measure_text: true, ..InspectOptions::default() }).expect("counts").detail;
    assert_eq!(counts, Detail::Counts { text_pages: 0, text_chars: 0 });
    let Detail::Text { text, pages, .. } = inspect_pdf_buffer(&page, &InspectOptions { extract_text: true, ..InspectOptions::default() }).expect("text").detail
    else {
        panic!("a text");
    };
    assert_eq!(text, "--- Page 1 ---\n(no extractable text on this page)");
    assert!(!pages[0].has_text_layer);
}

#[test]
fn codes_that_are_the_characters_themselves_stay_readable() {
    // The writer chose the characters as CIDs and leads them to the glyphs with a map of its own.
    let program = liberation();
    let codes: Vec<u16> = SENTENCE.encode_utf16().collect();
    let mut map = vec![0u8; 256];
    for (code, glyph) in codes.iter().zip(glyphs_of(&program, SENTENCE)) {
        map[usize::from(*code) * 2..][..2].copy_from_slice(&glyph.to_be_bytes());
    }
    for program in [program.clone(), without_characters(program)] {
        let mut font = embedded_cid_font("CIDFontType2", "FontFile2", "", &program, "/CIDToGIDMap 10 0 R");
        font.push((10, stream("", &map)));
        assert_eq!(strings(&extract(&show(&codes), CUSTOM, &font)), vec![SENTENCE]);
    }
}

#[test]
fn the_map_of_the_file_wins_over_the_embedded_program() {
    let cmap = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def /CMapType 2 def \
        1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0000> <FFFF> <0000> endbfrange \
        endcmap CMapName currentdict /CMap defineresource pop end end";
    let codes: Vec<u16> = SENTENCE.encode_utf16().collect();
    let mut font = embedded_cid_font("CIDFontType2", "FontFile2", "", &without_characters(liberation()), "/CIDToGIDMap /Identity");
    font[0].1 = b"<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+Embedded /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 10 0 R >>".to_vec();
    font.push((10, stream("", cmap.as_bytes())));
    assert_eq!(strings(&extract(&show(&codes), CUSTOM, &font)), vec![SENTENCE]);
}

/// Where the table `tag` of an sfnt program is.
fn table_at(program: &[u8], tag: &[u8]) -> usize {
    let tables = usize::from(u16::from_be_bytes([program[4], program[5]]));
    let entry = program[12..12 + tables * 16].chunks_exact(16).find(|entry| &entry[..4] == tag).expect("the table");
    u32::from_be_bytes([entry[8], entry[9], entry[10], entry[11]]) as usize
}

/// The program with a character map of A, B and C, in which only B has a glyph.
fn knowing_only_b(mut program: Vec<u8>) -> Vec<u8> {
    let words = [0, 1, 3, 1, 0, 12, 6, 16, 0, 0x41, 3, 0, glyphs_of(&program, "B")[0], 0];
    let cmap: Vec<u8> = words.iter().flat_map(|word: &u16| word.to_be_bytes()).collect();
    let at = table_at(&program, b"cmap");
    program[at..at + cmap.len()].copy_from_slice(&cmap);
    program
}

#[test]
fn the_glyph_of_missing_characters_reads_as_none_of_them() {
    let glyph = glyphs_of(&liberation(), "B")[0];
    let font = embedded_cid_font("CIDFontType2", "FontFile2", "", &knowing_only_b(liberation()), "/CIDToGIDMap /Identity");
    assert_eq!(strings(&extract(&show(&[0, glyph]), CUSTOM, &font)), vec!["\u{fffd}B"]);
}

#[test]
fn codes_of_a_program_that_knows_no_characters_are_read_as_characters() {
    // Something is drawn under every number, the control characters and the space included.
    let font = embedded_cid_font("CIDFontType2", "FontFile2", "", &without_characters(liberation()), "/CIDToGIDMap /Identity");
    let codes: Vec<u16> = SENTENCE.encode_utf16().collect();
    assert_eq!(strings(&extract(&show(&codes), CUSTOM, &font)), vec![SENTENCE]);
    assert_eq!(strings(&extract(&show(&[0x48, 0x11, 0x49]), CUSTOM, &font)), vec!["H\u{fffd}I"]);
}

#[test]
fn a_code_the_map_of_the_file_leaves_out_is_read_through_the_embedded_program() {
    let program = liberation();
    let codes = glyphs_of(&program, SENTENCE);
    let cmap = format!(
        "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def /CMapType 2 def \
         1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <{:04X}> <0058> endbfchar \
         endcmap CMapName currentdict /CMap defineresource pop end end",
        codes[0]
    );
    let mut font = embedded_cid_font("CIDFontType2", "FontFile2", "", &program, "/CIDToGIDMap /Identity");
    font[0].1 = b"<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+Embedded /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 10 0 R >>".to_vec();
    font.push((10, stream("", cmap.as_bytes())));
    assert_eq!(strings(&extract(&show(&codes), CUSTOM, &font)), vec![SENTENCE.replacen('R', "X", 1)]);
}
