//! Where Excel's rules for comparing values, for criteria and for empty cells are not JavaScript's.

use std::collections::HashMap;

use mixdog_js::time::{Tz, with_local_zone};
use mixdog_xlsx_formula::{Context, ErrorValue, Extent, Failure, Value, evaluate_formula, library};

/// A1:A6 = 1, a blank cell, the text "3", TRUE, "Apple", ""; B1:B6 = 10, 20, "x", 40, "5", TRUE; C1:C2 = 7, #N/A; D1 = 0.
struct Mixed;

impl Context for Mixed {
    fn sheet(&self) -> &str {
        "Sheet1"
    }

    fn value(&mut self, _sheet: &str, reference: &str) -> Result<Value, Failure> {
        Ok(match reference {
            "A1" => Value::Number(1.0),
            "A3" => Value::text("3"),
            "A4" | "B6" => Value::Bool(true),
            "A5" => Value::text("Apple"),
            "A6" => Value::text(""),
            "B1" => Value::Number(10.0),
            "B2" => Value::Number(20.0),
            "B3" => Value::text("x"),
            "B4" => Value::Number(40.0),
            "B5" => Value::text("5"),
            "C1" => Value::Number(7.0),
            "C2" => Value::Error(ErrorValue::Na),
            "D1" => Value::Number(0.0),
            _ => Value::Null,
        })
    }
}

fn eval(formula: &str) -> Value {
    evaluate_formula(formula, &mut Mixed).unwrap_or_else(|failure| panic!("{formula}: {failure:?}"))
}

fn assert_all(expected: &[(&str, Value)]) {
    let wrong: Vec<String> = expected
        .iter()
        .filter(|(formula, want)| eval(formula) != *want)
        .map(|(formula, want)| format!("{formula}: {:?} want {want:?}", eval(formula)))
        .collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn values_of_two_types_are_never_equal_and_order_number_text_truth_value() {
    let (yes, no) = (Value::Bool(true), Value::Bool(false));
    assert_all(&[
        ("=0=\"\"", no.clone()),
        ("=A1<>\"\"", yes.clone()),
        ("=A1=\"1\"", no.clone()),
        ("=A3=3", no.clone()),
        ("=A4=1", no.clone()),
        ("=99<\"a\"", yes.clone()),
        ("=\"3\">99", yes.clone()),
        ("=TRUE>\"z\"", yes.clone()),
        ("=A5=\"APPLE\"", yes.clone()),
        // A blank cell is 0, "" and FALSE, whichever it is compared with.
        ("=A2=0", yes.clone()),
        ("=A2=\"\"", yes.clone()),
        ("=A2=FALSE", yes.clone()),
        ("=A2=B9", yes),
        ("=A2=1", no),
    ]);
}

#[test]
fn a_sum_by_criterion_leaves_text_out_and_answers_the_error_it_meets() {
    assert_all(&[
        ("=SUMIF(B1:B6,\"<>0\")", Value::Number(70.0)),
        ("=SUMIF(A1:A1,1,B3:B3)", Value::Number(0.0)),
        ("=SUMIF(A1:A5,\"apple\",B1:B5)", Value::Number(0.0)),
        ("=SUMIF(A1:A5,\"<>9\",B1:B5)", Value::Number(70.0)),
        ("=SUMIFS(B1:B6,B1:B6,\"<>0\")", Value::Number(70.0)),
        ("=SUMIF(C1:C2,\">0\")", Value::Number(7.0)),
        ("=SUMIF(A1:A2,\"<>9\",C1:C2)", Value::Error(ErrorValue::Na)),
    ]);
}

#[test]
fn a_criterion_counts_only_the_cells_of_its_own_type() {
    let count = Value::Number;
    assert_all(&[
        ("=COUNTIF(A1:A6,\"<5\")", count(1.0)),
        ("=COUNTIF(A1:A6,\">=0\")", count(1.0)),
        ("=COUNTIF(A1:A6,0)", count(0.0)),
        ("=COUNTIF(A1:A6,1)", count(1.0)),
        ("=COUNTIF(A1:A6,3)", count(1.0)),
        ("=COUNTIF(B1:B6,\"<>10\")", count(5.0)),
        ("=COUNTIF(A1:A1,\">-5\")", count(1.0)),
        ("=COUNTIF(A1:A6,\"apple\")", count(1.0)),
        ("=COUNTIF(A1:A6,TRUE)", count(1.0)),
        ("=COUNTIF(A1:A6,\"\")", count(2.0)),
        ("=COUNTIF(A1:A6,\"=\")", count(1.0)),
        ("=COUNTIF(A1:A6,\"<>\")", count(5.0)),
        ("=COUNTIFS(A1:A6,\"<5\",B1:B6,\">5\")", count(1.0)),
        // An empty cell given as the criterion is 0.
        ("=COUNTIF(D1:D1,B9)", count(1.0)),
    ]);
}

#[test]
fn averages_and_extremes_by_criterion_follow_the_same_rules() {
    assert_all(&[
        ("=AVERAGEIF(B1:B6,\"<>0\")", Value::Number(70.0 / 3.0)),
        // The averaged cells are A2:A3, of which the second is a text.
        ("=AVERAGEIF(B1:B2,\">15\",A2:B2)", Value::Error(ErrorValue::Div0)),
        ("=AVERAGEIF(A1:A6,\"=\",B1:B6)", Value::Number(20.0)),
        ("=AVERAGEIFS(B1:B6,B1:B6,\"<>0\")", Value::Number(70.0 / 3.0)),
        ("=AVERAGEIFS(B1:B6,A1:A6,9)", Value::Error(ErrorValue::Div0)),
        ("=MINIFS(B1:B6,A1:A6,\"<>9\")", Value::Number(10.0)),
        ("=MAXIFS(C1:C2,A1:A2,\"<>9\")", Value::Error(ErrorValue::Na)),
    ]);
}

#[test]
fn an_empty_cell_is_no_figure_of_a_list_and_0_as_the_answer_of_a_formula() {
    let one = Value::Number(1.0);
    assert_all(&[
        ("=SMALL(A1:A2,1)", one.clone()),
        ("=PERCENTILE(A1:A2,0)", one.clone()),
        ("=RANK(1,A1:A2,1)", one.clone()),
        ("=GEOMEAN(A1:A2)", one),
        ("=NPV(0.1,A2:B2)", Value::Number(20.0 / 1.1)),
        ("=A2", Value::Number(0.0)),
    ]);
}

/// Cells given as `A1=1 B2='16 T!A1=x`: a number, a text (after `'` also one that reads as a number), a cell of another
/// sheet than `S`. Every other cell is empty.
struct Given(HashMap<String, Value>);

impl Given {
    fn new(cells: &str) -> Self {
        let value = |text: &str| text.parse::<f64>().map_or_else(|_| Value::text(text.trim_start_matches('\'')), Value::Number);
        Self(cells.split_whitespace().filter_map(|cell| cell.split_once('=')).map(|(at, text)| (at.to_owned(), value(text))).collect())
    }

    fn key(sheet: &str, reference: &str) -> String {
        if sheet == "S" { reference.to_owned() } else { format!("{sheet}!{reference}") }
    }

    fn eval(&mut self, formula: &str) -> Value {
        with_local_zone(Tz::UTC, || evaluate_formula(formula, self)).unwrap_or_else(|failure| panic!("{formula}: {failure:?}"))
    }

    /// The cells of `area` (`A1:B4`) as a formula reads them.
    fn area(&self, area: &str) -> Value {
        let (from, to) = area.split_once(':').expect("an area");
        let row = |at: &str| at[1..].parse::<u32>().expect("a row");
        let line = |row: u32| (from.as_bytes()[0]..=to.as_bytes()[0]).map(|column| self.cell(&format!("{}{row}", char::from(column)))).collect();
        Value::Array((row(from)..=row(to)).map(|row| Value::Array(line(row))).collect())
    }

    fn cell(&self, reference: &str) -> Value {
        self.0.get(reference).cloned().unwrap_or(Value::Null)
    }

    /// What a function answers whose answer is an array, which no formula takes.
    fn array(&self, name: &str, areas: &[&str], more: &[Value]) -> Value {
        let args: Vec<Value> = areas.iter().map(|area| self.area(area)).chain(more.iter().cloned()).collect();
        library().resolve(name).expect(name)(&args).expect(name)
    }

    fn number(&mut self, formula: &str) -> f64 {
        match self.eval(formula) {
            Value::Number(number) => number,
            other => panic!("{formula}: {other:?}"),
        }
    }

    fn assert_all(&mut self, expected: &[(&str, Value)]) {
        let answers: Vec<Value> = expected.iter().map(|(formula, _)| self.eval(formula)).collect();
        let wrong: Vec<String> = expected
            .iter()
            .zip(answers)
            .filter(|((_, want), got)| got != want)
            .map(|((formula, want), got)| format!("{formula}: {got:?} want {want:?}"))
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}

impl Context for Given {
    fn sheet(&self) -> &str {
        "S"
    }

    fn value(&mut self, sheet: &str, reference: &str) -> Result<Value, Failure> {
        Ok(self.0.get(&Self::key(sheet, reference)).cloned().unwrap_or(Value::Null))
    }

    fn extent(&mut self, sheet: &str) -> Option<Extent> {
        let of_sheet = |at: &&String| at.contains('!') == (sheet != "S") && at.starts_with(Self::key(sheet, "").as_str());
        let cells = self.0.keys().filter(of_sheet).map(|at| at.rsplit('!').next().unwrap_or(at));
        let (mut rows, mut columns) = (0_u64, 0_u64);
        for at in cells {
            rows = rows.max(at[1..].parse::<u64>().expect("a row"));
            columns = columns.max(u64::from(at.as_bytes()[0] - b'A') + 1);
        }
        Some(Extent { rows, columns })
    }

    fn defined_name(&mut self, name: &str) -> Option<String> {
        (name == "Figures").then(|| "S!$B$1".to_owned())
    }
}

fn row(numbers: &[f64]) -> Value {
    Value::Array(numbers.iter().copied().map(Value::Number).collect())
}

const NA: Value = Value::Error(ErrorValue::Na);
const NUM: Value = Value::Error(ErrorValue::Num);
const DIV0: Value = Value::Error(ErrorValue::Div0);
const VALUE: Value = Value::Error(ErrorValue::Value);

/// A1:B4 with A3 empty; D1:E3 are the same pairs without that row; H1:H9 is empty.
const PAIRS: &str = "A1=1 A2=2 A4=4 B1=2 B2=4 B3=100 B4=9 D1=1 D2=2 D3=4 E1=2 E2=4 E3=9";

#[test]
fn a_pair_with_an_empty_cell_is_left_out() {
    let mut sheet = Given::new(PAIRS);
    for name in ["CORREL", "PEARSON", "RSQ", "COVARIANCE.P", "COVARIANCE.S", "SLOPE", "INTERCEPT", "STEYX", "SUMX2MY2", "SUMX2PY2", "SUMXMY2"] {
        for (empty, filled) in [("A1:A4,B1:B4", "D1:D3,E1:E3"), ("B1:B4,A1:A4", "E1:E3,D1:D3")] {
            let want = sheet.number(&format!("={name}({filled})"));
            assert_eq!(sheet.eval(&format!("={name}({empty})")), Value::Number(want), "{name}({empty})");
        }
        assert_eq!(sheet.eval(&format!("={name}(B1:B3,A1:A4)")), NA, "{name} of two sizes");
    }
    for name in ["SUMX2MY2", "SUMX2PY2", "SUMXMY2"] {
        assert_eq!(sheet.eval(&format!("={name}(H1:H2,A3:A4)")), Value::Number(0.0), "{name} without a pair");
    }
    assert_eq!(sheet.eval("=SUMXMY2(A1:A4,B1:B4)"), Value::Number(30.0));
    assert!((sheet.number("=SLOPE(B1:B4,A1:A4)") - 33.0 / 14.0).abs() < 1e-12);
    assert!((sheet.number("=FORECAST(5,B1:B4,A1:A4)") - 79.0 / 7.0).abs() < 1e-12);
    // The value 1 has no probability, and the probability of the empty cell is not the one of 3.
    let mut chances = Given::new("A1=1 A3=3 B2=0.5 B3=0.5");
    assert_eq!(chances.eval("=PROB(A1:A3,B1:B3,3)"), NA);
    let mut chances = Given::new("A1=1 A2=2 B1=0.5 B2=0.5");
    assert_eq!(chances.eval("=PROB(A1:A3,B1:B3,1)"), Value::Number(0.5));
    assert_eq!(chances.eval("=PROB(A1:A3,B1:B2,1)"), NA, "two sizes, though the third value is empty");
}

#[test]
fn a_list_leaves_its_empty_cells_out() {
    let mut sheet = Given::new(&format!("{PAIRS} G1=-1 G3=-3"));
    for name in ["VARA", "VARPA", "STDEVA", "STDEVPA", "AVERAGEA", "MEDIAN", "MINA"] {
        let want = sheet.number(&format!("={name}(D1:D3)"));
        assert_eq!(sheet.eval(&format!("={name}(A1:A4)")), Value::Number(want), "{name}");
    }
    sheet.assert_all(&[
        ("=MEDIAN(A1:A4)", Value::Number(2.0)),
        ("=MEDIAN(H1:H2)", NUM),
        ("=MINA(A1:A4)", Value::Number(1.0)),
        ("=MAXA(G1:G3)", Value::Number(-1.0)),
        ("=MAXA(H1:H2)", Value::Number(0.0)),
        ("=LCM(D1:D3)", Value::Number(4.0)),
    ]);
    assert_eq!(sheet.array("FREQUENCY", &["A1:A4", "D1:D3"], &[]), row(&[1.0, 1.0, 1.0, 0.0]));
    assert_eq!(sheet.array("FREQUENCY", &["H1:H2", "D1:D3"], &[]), row(&[0.0; 4]));
    assert_eq!(sheet.array("FREQUENCY", &["D1:D3", "H1:H2"], &[]), row(&[3.0]));
}

#[test]
fn a_spread_of_too_few_values_divides_by_zero() {
    let mut sheet = Given::new(PAIRS);
    for name in ["VARA", "STDEVA", "VAR.S", "STDEV.S"] {
        for few in ["H1:H2", "A3:A4"] {
            assert_eq!(sheet.eval(&format!("={name}({few})")), DIV0, "{name}({few})");
        }
    }
    for name in ["VARPA", "STDEVPA", "VAR.P", "STDEV.P"] {
        assert_eq!(sheet.eval(&format!("={name}(H1:H2)")), DIV0, "{name}");
        assert_eq!(sheet.eval(&format!("={name}(A3:A4)")), Value::Number(0.0), "{name} of one value");
    }
}

#[test]
fn a_function_whose_page_gives_an_empty_cell_no_meaning_answers_an_error() {
    let mut sheet = Given::new(PAIRS);
    let Value::Array(line) = sheet.array("LINEST", &["E1:E3", "D1:D3"], &[]) else { panic!("LINEST answers two numbers") };
    let [Value::Number(slope), Value::Number(intercept)] = line[..] else { panic!("{line:?}") };
    assert!((slope - 33.0 / 14.0).abs() < 1e-12 && (intercept + 0.5).abs() < 1e-12);
    sheet.assert_all(&[
        ("=LCM(A1:A4)", VALUE),
        ("=LINEST(B1:B4,A1:A4)", VALUE),
        ("=LOGEST(B1:B4,A1:A4)", VALUE),
        ("=TREND(B1:B4,A1:A4,D1:D3)", VALUE),
        ("=GROWTH(B1:B4,A1:A4)", VALUE),
    ]);
}

#[test]
fn flows_keep_their_place() {
    let mut sheet = Given::new("A1=-100 A3=121 B1=45000 B2=45365 B3=45730 C1=-100 C2=-50 C3=250 D1=-100 D2=60 D3=70 E1=-100 E3=60 E4=70");
    let mut close = |formula: &str, want: f64| {
        let got = sheet.number(formula);
        assert!((got - want).abs() < 1e-6, "{formula}: {got} want {want}");
    };
    // 45730 is 730 days after 45000: an empty flow in between takes nothing from its date.
    close("=XNPV(0.1,A1:A3,B1:B3)", 0.0);
    close("=XIRR(A1:A3,B1:B3)", 0.1);
    // The second payment is discounted for its one year and the income not at all.
    close("=MIRR(C1:C3,0.1,0.12)", (250.0_f64 / (100.0 + 50.0 / 1.1)).sqrt() - 1.0);
    // Excel's pages: MIRR ignores an empty cell, which is no year without a flow, and a schedule reads it as no interest.
    close("=MIRR(D1:D3,0.1,0.12)", ((60.0_f64 * 1.12 + 70.0) / 100.0).sqrt() - 1.0);
    close("=FVSCHEDULE(100,H1:H2)", 100.0);
    let filled = sheet.eval("=MIRR(D1:D3,0.1,0.12)");
    sheet.assert_all(&[
        ("=MIRR(E1:E4,0.1,0.12)", filled),
        ("=MIRR(C1:C2,0.1,0.12)", DIV0),
        ("=ACCRINT(H1,\"Jul 1, 2024\",\"Feb 1, 2024\",0.05,1000,2,0)", VALUE),
    ]);
    let mut page = Given::new("A2=-120000 A3=39000 A4=30000 A5=21000 A6=37000 A7=46000");
    assert!((page.number("=MIRR(A2:A7,0.1,0.12)") - 0.126_094_130_365_9).abs() < 1e-9);
}

#[test]
fn an_empty_cell_is_the_empty_text_the_0_or_the_false_an_argument_asks_for() {
    let mut sheet = Given::new(PAIRS);
    sheet.assert_all(&[
        ("=SUBSTITUTE(H1,\"a\",\"b\")", Value::text("")),
        ("=REPLACE(H1,1,0,\"ab\")", Value::text("ab")),
        ("=REPLACE(\"abc\",1,1,H1)", Value::text("bc")),
        ("=SEARCH(H1,\"abc\")", Value::Number(1.0)),
        ("=SEARCH(\"a\",H1)", VALUE),
        ("=TEXTJOIN(\",\",TRUE,0,H1,1)", Value::text("0,1")),
        ("=TEXTJOIN(\",\",H1,1,H1,2)", Value::text("1,,2")),
        ("=SWITCH(H1,\"\",\"empty\",\"other\")", Value::text("empty")),
        ("=SWITCH(H1,0,\"zero\",\"other\")", Value::text("zero")),
        ("=SWITCH(H1,1,\"one\",\"other\")", Value::text("other")),
        ("=TYPE(H1)", Value::Number(1.0)),
        ("=LOG(100,H1)", NUM),
        ("=IMSUM(H1,\"1+2i\")", Value::text("1+2i")),
    ]);
}

/// An exception of a function ends the recalculation of the whole workbook.
#[test]
fn an_empty_cell_is_no_exception_of_a_function() {
    let mut sheet = Given::new(PAIRS);
    sheet.assert_all(&[
        ("=CONVERT(1,H1,\"m\")", NA),
        ("=DATEDIF(45000,45730,H1)", NUM),
        ("=WEEKDAY(45322,H1)", NUM),
        ("=WEEKDAY(H1)", NUM),
        ("=SUMPRODUCT(H1)", Value::Number(0.0)),
        ("=SUMPRODUCT(A1:A2,H1)", VALUE),
        ("=SUMPRODUCT(A1:A4,B1:B4)", Value::Number(46.0)),
    ]);
}

#[test]
fn an_empty_cell_is_no_key_of_a_lookup() {
    let mut sheet = Given::new("A1=1 A3=5 B1=10 B2=20 B3=30 D1=1 F1=5 D2=10 E2=20 F2=30");
    sheet.assert_all(&[
        ("=VLOOKUP(3,A1:B3,2)", Value::Number(10.0)),
        ("=VLOOKUP(H1,A1:B3,2,FALSE)", NA),
        ("=HLOOKUP(3,D1:F2,2)", Value::Number(10.0)),
        ("=LOOKUP(9,A1:A4,B1:B4)", Value::Number(30.0)),
        ("=LOOKUP(H1,A1:A4,B1:B4)", NA),
        ("=MATCH(3,A2:A3)", NA),
    ]);
    assert_eq!(sheet.array("SORT", &["A1:A3"], &[]), Value::Array(vec![row(&[1.0]), row(&[5.0]), row(&[0.0])]));
    let across = [Value::Number(1.0), Value::Number(1.0), Value::Bool(true)];
    assert_eq!(sheet.array("SORT", &["D1:F1"], &across), Value::Array(vec![row(&[1.0, 5.0, 0.0])]));
}

#[test]
fn a_database_leaves_its_empty_cells_out_and_an_empty_criterion_asks_for_nothing() {
    // The library reads a field per row.
    let mut sheet = Given::new("A1=Id B1=1 C1=2 D1=3 A2=Kind B2=a C2=a D2=b A3=Sum B3=10 D3=30 A5=Kind B5=a A6=Kind");
    sheet.assert_all(&[
        ("=DAVERAGE(A1:D3,\"Sum\",A5:B5)", Value::Number(10.0)),
        ("=DMIN(A1:D3,\"Sum\",A5:B5)", Value::Number(10.0)),
        ("=DSUM(A1:D3,\"Sum\",A6:B6)", Value::Number(40.0)),
    ]);
}

#[test]
fn the_cells_a_criterion_chooses_from_take_the_shape_of_the_tested_range() {
    let mut sheet = Given::new("A1=1 A2=2 A4=4 B1=2 B2=4 B3=100 B4=9 C1=50 C2=60 T!A1=1 T!A2=2 T!A5=5 T!B2=7 T!B5=8");
    sheet.assert_all(&[
        ("=SUMIF(A1:A4,\">1\",B1)", Value::Number(13.0)),
        ("=SUMIF(A1:A4,\">1\",Figures)", Value::Number(13.0)),
        ("=SUMIF(A1:A4,\">1\",B1:C2)", Value::Number(13.0)),
        ("=SUMIF(A1:B1,\">1\",B2)", Value::Number(60.0)),
        ("=SUMIF(A2:A2,2,B1:B4)", Value::Number(2.0)),
        ("=AVERAGEIF(A1:A4,\">1\",B1:B2)", Value::Number(6.5)),
        ("=SUMIF(A:A,\">1\",T!B:B)", Value::Number(7.0)),
    ]);
}

#[test]
fn ranges_of_several_criteria_have_one_shape() {
    let mut sheet = Given::new("A1=1 A2=2 A4=4 B1=2 B2=4 B3=100 B4=9 C1=50 C2=60 T!A1=1 T!A2=2 T!A5=5 T!B2=7 T!B5=8");
    sheet.assert_all(&[
        ("=COUNTIFS(A1:A4,\">0\",B1:B3,\">0\")", VALUE),
        ("=COUNTIFS(A1:B2,\">0\",A1:A4,\">0\")", VALUE),
        ("=SUMIFS(B1:B4,A1:A3,\">0\")", VALUE),
        ("=AVERAGEIFS(B1:B3,A1:A4,\">0\")", VALUE),
        ("=MAXIFS(B1:B4,A1,\">0\")", VALUE),
        ("=MINIFS(B1:B4,A1:B4,\">0\")", VALUE),
        ("=SUMIFS(B:B,A1:A4,\">0\")", VALUE),
        ("=SUMIFS(B1:B4,A1:A4,\">0\",B1:B4,\">2\")", Value::Number(13.0)),
        // Two whole columns are of one size, however far their sheets are used.
        ("=SUMIFS(B:B,T!A:A,\">0\")", Value::Number(6.0)),
        ("=COUNTIFS(A:A,\"<>9\",T!A:A,\">0\")", Value::Number(3.0)),
    ]);
}

#[test]
fn a_text_that_is_a_number_only_to_javascript_is_a_text() {
    Given::new("A1='16 A2='0x10 A3=16").assert_all(&[
        ("=COUNTIF(A1:A3,\"0x10\")", Value::Number(1.0)),
        ("=COUNTIF(A1:A3,\"16\")", Value::Number(2.0)),
        ("=A2+1", VALUE),
        ("=A1+1", Value::Number(17.0)),
    ]);
}
