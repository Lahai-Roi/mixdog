//! Pages that are taken out of a document or copied into another: what stays in the saved file, where links lead
//! afterwards, and the names of the form fields that come along.

use std::sync::Arc;

use mixdog_pdf::codec_glue::CodecFilters;
use mixdog_pdf::write::object_streams::deflate;
use mixdog_pdf::write::{LeftBehind, LoadOptions, PdfDocument, SaveOptions};
use mixdog_pdf::{Dict, Guard, Obj, Ref};

use crate::read_support::{build, stream};

fn load(bytes: &[u8]) -> PdfDocument {
    PdfDocument::load(bytes.to_vec(), &LoadOptions { ignore_encryption: false, filters: Arc::new(CodecFilters), guard: Guard::unbounded() }).expect("loads")
}

fn saved(document: &PdfDocument) -> Vec<u8> {
    document.save(SaveOptions { use_object_streams: false })
}

fn holds(bytes: &[u8], text: &str) -> bool {
    bytes.windows(text.len()).any(|window| window == text.as_bytes())
}

fn image(data: &str) -> Vec<u8> {
    stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", data.as_bytes())
}

/// Three pages with one resource dictionary for all: page `n` paints `/Im<n>` and says `TEXT-<n>`. Page 1 links to page
/// 2 by its reference, to page 3 by a name and to page 2 by a name in an action. A comment sits on page 3, the bookmark
/// and a structure element lead to page 3 too.
fn report() -> Vec<u8> {
    let page = |n: u32, annotations: &str| {
        let body = format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources 20 0 R /Contents 1{n} 0 R /Annots [{annotations}] >>");
        body.into_bytes()
    };
    let content = |n: u32| stream("", format!("BT (TEXT-{n}) Tj ET /Im{n} Do").as_bytes());
    let link = |target: &str| format!("<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] {target} >>").into_bytes();
    build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /Names << /Dests 30 0 R >> /Outlines 40 0 R /StructTreeRoot 50 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>".to_vec()),
        (3, page(1, "6 0 R 7 0 R 8 0 R")),
        (4, page(2, "")),
        (5, page(3, "9 0 R")),
        (6, link("/Dest [4 0 R /Fit]")),
        (7, link("/Dest (third)")),
        (8, link("/A << /S /GoTo /D (second) >>")),
        (9, b"<< /Type /Annot /Subtype /Text /Rect [0 0 9 9] /P 5 0 R /Contents (COMMENT-3) >>".to_vec()),
        (11, content(1)),
        (12, content(2)),
        (13, content(3)),
        (20, b"<< /XObject 21 0 R >>".to_vec()),
        (21, b"<< /Im1 22 0 R /Im2 23 0 R /Im3 24 0 R >>".to_vec()),
        (22, image("IMAGE-1")),
        (23, image("IMAGE-2")),
        (24, image("IMAGE-3")),
        (30, b"<< /Kids [31 0 R] >>".to_vec()),
        (31, b"<< /Limits [(second) (third)] /Names [(second) << /D [4 0 R /XYZ 0 9 0] >> (third) [5 0 R /Fit]] >>".to_vec()),
        (40, b"<< /Type /Outlines /First 41 0 R /Last 41 0 R /Count 1 >>".to_vec()),
        (41, b"<< /Title (Third) /Parent 40 0 R /Dest [5 0 R /Fit] >>".to_vec()),
        (50, b"<< /Type /StructTreeRoot /K [51 0 R] >>".to_vec()),
        (51, b"<< /Type /StructElem /S /P /P 50 0 R /Pg 5 0 R /ActualText (SPOKEN-3) /K [0 << /Type /OBJR /Obj 9 0 R >>] >>".to_vec()),
    ])
}

/// The first element of the destination of each link on the first page.
fn link_targets(document: &PdfDocument) -> Vec<Obj> {
    let store = document.store();
    let page = document.pages()[0];
    let destination = |link: &Dict| match store.lookup(link, "A") {
        Some(Obj::Dict(action)) => store.lookup(action, "D").cloned(),
        _ => store.lookup(link, "Dest").cloned(),
    };
    document
        .page_annotations(page)
        .iter()
        .map(|link| match destination(store.resolve_dict(link).expect("a link")) {
            Some(Obj::Array(items)) => items[0].clone(),
            other => panic!("not an explicit destination: {other:?}"),
        })
        .collect()
}

fn only_first_two_pages(bytes: &[u8]) {
    for present in ["TEXT-1", "TEXT-2", "IMAGE-1", "IMAGE-2"] {
        assert!(holds(bytes, present), "{present} stays");
    }
    for gone in ["TEXT-3", "IMAGE-3", "COMMENT-3", "SPOKEN-3"] {
        assert!(!holds(bytes, gone), "{gone} is still in the file");
    }
}

#[test]
fn a_page_that_is_not_kept_leaves_the_saved_file_with_its_text_its_image_and_its_comment() {
    let source = report();
    assert!(holds(&source, "IMAGE-3") && holds(&source, "SPOKEN-3"));
    let mut document = load(&source);
    document.keep_pages_in_order(&[0, 1]).expect("kept");
    let bytes = saved(&document);
    only_first_two_pages(&bytes);
    let again = load(&bytes);
    assert_eq!(again.page_count(), 2);
    assert_eq!(again.outline_items().len(), 1);
    assert_eq!(again.outline_items()[0].page_index, None, "the bookmark of the page that is gone leads nowhere");
}

#[test]
fn moving_pages_loses_nothing() {
    let mut document = load(&report());
    document.keep_pages_in_order(&[2, 0, 1]).expect("moved");
    let bytes = saved(&document);
    for text in ["TEXT-1", "TEXT-2", "TEXT-3", "IMAGE-1", "IMAGE-2", "IMAGE-3", "COMMENT-3", "SPOKEN-3"] {
        assert!(holds(&bytes, text), "{text}");
    }
}

#[test]
fn an_image_a_kept_form_paints_stays() {
    let document = |form: &str| {
        let mut document = load(&build(&[
            (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
            (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] /Resources << /XObject << /Fm 7 0 R /Im 8 0 R >> >> >>".to_vec()),
            (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>".to_vec()),
            (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_vec()),
            (5, stream("", b"/Fm Do")),
            (6, stream("", b"/Im Do")),
            (7, stream("/Type /XObject /Subtype /Form /BBox [0 0 9 9]", form.as_bytes())),
            (8, image("PAINTED-BY-THE-FORM")),
        ]));
        document.keep_pages_in_order(&[0]).expect("kept");
        saved(&document)
    };
    assert!(holds(&document("/Im Do"), "PAINTED-BY-THE-FORM"));
    assert!(!holds(&document("0 0 1 1 re f"), "PAINTED-BY-THE-FORM"));
    // The same name and another one, written with an escape.
    assert!(holds(&document("/I#6d Do"), "PAINTED-BY-THE-FORM"));
    assert!(!holds(&document("/O#74her Do"), "PAINTED-BY-THE-FORM"));
}

#[test]
fn links_between_copied_pages_lead_to_the_copies_and_other_pages_are_not_carried_along() {
    let document = load(&report());
    let part = document.copy_to_new_document(&[0, 1]).expect("copied");
    let pages = part.pages();
    assert_eq!(pages.len(), 2);
    let targets = link_targets(&part);
    assert_eq!(targets[0].as_ref_value(), Some(pages[1]));
    assert!(targets[1].is_null(), "page 3 was not asked for: {:?}", targets[1]);
    assert_eq!(targets[2].as_ref_value(), Some(pages[1]));
    let count = part.store().iter().filter(|(_, obj)| obj.as_dict().is_some_and(|dict| dict.get_raw("Type").is_some_and(|kind| kind.is_name("Page")))).count();
    assert_eq!(count, 2, "no page outside the page tree");
    only_first_two_pages(&saved(&part));

    let ends = document.copy_to_new_document(&[0, 2]).expect("copied");
    let targets = link_targets(&ends);
    assert!(targets[0].is_null());
    assert_eq!(targets[1].as_ref_value(), Some(ends.pages()[1]), "the named destination is found");
}

#[test]
fn a_page_named_twice_keeps_its_links_inside_the_document() {
    let mut document = load(&report());
    document.keep_pages_in_order(&[0, 1, 0]).expect("kept");
    let pages = document.pages();
    document.keep_pages_in_order(&[2, 1]).expect("the copy first");
    assert_eq!(document.pages(), [pages[2], pages[1]]);
    let targets = link_targets(&document);
    assert_eq!(targets[0].as_ref_value(), Some(pages[1]));
    assert_eq!(targets[2].as_ref_value(), Some(pages[1]));
}

/// Two pages with a text field each, `a` and `b`, in the group `form`.
fn grouped_form() -> PdfDocument {
    let widget = |name: &str, page: u32| {
        format!("<< /Type /Annot /Subtype /Widget /FT /Tx /T ({name}) /V (VALUE-{name}) /Parent 10 0 R /P {page} 0 R /Rect [0 0 90 20] >>").into_bytes()
    };
    let page = |widget: u32| format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [{widget} 0 R] >>").into_bytes();
    load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] >> >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec()),
        (3, page(11)),
        (4, page(12)),
        (10, b"<< /T (form) /Kids [11 0 R 12 0 R] >>".to_vec()),
        (11, widget("a", 3)),
        (12, widget("b", 4)),
    ]))
}

fn field_names(document: &PdfDocument) -> Vec<String> {
    document.form_fields().into_iter().map(|field| field.name).collect()
}

#[test]
fn two_copies_of_a_grouped_form_stay_two_sets_of_fields() {
    let mut document = grouped_form();
    let copied = document.copy_pages(&grouped_form(), &[0, 1]).expect("copied");
    for page in &copied {
        document.append_page(*page).expect("appended");
    }
    assert_eq!(document.register_copied_fields(&copied).expect("registered"), 1);
    assert_eq!(field_names(&document), ["form.a", "form.b", "form_2.a", "form_2.b"]);
}

#[test]
fn a_part_of_a_form_brings_only_the_fields_of_its_pages() {
    let part = grouped_form().copy_to_new_document(&[1]).expect("copied");
    assert_eq!(field_names(&part), ["form.b"]);
    let bytes = saved(&part);
    assert!(holds(&bytes, "VALUE-b") && !holds(&bytes, "VALUE-a"));
    let again = load(&bytes);
    assert_eq!(field_names(&again), ["form.b"]);
}

#[test]
fn the_fields_of_a_removed_page_leave_the_file() {
    let mut document = grouped_form();
    document.keep_pages_in_order(&[0]).expect("kept");
    assert_eq!(field_names(&document), ["form.a"]);
    let bytes = saved(&document);
    assert!(holds(&bytes, "VALUE-a") && !holds(&bytes, "VALUE-b"));
    assert!(document.store().get(Ref::new(4, 0)).is_none());
}

/// What is left of two pages that share their resources once the second, which paints `/Im`, is removed: whether the image
/// is in the file, and how many images had to stay. `content` is the content stream of the page that stays, `resources` are
/// more entries of the shared dictionary over the objects in `extra`.
fn after_removal(content: Vec<u8>, resources: &str, extra: &[(u32, Vec<u8>)]) -> (bool, usize) {
    let mut objects = vec![
        (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
        (2, format!("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] /Resources << /XObject << /Im 7 0 R >> {resources} >> >>").into_bytes()),
        (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_vec()),
        (5, content),
        (6, stream("", b"/Im Do")),
        (7, image("SHARED-IMAGE")),
    ];
    objects.extend(extra.iter().cloned());
    let source = load(&build(&objects));
    let mut document = source.clone();
    document.keep_pages_in_order(&[0]).expect("kept");
    let kept = (holds(&saved(&document), "SHARED-IMAGE"), document.take_left_behind().images);
    let mut part = source.copy_to_new_document(&[0]).expect("copied");
    assert_eq!((holds(&saved(&part), "SHARED-IMAGE"), part.take_left_behind().images), kept, "a copy of the page keeps the same");
    kept
}

#[test]
fn an_image_stays_and_is_counted_when_the_content_of_a_kept_page_cannot_be_read() {
    let packed = deflate(&b"0 0 1 1 re f /Im Do ".repeat(40));
    for content in [
        stream("/Filter /FlateDecode", b"no zlib data"),
        stream("/Filter /FlateDecode", &packed[..packed.len() / 2]),
        stream("/Filter /NoSuchFilter", b"\x01\x02\x03"),
    ] {
        assert_eq!(after_removal(content, "", &[]), (true, 1));
    }
    assert_eq!(after_removal(stream("/Filter /FlateDecode", &packed), "", &[]), (true, 0));
    assert_eq!(after_removal(stream("/Filter /FlateDecode", &deflate(b"0 0 1 1 re f")), "", &[]), (false, 0));
    assert_eq!(after_removal(stream("", b""), "", &[]), (false, 0));
}

#[test]
fn a_name_in_the_content_ends_where_the_reader_ends_it() {
    for content in [&b"/Im\x0cDo"[..], b"/Im\0Do", b"/Im%comment\nDo", b"/Im Do/Other gs", b"/I#6D Do", b"q/Im Do Q"] {
        assert_eq!(after_removal(stream("", content), "", &[]), (true, 0), "{}", String::from_utf8_lossy(content));
    }
    assert_eq!(after_removal(stream("", b"/Image Do /im Do"), "", &[]), (false, 0));
}

#[test]
fn only_the_operand_of_do_is_painted() {
    for content in [&b"% /Im Do\n0 g"[..], b"BT (/Im Do) Tj ET", b"/Im gs", b"/Span << /Of /Im >> BDC EMC", b"BI /W 9 /H 1 /BPC 8 /CS /G ID /Im Do x\nEI Q"] {
        assert_eq!(after_removal(stream("", content), "", &[]), (false, 0), "{}", String::from_utf8_lossy(content));
    }
    for content in [&b"/Im oops Do"[..], b"/Im 1 Do", b"/Im Do ) q"] {
        assert_eq!(after_removal(stream("", content), "", &[]), (true, 1), "{}", String::from_utf8_lossy(content));
    }
}

#[test]
fn what_the_reader_may_have_run_past_keeps_the_images_and_counts_them() {
    let image = "BI /W 1 /H 1 /BPC 8 /CS /G ID x\n";
    // Without another `EI` the reader comes back to the last one a space follows.
    for (after, alone) in [("EI\t/Im Do", 1), ("EI /Figure <</MCID 1>> BDC /Im Do EMC", 0), ("EI [] 0 d /Im Do", 0), ("EI/Im Do", 1)] {
        for (end, counted) in [("", alone), (" BI /W 1 /H 1 /BPC 8 /CS /G ID y\nEI Q", 1)] {
            let content = format!("q {image}{after}{end}");
            assert_eq!(after_removal(stream("", content.as_bytes()), "", &[]), (true, counted), "{content}");
        }
    }
    assert_eq!(after_removal(stream("", format!("q {image}/Im Do").as_bytes()), "", &[]), (true, 1), "no EI at all");
    assert_eq!(after_removal(stream("", format!("q {image}EI Q /Im Do").as_bytes()), "", &[]), (true, 0));
    assert_eq!(after_removal(stream("", format!("q {image}EI Q").as_bytes()), "", &[]), (false, 0));
    for content in ["(no end Tj /Im Do", "<41 Tj /Im Do", "<41 Tj /Im Do <42> Tj", "[(a) TJ /Im Do (b)] TJ", "/Span <</MCID 1 BDC /Im Do /Span <</MCID 2>> BDC"]
    {
        assert_eq!(after_removal(stream("", content.as_bytes()), "", &[]), (true, 1), "{content}");
    }
}

#[test]
fn a_pattern_counts_only_when_a_page_that_stays_selects_it() {
    let tile = "/PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 9 9] /XStep 9 /YStep 9 /Resources << /XObject << /X 7 0 R >> >>";
    let pattern = [(10, stream(tile, b"/X Do"))];
    let resources = "/Pattern << /P 10 0 R >>";
    for (content, kept) in [("/Pattern cs /P scn 0 0 1 1 re f", true), ("/Cs CS 1 0 0 /P SCN", true), ("/Pattern cs /Q scn", false), ("0 g", false)] {
        assert_eq!(after_removal(stream("", content.as_bytes()), resources, &pattern), (kept, 0), "{content}");
    }
}

#[test]
fn a_soft_mask_or_a_font_nothing_selects_stays_and_is_counted() {
    let group = "/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Group << /S /Transparency >> /Resources << /XObject << /X 7 0 R >> >>";
    let resources = "/ExtGState << /GS << /SMask << /S /Luminosity /G 10 0 R >> >> >>";
    let painting = [(10, stream(group, b"/X Do"))];
    assert_eq!(after_removal(stream("", b"0 g"), resources, &painting), (true, 2), "the group and the image");
    assert_eq!(after_removal(stream("", b"/GS gs"), resources, &painting), (true, 0));

    let own = "/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /X 11 0 R >> >>";
    for extra in [vec![(10, stream(own, b"/X Do")), (11, image("OWN"))], vec![(10, stream(own, b"0 0 9 9 re f"))]] {
        assert_eq!(after_removal(stream("", b"0 g"), resources, &extra), (false, 1));
        assert_eq!(after_removal(stream("", b"/GS gs"), resources, &extra), (false, 0));
    }

    let font = b"<< /Type /Font /Subtype /Type3 /FontBBox [0 0 9 9] /FontMatrix [1 0 0 1 0 0] /CharProcs << /a 11 0 R >> >>";
    let glyph = [(10, font.to_vec()), (11, stream("", b"9 0 d0 0 0 9 9 re f"))];
    assert_eq!(after_removal(stream("", b"0 g"), "/Font << /T3 10 0 R >>", &glyph), (false, 1));
    assert_eq!(after_removal(stream("", b"BT /T3 9 Tf (a) Tj ET"), "/Font << /T3 10 0 R >>", &glyph), (false, 0));
}

#[test]
fn a_glyph_paints_what_the_resources_of_its_font_name() {
    let font = b"<< /Type /Font /Subtype /Type3 /FontBBox [0 0 9 9] /FontMatrix [1 0 0 1 0 0] /CharProcs << /a 13 0 R >> /Resources << /XObject << /Im 11 0 R >> >> >>";
    for glyph in ["", "/Resources << /XObject << /Im 10 0 R >> >>"] {
        for content in ["BT /T3 9 Tf (a) Tj ET", "0 g"] {
            let mut document = load(&build(&[
                (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
                (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
                (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /XObject << /Im 10 0 R >> /Font << /T3 12 0 R >> >> >>".to_vec()),
                (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources << /XObject << /Other 11 0 R >> >> >>".to_vec()),
                (5, stream("", content.as_bytes())),
                (6, stream("", b"/Other Do")),
                (10, image("PAGE-IMAGE")),
                (11, image("FONT-IMAGE")),
                (12, font.to_vec()),
                (13, stream(glyph, b"9 0 d0 /Im Do")),
            ]));
            document.keep_pages_in_order(&[0]).expect("kept");
            assert!(holds(&saved(&document), "FONT-IMAGE"), "{glyph} {content}");
            assert_eq!(document.take_left_behind(), LeftBehind::default(), "{glyph} {content}");
        }
    }
}

#[test]
fn a_soft_mask_in_the_resources_of_a_removed_page_alone_goes_and_is_not_counted() {
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << >> >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources << /ExtGState << /GS << /SMask << /S /Luminosity /G 7 0 R >> >> >> >> >>".to_vec()),
        (5, stream("", b"0 g")),
        (6, stream("", b"/GS gs")),
        (7, stream("/Type /XObject /Subtype /Form /BBox [0 0 9 9]", b"BT (MASK-TEXT) Tj ET")),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    assert!(!holds(&saved(&document), "MASK-TEXT"));
    assert_eq!(document.take_left_behind(), LeftBehind::default());
}

#[test]
fn a_stream_without_operators_keeps_no_image() {
    let bytes = b"\x00\x02/Im /#zz /I#6d \xff/a#0";
    let resources =
        "/ColorSpace << /CS [/ICCBased 10 0 R] /Ix [/Indexed /DeviceRGB 1 11 0 R] /Sep [/Separation /Spot /DeviceCMYK 12 0 R] >> /Shading << /Sh 13 0 R >>";
    let extra = [
        (10, stream("/N 4", bytes)),
        (11, stream("", bytes)),
        (12, stream("/FunctionType 0 /Domain [0 1] /Range [0 1 0 1 0 1 0 1] /Size [2] /BitsPerSample 8", bytes)),
        (13, stream("/ShadingType 4 /ColorSpace /DeviceGray /BitsPerCoordinate 8 /BitsPerComponent 8 /BitsPerFlag 8 /Decode [0 1 0 1 0 1]", bytes)),
    ];
    assert_eq!(after_removal(stream("", b"/CS cs /Sh sh"), resources, &extra), (false, 0));
}

#[test]
fn the_structure_tree_loses_the_text_of_a_removed_page_wherever_it_names_the_page() {
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 20 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R >>".to_vec()),
        (20, b"<< /Type /StructTreeRoot /K [21 0 R] >>".to_vec()),
        (21, b"<< /Type /StructElem /S /Sect /P 20 0 R /T (CHAPTER) /K [22 0 R 23 0 R 25 0 R] >>".to_vec()),
        (22, b"<< /Type /StructElem /S /P /P 21 0 R /Pg 4 0 R /ActualText 30 0 R /T (GONE-TITLE) /K [0 24 0 R] >>".to_vec()),
        (23, b"<< /Type /StructElem /S /P /P 21 0 R /ActualText (GONE-MCR) /K << /Type /MCR /Pg 4 0 R /MCID 2 >> >>".to_vec()),
        (24, b"<< /Type /StructElem /S /Span /P 22 0 R /Alt (GONE-NESTED) /E (GONE-LONG) /K 1 >>".to_vec()),
        (25, b"<< /Type /StructElem /S /P /P 21 0 R /Pg 3 0 R /ActualText (STAYS) /K 0 >>".to_vec()),
        (30, b"(GONE-INDIRECT)".to_vec()),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    let bytes = saved(&document);
    for gone in ["GONE-INDIRECT", "GONE-TITLE", "GONE-MCR", "GONE-NESTED", "GONE-LONG"] {
        assert!(!holds(&bytes, gone), "{gone} is still in the file");
    }
    assert!(holds(&bytes, "CHAPTER") && holds(&bytes, "STAYS"));
    assert_eq!(document.take_left_behind().texts, 0);
}

#[test]
fn a_linked_page_whose_type_is_an_object_of_its_own_is_not_carried_along() {
    let document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type 8 0 R /Parent 2 0 R /Contents 5 0 R /Annots [7 0 R] >>".to_vec()),
        (4, b"<< /Type 8 0 R /Parent 2 0 R /Contents 6 0 R >>".to_vec()),
        (5, stream("", b"BT (TEXT-1) Tj ET")),
        (6, stream("", b"BT (TEXT-2) Tj ET")),
        (7, b"<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] /Dest [4 0 R /Fit] >>".to_vec()),
        (8, b"/Page".to_vec()),
    ]));
    let part = document.copy_to_new_document(&[0]).expect("copied");
    assert_eq!(part.page_count(), 1);
    assert!(link_targets(&part)[0].is_null());
    let bytes = saved(&part);
    assert!(holds(&bytes, "TEXT-1") && !holds(&bytes, "TEXT-2"));
}

#[test]
fn a_name_tree_that_leads_back_into_itself_ends() {
    let document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /Names << /Dests << /Kids 31 0 R >> >> >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Annots [7 0 R] >>".to_vec()),
        (7, b"<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] /Dest (here) >>".to_vec()),
        (31, b"[<< /Kids 31 0 R /Names [(here) [3 0 R /Fit]] >>]".to_vec()),
    ]));
    let part = document.copy_to_new_document(&[0]).expect("copied");
    assert_eq!(link_targets(&part)[0].as_ref_value(), Some(part.pages()[0]));
}

#[test]
fn a_field_without_a_widget_on_a_page_comes_along_with_its_value() {
    let document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] >> >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Annots [11 0 R] >>".to_vec()),
        (10, b"<< /T (form) /Kids [11 0 R 12 0 R] >>".to_vec()),
        (11, b"<< /Type /Annot /Subtype /Widget /FT /Tx /T (seen) /V (A) /Parent 10 0 R /P 3 0 R /Rect [0 0 9 9] >>".to_vec()),
        (12, b"<< /FT /Tx /T (hidden) /V (HIDDEN-VALUE) /Parent 10 0 R >>".to_vec()),
    ]));
    let part = document.copy_to_new_document(&[0]).expect("copied");
    assert_eq!(field_names(&part), ["form.seen", "form.hidden"]);
    assert!(holds(&saved(&part), "HIDDEN-VALUE"));
}

#[test]
fn text_that_covers_a_kept_page_too_stays_and_is_counted() {
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 20 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R >>".to_vec()),
        (20, b"<< /Type /StructTreeRoot /K [21 0 R] >>".to_vec()),
        (21, b"<< /Type /StructElem /S /P /P 20 0 R /Pg 3 0 R /ActualText (BOTH-PAGES) /K [0 << /Type /MCR /Pg 4 0 R /MCID 0 >>] >>".to_vec()),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    assert!(holds(&saved(&document), "BOTH-PAGES"));
    assert_eq!(document.take_left_behind().texts, 1);
}

#[test]
fn a_form_is_read_whatever_its_name_is() {
    for name in ["JS", "Encoding", "FontFile", "Resources", "EF"] {
        let pages = format!("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] /Resources << /XObject << /{name} 8 0 R /Im 7 0 R >> >> >>");
        let mut document = load(&build(&[
            (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
            (2, pages.into_bytes()),
            (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>".to_vec()),
            (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_vec()),
            (5, stream("", format!("/{name} Do").as_bytes())),
            (6, stream("", b"/Im Do")),
            (7, image("PAINTED")),
            (8, stream("/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /Inner 7 0 R >> >>", b"/Inner Do")),
        ]));
        document.keep_pages_in_order(&[0]).expect("kept");
        assert!(holds(&saved(&document), "PAINTED"), "{name}");
        assert_eq!(document.take_left_behind().images, 0, "{name}");
    }
}

/// Three pages of two sources: the first has resources of its own, the other two share theirs, and `/Im4` is another image
/// in each. The third paints the second source's `/Im4`; `more` are entries of the first page.
fn two_sources(more: &str, extra: &[(u32, Vec<u8>)]) -> PdfDocument {
    let mut objects = vec![
        (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, format!("<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources << /XObject << /Im4 11 0 R >> >> {more} >>").into_bytes()),
        (4, b"<< /Type /Page /Parent 2 0 R /Contents [7 0 R] /Resources 10 0 R >>".to_vec()),
        (5, b"<< /Type /Page /Parent 2 0 R /Contents 8 0 R /Resources 10 0 R >>".to_vec()),
        (6, stream("", b"/Im4 Do")),
        (7, stream("", b"/Im5 Do")),
        (8, stream("", b"/Im4 Do")),
        (10, b"<< /XObject << /Im4 12 0 R /Im5 13 0 R >> >>".to_vec()),
        (11, image("FIRST-4")),
        (12, image("SECOND-4")),
        (13, image("SECOND-5")),
    ];
    objects.extend(extra.iter().cloned());
    load(&build(&objects))
}

#[test]
fn a_name_stands_for_the_image_in_the_resources_of_the_page_that_says_it() {
    let mut document = two_sources("", &[]);
    document.keep_pages_in_order(&[0, 1]).expect("kept");
    let bytes = saved(&document);
    assert!(holds(&bytes, "FIRST-4") && holds(&bytes, "SECOND-5") && !holds(&bytes, "SECOND-4"));
    assert_eq!(document.take_left_behind().images, 0);
}

#[test]
fn an_image_a_stream_without_resources_may_paint_stays_and_is_counted() {
    let extra = [
        (14, b"<< /Type /Annot /Subtype /Stamp /Rect [0 0 9 9] /AP << /N 15 0 R >> >>".to_vec()),
        (15, stream("/Type /XObject /Subtype /Form /BBox [0 0 9 9]", b"/Im4 Do")),
    ];
    let mut document = two_sources("/Annots [14 0 R]", &extra);
    document.keep_pages_in_order(&[0, 1]).expect("kept");
    assert!(holds(&saved(&document), "SECOND-4"));
    assert_eq!(document.take_left_behind().images, 1);
}

#[test]
fn a_field_no_page_shows_stays_when_a_page_goes() {
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R 11 0 R 12 0 R] >> >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Annots [10 0 R] >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R /Annots [11 0 R] >>".to_vec()),
        (10, b"<< /Type /Annot /Subtype /Widget /FT /Tx /T (seen) /V (A) /P 3 0 R /Rect [0 0 9 9] >>".to_vec()),
        (11, b"<< /Type /Annot /Subtype /Widget /FT /Tx /T (gone) /V (GONE-VALUE) /Rect [0 0 9 9] >>".to_vec()),
        (12, b"<< /FT /Tx /T (hidden) /V (HIDDEN-VALUE) >>".to_vec()),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    assert_eq!(field_names(&document), ["seen", "hidden"]);
    let bytes = saved(&document);
    assert!(holds(&bytes, "HIDDEN-VALUE") && !holds(&bytes, "GONE-VALUE"));
}

#[test]
fn a_name_and_its_operator_may_be_in_two_streams_of_a_page() {
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] /Resources << /XObject << /Im 8 0 R >> >> >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Contents [5 0 R 6 0 R] >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>".to_vec()),
        (5, stream("", b"q /Im")),
        (6, stream("", b"Do Q")),
        (7, stream("", b"/Im Do")),
        (8, image("PAINTED")),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    assert!(holds(&saved(&document), "PAINTED"));
    assert_eq!(document.take_left_behind().images, 0);
}

#[test]
fn a_form_paints_what_only_the_resources_of_its_page_have() {
    let form = "/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /Other 9 0 R >> >>";
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] /Resources << /XObject << /Fm 8 0 R /Im 7 0 R >> >> >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_vec()),
        (5, stream("", b"/Fm Do")),
        (6, stream("", b"/Im Do")),
        (7, image("PAINTED")),
        (8, stream(form, b"/Im Do")),
        (9, image("OTHER")),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    assert!(holds(&saved(&document), "PAINTED"));
    assert_eq!(document.take_left_behind().images, 0);
}

#[test]
fn the_structure_tree_leads_to_no_drawing_of_a_removed_page() {
    let mut document = load(&build(&[
        (1, b"<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 20 0 R >>".to_vec()),
        (2, b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 9 9] >>".to_vec()),
        (3, b"<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /XObject << /Fm 7 0 R >> >> >>".to_vec()),
        (4, b"<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources << /XObject << /Fm 8 0 R /Im 9 0 R >> >> >>".to_vec()),
        (5, stream("", b"/Fm Do")),
        (6, stream("", b"/Fm Do /Im Do")),
        (7, stream("/Type /XObject /Subtype /Form /BBox [0 0 9 9]", b"BT (KEPT-FORM) Tj ET")),
        (8, stream("/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /In 10 0 R >> >>", b"BT (GONE-FORM) Tj ET /In Do")),
        (9, image("GONE-IMAGE")),
        (10, image("GONE-INNER")),
        (20, b"<< /Type /StructTreeRoot /K [21 0 R] >>".to_vec()),
        (
            21,
            b"<< /Type /StructElem /S /P /P 20 0 R /Pg 4 0 R /K [<< /Type /MCR /Pg 3 0 R /Stm 7 0 R /MCID 0 >> << /Type /MCR /Stm 8 0 R /MCID 0 >> 22 0 R] >>"
                .to_vec(),
        ),
        (22, b"<< /Type /OBJR /Pg 4 0 R /Obj 9 0 R >>".to_vec()),
    ]));
    document.keep_pages_in_order(&[0]).expect("kept");
    let bytes = saved(&document);
    assert!(holds(&bytes, "KEPT-FORM"));
    for gone in ["GONE-FORM", "GONE-IMAGE", "GONE-INNER"] {
        assert!(!holds(&bytes, gone), "{gone} is still in the file");
    }
    assert_eq!(document.take_left_behind(), LeftBehind::default());
}
