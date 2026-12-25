//! An edit changes what it names: the rest of the document, and how the file is written, stay as they were.

use std::path::{Path, PathBuf};

use mixdog_fsio::Unlaned;
use mixdog_office_base::write_note::NoWriteNote;
use mixdog_ooxml::package::{load_package, save_package};
use serde_json::{Value, json};

use crate::support::{Harness, find};

const SHEET: &str = "xl/worksheets/sheet1.xml";

fn put(office: &Harness, name: &str, bytes: &[u8]) {
    mixdog_fsio::write(&Unlaned, office.docs.join(name), bytes).expect("write a file");
}

fn bytes(path: &Path) -> Vec<u8> {
    mixdog_fsio::read(&Unlaned, path).expect("read a file")
}

/// The answer of a batch on the document at `name`, which works on a copy of it.
fn batch(office: &Harness, name: &str, operations: Value) -> Value {
    office.call(json!({ "action": "batch", "path": name, "mode": "portable", "requireChanges": false, "operations": operations }))
}

fn edited(office: &Harness, name: &str, operations: Value) -> PathBuf {
    let answer = batch(office, name, operations);
    PathBuf::from(answer["output"].as_str().unwrap_or_else(|| panic!("{answer}")))
}

/// A document made by `operations` and closed again.
fn made(office: &Harness, name: &str, operations: Value) {
    let answer = office.call(json!({ "action": "create", "path": name, "mode": "portable", "operations": operations }));
    let closed = office.call(json!({ "action": "close", "session": answer["session"], "save": true }));
    assert_eq!(closed["closed"], true, "{answer} {closed}");
}

fn snapshot(office: &Harness, path: &Path) -> Value {
    office.call(json!({ "action": "snapshot", "path": path, "mode": "portable" }))
}

fn cell(snapshot: &Value, reference: &str) -> Value {
    find(snapshot, "cells").and_then(Value::as_array).expect("cells").iter().find(|cell| cell["ref"] == reference).cloned().unwrap_or(Value::Null)
}

#[test]
fn a_delimited_file_keeps_its_encoding_its_mark_its_line_ends_and_its_last_line() {
    let utf16 = |text: &str, unit: fn(u16) -> [u8; 2]| text.encode_utf16().flat_map(unit).collect::<Vec<u8>>();
    let set = json!([{ "op": "set_cell", "cell": "A2", "value": "다" }]);
    let cases: [(&str, Vec<u8>, Vec<u8>); 6] = [
        // "가,나" in CP949.
        ("korean.csv", b"\xB0\xA1,\xB3\xAA\r\n1,2\r\n".to_vec(), b"\xB0\xA1,\xB3\xAA\r\n\xB4\xD9,2\r\n".to_vec()),
        ("korean-lf.csv", b"\xB0\xA1,\xB3\xAA\n1,2".to_vec(), b"\xB0\xA1,\xB3\xAA\n\xB4\xD9,2".to_vec()),
        ("unix.csv", "가,나\n1,2\n".into(), "가,나\n다,2\n".into()),
        ("marked.csv", "\u{FEFF}가,나\r1,2\r".into(), "\u{FEFF}가,나\r다,2\r".into()),
        ("excel.tsv", utf16("\u{FEFF}가\t나\r\n1\t2\r\n", u16::to_le_bytes), utf16("\u{FEFF}가\t나\r\n다\t2\r\n", u16::to_le_bytes)),
        ("big-endian.csv", utf16("\u{FEFF}가,나\n1,2\n", u16::to_be_bytes), utf16("\u{FEFF}가,나\n다,2\n", u16::to_be_bytes)),
    ];
    for (name, before, after) in cases {
        let office = Harness::new();
        put(&office, name, &before);
        let read = snapshot(&office, &office.docs.join(name));
        assert_eq!(cell(&read, "A1")["value"], "가", "{name}: {read}");
        let copy = edited(&office, name, set.clone());
        assert_eq!(bytes(&copy), after, "{name}");
        assert_eq!(bytes(&office.docs.join(name)), before, "{name}");
    }
}

#[test]
fn a_delimited_file_that_reads_as_no_encoding_is_refused_and_left_as_it_was() {
    let office = Harness::new();
    // 0xFF is no byte of UTF-8 or CP949; the second is a CP949 character cut in half.
    for (name, content) in [("foreign.csv", &b"a,\xFF\xFE!\r\n1,2\r\n"[..]), ("cut.csv", &b"\xB0\xA1,\xB3\r\n1,2\r\n"[..])] {
        put(&office, name, content);
        for answer in [batch(&office, name, json!([{ "op": "set_cell", "cell": "A2", "value": "x" }])), snapshot(&office, &office.docs.join(name))] {
            assert!(answer["error"].as_str().is_some_and(|text| text.contains("UTF-8") && text.contains(name)), "{name}: {answer}");
        }
        assert_eq!(bytes(&office.docs.join(name)), content);
    }
}

#[test]
fn a_character_the_file_cannot_hold_is_refused_and_the_file_stays() {
    let office = Harness::new();
    let content = b"\xB0\xA1,\xB3\xAA\r\n1,2\r\n";
    put(&office, "korean.csv", content);
    let session = office.call(json!({ "action": "open", "path": "korean.csv" }))["session"].clone();
    let refused = office.call(json!({ "action": "batch", "session": session, "operations": [{ "op": "set_cell", "cell": "A2", "value": "😀" }] }));
    assert!(refused["error"].as_str().is_some_and(|text| text.contains("CP949") && text.contains('😀')), "{refused}");
    assert_eq!(bytes(&office.docs.join("korean.csv")), content);
}

#[test]
fn a_text_is_found_inside_one_cell_or_paragraph_and_not_across_two() {
    let office = Harness::new();
    let replace = |find: &str| json!([{ "op": "replace_text", "find": find, "replace": "X" }]);
    made(&office, "book.xlsx", json!([{ "op": "set_range", "range": "A1:B1", "values": [["foo", "bar"]] }]));
    let read = snapshot(&office, &edited(&office, "book.xlsx", replace("ooba")));
    assert_eq!((&cell(&read, "A1")["value"], &cell(&read, "B1")["value"]), (&json!("foo"), &json!("bar")));

    made(
        &office,
        "memo.docx",
        json!([{ "op": "append_text", "text": "first line" }, { "op": "append_text", "text": "second line" }, { "op": "add_table", "values": [["left", "right"]] }]),
    );
    for across in ["linesecond", "leftright"] {
        let read = snapshot(&office, &edited(&office, "memo.docx", replace(across))).to_string();
        assert!(["first line", "second line", "left", "right"].iter().all(|text| read.contains(text)), "{across}: {read}");
    }
    let read = snapshot(&office, &edited(&office, "memo.docx", replace("line"))).to_string();
    assert!(read.contains("first X") && read.contains("second X"), "{read}");
}

#[test]
fn a_digit_string_no_number_holds_stays_the_text_it_is() {
    let office = Harness::new();
    let long = ["1234567890123456", "9007199254740993", "-12345678901234567", "1,234,567,890,123,456"];
    made(
        &office,
        "cards.xlsx",
        json!([
            { "op": "set_range", "range": "A1:A4", "values": long.map(|digits| [digits]) },
            { "op": "set_cell", "cell": "B1", "value": long[0] },
            { "op": "set_range", "range": "C1:C2", "values": [["123456789012345"], ["0.1234567890123456"]] },
        ]),
    );
    let read = snapshot(&office, &office.docs.join("cards.xlsx"));
    for (row, digits) in long.iter().enumerate() {
        assert_eq!(cell(&read, &format!("A{}", row + 1))["value"], *digits, "{read}");
    }
    assert_eq!(cell(&read, "B1")["value"], long[0]);
    assert_eq!(cell(&read, "C1")["value"], 123_456_789_012_345_u64, "fifteen digits are a number as before");
    assert_eq!(cell(&read, "C2")["value"], "0.1234567890123456", "Excel keeps fifteen digits behind the point too");
}

#[test]
fn a_header_edit_keeps_the_first_and_even_pages_and_the_settings() {
    let office = Harness::new();
    made(&office, "print.xlsx", json!([{ "op": "set_cell", "cell": "A1", "value": "x" }]));
    let path = office.docs.join("print.xlsx");
    let mut package = load_package(&Unlaned, &path).expect("package");
    let own = "<headerFooter differentOddEven=\"1\" differentFirst=\"1\"><oddHeader>&amp;Lold&amp;Ckept</oddHeader><oddFooter>&amp;Cfoot</oddFooter><evenHeader>&amp;Ceven</evenHeader><firstHeader>&amp;Cfirst</firstHeader><firstFooter>&amp;Clast</firstFooter></headerFooter>";
    let xml = package.text(SHEET).replace("</worksheet>", &format!("{own}</worksheet>"));
    package.set(SHEET, xml);
    save_package(&Unlaned, &NoWriteNote, &package, &path).expect("saved");
    let copy = edited(
        &office,
        "print.xlsx",
        json!([
            { "op": "set_header_footer", "kind": "header", "alignment": "left", "text": "new" },
            { "op": "set_header_footer", "kind": "footer", "alignment": "right", "text": "{page}" },
        ]),
    );
    let sheet = load_package(&Unlaned, &copy).expect("package").text(SHEET);
    let want = "<headerFooter differentOddEven=\"1\" differentFirst=\"1\"><oddHeader>&amp;Lnew&amp;Ckept</oddHeader><oddFooter>&amp;Cfoot&amp;R&amp;P</oddFooter><evenHeader>&amp;Ceven</evenHeader><firstHeader>&amp;Cfirst</firstHeader><firstFooter>&amp;Clast</firstFooter></headerFooter>";
    assert!(sheet.contains(want), "{sheet}");
}
