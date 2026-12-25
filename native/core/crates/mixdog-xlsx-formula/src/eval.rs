//! The evaluator of the formula engine (`evaluateFormula` and what it calls in `portable/xlsx-formula-engine.mjs`):
//! Excel's coercions and error values, references resolved through the caller's [`Context`], and a refusal for
//! everything the engine cannot stand behind. A formula this engine cannot read is refused, never guessed: a wrong
//! number inside a model is worse than a cell the reader can see was never calculated.

use mixdog_js::time::{local_fields, utc_to_ms};
use mixdog_js::{js_trim, math};
use mixdog_office_base::a1::{column_label, column_number, parse_cell_ref};

use crate::coerce::{beside, case_utf16, decimal_number, to_js_utf16, utf16_number, wall_clock_ms};
use crate::parse::{BinaryOperator, Node, Tree, parse};
use crate::registry::{Registry, library};
use crate::value::{ErrorValue, Failure, Value};

/// A range larger than this many cells is refused.
pub const MAX_RANGE_CELLS: f64 = 200_000.0;
const DAY_MS: f64 = 86_400_000.0;

/// A function that answers for an error argument instead of inheriting it: `IF` and its family choose a branch, and
/// the `IS` tests report on the error itself.
const ERROR_TOLERANT: [&str; 11] = ["IF", "IFS", "IFERROR", "IFNA", "ISERROR", "ISERR", "ISNA", "ERROR.TYPE", "CHOOSE", "SWITCH", "NA"];

/// Excel matches `"가*"` against the cells of a range; the library compares the criterion as written and quietly counts
/// nothing. A count of nothing looks like an answer, so these are refused instead.
const CRITERIA_FUNCTIONS: [&str; 8] = ["COUNTIF", "COUNTIFS", "SUMIF", "SUMIFS", "AVERAGEIF", "AVERAGEIFS", "MAXIFS", "MINIFS"];

/// These answer about where a reference sits. This engine hands a function the value of a cell rather than the cell
/// itself, so their answer would describe something else entirely.
const NEEDS_REFERENCE: [&str; 8] = ["ROW", "COLUMN", "OFFSET", "INDIRECT", "ADDRESS", "CELL", "AREAS", "FORMULATEXT"];

/// The used extent of a sheet, in rows and columns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Extent {
    pub rows: u64,
    pub columns: u64,
}

/// What a formula is evaluated against: the workbook around its cell.
pub trait Context {
    /// The sheet the formula sits on, which a reference without a sheet name means.
    fn sheet(&self) -> &str;

    /// The value of one cell (`A1`, upper case, no `$`) of a sheet: it may recurse into the evaluation of that cell's
    /// own formula, and it fails with the refusal that evaluation ends in.
    fn value(&mut self, sheet: &str, reference: &str) -> Result<Value, Failure>;

    /// The rows and columns a sheet uses, which bounds a whole-column or whole-row reference. A workbook that cannot say
    /// leaves the default, and such a reference is refused.
    fn extent(&mut self, _sheet: &str) -> Option<Extent> {
        None
    }

    /// What a workbook name stands for, written as a formula. A name with no definition (or an empty one) is refused.
    fn defined_name(&mut self, _name: &str) -> Option<String> {
        None
    }
}

fn refuse(reason: impl Into<String>) -> Failure {
    Failure::unsupported(reason)
}

/// A named sheet, quoted by Excel when it needs it (a doubled quote is one quote of the name).
struct SplitReference {
    sheet: String,
    from: String,
    to: String,
}

fn split_reference(text: &str) -> SplitReference {
    let (sheet, body) = match text.rfind('!') {
        None => (String::new(), text),
        Some(bang) => {
            let name = &text[..bang];
            let name = name.strip_prefix('\'').unwrap_or(name);
            let name = name.strip_suffix('\'').unwrap_or(name);
            (name.replace("''", "'"), &text[bang + 1..])
        }
    };
    let body = body.replace('$', "").to_uppercase();
    let mut parts = body.splitn(3, ':');
    let from = parts.next().unwrap_or_default().to_owned();
    let to = parts.next().unwrap_or_default().to_owned();
    SplitReference { sheet, from, to }
}

fn is_column_only(text: &str) -> bool {
    (1..=3).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_uppercase())
}

fn is_row_only(text: &str) -> bool {
    (1..=7).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit())
}

/// The rectangle a reference names. `A:A` names a column of a million rows, of which the sheet uses a few: the side a
/// whole column or row runs along has no number here.
struct Area {
    sheet: String,
    column: f64,
    row: u64,
    columns: Option<f64>,
    rows: Option<u64>,
}

fn row_number(text: &str) -> u64 {
    text.parse().unwrap_or(u64::MAX)
}

impl Area {
    fn new(sheet: String, from: &str, to: &str) -> Result<Self, Failure> {
        let columns = |a: &str, b: &str| {
            let (a, b) = (column_number(a), column_number(b));
            (math::min(a, b), Some(math::abs(a - b) + 1.0))
        };
        let rows = |a: u64, b: u64| (a.min(b), Some(a.abs_diff(b).saturating_add(1)));
        let ((column, columns), (row, rows)) = if is_column_only(from) && is_column_only(to) {
            (columns(from, to), (1, None))
        } else if is_row_only(from) && is_row_only(to) {
            ((1.0, None), rows(row_number(from), row_number(to)))
        } else {
            let start = parse_cell_ref(from).map_err(Failure::Thrown)?;
            let end = parse_cell_ref(to).map_err(Failure::Thrown)?;
            (columns(&start.col, &end.col), rows(start.row, end.row))
        };
        Ok(Self { sheet, column, row, columns, rows })
    }
}

/// Excel answers a whole column or row from its used range, so this engine asks the workbook for that extent and refuses
/// when nothing can tell it: a million empty cells is not an answer worth writing into a model.
fn range_values(area: &Area, context: &mut dyn Context) -> Result<Value, Failure> {
    let mut used = |line: &str| context.extent(&area.sheet).ok_or_else(|| refuse(format!("a whole-{line} reference without a known used range")));
    let rows = match area.rows {
        Some(rows) => rows,
        None => used("column")?.rows.max(1),
    };
    let columns = match area.columns {
        Some(columns) => columns,
        None => used("row")?.columns.max(1) as f64,
    };
    if columns * (rows as f64) > MAX_RANGE_CELLS {
        return Err(refuse("the range is larger than this engine evaluates"));
    }
    let mut lines = Vec::with_capacity(rows as usize);
    for row in (0..rows).map(|step| area.row.saturating_add(step)) {
        let mut line = Vec::with_capacity(columns as usize);
        let mut column = area.column;
        while column < area.column + columns {
            line.push(context.value(&area.sheet, &format!("{}{row}", column_label(column)))?.canonical());
            column += 1.0;
        }
        lines.push(Value::Array(line));
    }
    Ok(Value::Array(lines))
}

/// The places of the ranges of a criteria function that answer for each other cell by cell.
fn criteria_ranges(name: &str, arguments: usize) -> Vec<usize> {
    match name {
        "SUMIF" | "AVERAGEIF" if arguments > 2 => vec![0, 2],
        "COUNTIFS" => (0..arguments).step_by(2).collect(),
        "SUMIFS" | "AVERAGEIFS" | "MAXIFS" | "MINIFS" => std::iter::once(0).chain((1..arguments).step_by(2)).collect(),
        _ => Vec::new(),
    }
}

/// Excel would take the implicit intersection here; this engine does not guess which cell the author meant.
fn single(value: Value) -> Result<Value, Failure> {
    if matches!(value, Value::Array(_)) { Err(refuse("a range used where one value is expected")) } else { Ok(value) }
}

/// `toNumber(value)`: blank is 0, text is its number; an error is itself and text that is no number is `#VALUE!`.
fn to_number(value: &Value) -> Result<f64, ErrorValue> {
    if value.is_blank() {
        return Ok(0.0);
    }
    match value {
        Value::Number(number) => Ok(*number),
        Value::Bool(flag) => Ok(f64::from(u8::from(*flag))),
        Value::Error(error) => Err(*error),
        Value::Text(text) => decimal_number(text).ok_or(ErrorValue::Value),
        other => {
            let numeric = utf16_number(&to_js_utf16(other));
            if numeric.is_finite() { Ok(numeric) } else { Err(ErrorValue::Value) }
        }
    }
}

fn to_text(value: &Value) -> Vec<u16> {
    match value {
        Value::Undefined | Value::Null => Vec::new(),
        Value::Bool(flag) => (if *flag { "TRUE" } else { "FALSE" }).encode_utf16().collect(),
        other => to_js_utf16(other),
    }
}

/// `ordering(x, y)` of numbers: 0 when equal, else -1 or 1 (1 for an unordered pair).
fn number_ordering(x: f64, y: f64) -> i8 {
    if x == y {
        0
    } else if x < y {
        -1
    } else {
        1
    }
}

fn arithmetic(operator: BinaryOperator, left: Value, right: Value) -> Result<Value, Failure> {
    let a = match to_number(&single(left)?) {
        Ok(number) => number,
        Err(error) => return Ok(Value::Error(error)),
    };
    let b = match to_number(&single(right)?) {
        Ok(number) => number,
        Err(error) => return Ok(Value::Error(error)),
    };
    Ok(Value::Number(match operator {
        BinaryOperator::Add => a + b,
        BinaryOperator::Subtract => a - b,
        BinaryOperator::Multiply => a * b,
        BinaryOperator::Divide => {
            if b == 0.0 {
                return Ok(Value::Error(ErrorValue::Div0));
            }
            a / b
        }
        _ => {
            let power = math::pow(a, b);
            if !power.is_finite() {
                return Ok(Value::Error(ErrorValue::Num));
            }
            power
        }
    }))
}

/// Excel's order of two values: every number comes before every text and every text before a truth value, so two types are
/// never equal.
fn value_ordering(a: &Value, b: &Value) -> i8 {
    let rank = |value: &Value| -> u8 {
        match value {
            Value::Number(_) => 0,
            Value::Bool(_) => 2,
            _ => 1,
        }
    };
    let (a, b) = (beside(a, b), beside(b, a));
    if let (Value::Number(x), Value::Number(y)) = (&a, &b) {
        return number_ordering(*x, *y);
    }
    rank(&a).cmp(&rank(&b)).then_with(|| case_utf16(&to_text(&a), true).cmp(&case_utf16(&to_text(&b), true))) as i8
}

fn compare(operator: BinaryOperator, left: Value, right: Value) -> Result<Value, Failure> {
    let a = single(left)?;
    let b = single(right)?;
    let order = value_ordering(&a, &b);
    Ok(Value::Bool(match operator {
        BinaryOperator::Equal => order == 0,
        BinaryOperator::NotEqual => order != 0,
        BinaryOperator::Less => order < 0,
        BinaryOperator::Greater => order > 0,
        BinaryOperator::LessOrEqual => order <= 0,
        _ => order >= 0,
    }))
}

fn apply(operator: BinaryOperator, left: Value, right: Value) -> Result<Value, Failure> {
    match operator {
        BinaryOperator::Concat => {
            let mut units = to_text(&single(left)?);
            units.extend(to_text(&single(right)?));
            Ok(Value::from_utf16(units).canonical())
        }
        BinaryOperator::Equal
        | BinaryOperator::NotEqual
        | BinaryOperator::Less
        | BinaryOperator::Greater
        | BinaryOperator::LessOrEqual
        | BinaryOperator::GreaterOrEqual => compare(operator, left, right),
        _ => arithmetic(operator, left, right),
    }
}

/// Excel's own epoch: day 1 is 1900-01-01 and the calendar keeps its 1900 leap-day bug, which puts the zero point at
/// 1899-12-30.
fn excel_epoch_ms() -> f64 {
    utc_to_ms(1899, 12, 30, 0, 0, 0, 0)
}

/// A serial counts calendar days, and the library builds its dates at local midnight: reading the UTC instant instead
/// of the wall-clock parts stores 31 January as 30 January plus fifteen hours on a machine east of UTC, and every
/// function that reads the serial back then answers for the wrong day.
fn excel_serial(time: f64, parsed_from_text: bool) -> Value {
    if time.is_nan() {
        return Value::Error(ErrorValue::Value);
    }
    // A date the library read out of text sits at UTC midnight rather than local midnight, and reading it by its wall
    // clock would move it into the next day.
    if parsed_from_text {
        return Value::Number((time - excel_epoch_ms()) / DAY_MS);
    }
    let Some(fields) = local_fields(time) else {
        return Value::Error(ErrorValue::Value);
    };
    let wall_clock = wall_clock_ms(
        i64::from(fields.year),
        i64::from(fields.month),
        i64::from(fields.day),
        i64::from(fields.hour),
        i64::from(fields.minute),
        i64::from(fields.second),
        i64::from(fields.millisecond),
    );
    Value::Number((wall_clock - excel_epoch_ms()) / DAY_MS)
}

/// A library result speaks JavaScript; a worksheet stores Excel's own shapes.
fn normalize(value: Value, parsed_from_text: bool) -> Result<Value, Failure> {
    Ok(match value {
        Value::Date(time) => excel_serial(time, parsed_from_text),
        Value::Error(error) if error.is_cell_error() => Value::Error(error),
        Value::Error(_) => Value::Error(ErrorValue::Value),
        Value::Undefined => Value::Text(String::new()),
        Value::Number(number) if !number.is_finite() => Value::Error(ErrorValue::Num),
        Value::Array(_) => return Err(refuse("a function that answers with an array")),
        other => other.canonical(),
    })
}

/// Every date the library builds stands at local midnight, except the one it reads out of text, which stands at UTC
/// midnight instead.
const TEXT_PARSED_DATE: [&str; 1] = ["DATEVALUE"];

/// `/(?:^|[^~])[*?]/`: a `*` or `?` that is not escaped by a `~` before it.
fn has_wildcard(text: &str) -> bool {
    let mut previous: Option<char> = None;
    for c in text.chars() {
        if (c == '*' || c == '?') && previous != Some('~') {
            return true;
        }
        previous = Some(c);
    }
    false
}

fn has_date_format_units(units: &[u16]) -> bool {
    let mut unquoted = Vec::new();
    let mut at = 0;
    while at < units.len() {
        if units[at] == 34
            && let Some(end) = units[at + 1..].iter().position(|u| *u == 34)
        {
            at += end + 2;
            continue;
        }
        unquoted.push(units[at]);
        at += 1;
    }
    let mut at = 0;
    while at < unquoted.len() {
        if unquoted[at] == 92 && unquoted.get(at + 1).is_some_and(|u| !matches!(*u, 10 | 13 | 0x2028 | 0x2029)) {
            at += 2;
            continue;
        }
        if matches!(unquoted[at], 89 | 121 | 77 | 109 | 68 | 100 | 72 | 104 | 83 | 115) {
            return true;
        }
        at += 1;
    }
    false
}

fn has_wildcard_units(units: &[u16]) -> bool {
    units.iter().enumerate().any(|(i, u)| (*u == u16::from(b'*') || *u == u16::from(b'?')) && (i == 0 || units[i - 1] != u16::from(b'~')))
}

/// What a string-typed argument is in the Node engine, where an error is its text.
fn string_argument(value: &Value) -> Option<&str> {
    match value {
        Value::Text(text) => Some(text),
        Value::Error(error) if error.is_cell_error() => Some(error.message()),
        _ => None,
    }
}

struct Evaluator<'a> {
    registry: &'a Registry,
    context: &'a mut dyn Context,
}

impl Evaluator<'_> {
    fn evaluate_node(&mut self, mut tree: Tree) -> Result<Value, Failure> {
        enum Work {
            Evaluate(usize),
            Percent(usize),
            Unary(Vec<bool>),
            Chain(std::vec::IntoIter<(BinaryOperator, usize)>),
            Right(Value, BinaryOperator, std::vec::IntoIter<(BinaryOperator, usize)>),
            Call(String, std::vec::IntoIter<usize>, Vec<Value>),
            Argument(String, std::vec::IntoIter<usize>, Vec<Value>),
            LeaveName((String, String)),
        }
        let mut work = vec![Work::Evaluate(tree.root)];
        let mut active_names = std::collections::HashSet::new();
        let mut value = Value::Undefined;
        while let Some(step) = work.pop() {
            match step {
                Work::Evaluate(id) => match tree.nodes[id].clone() {
                    Node::Literal(literal) => value = literal,
                    Node::Reference(text) => {
                        let SplitReference { sheet, from, to } = split_reference(&text);
                        let target = if sheet.is_empty() { self.context.sheet().to_owned() } else { sheet };
                        value = if to.is_empty() {
                            self.context.value(&target, &from)?.canonical()
                        } else {
                            range_values(&Area::new(target, &from, &to)?, self.context)?
                        };
                    }
                    Node::Name(name) => {
                        let target = self.context.defined_name(&name).filter(|s| !s.is_empty()).ok_or_else(|| refuse(format!("defined name {name}")))?;
                        let key = (name, target.clone());
                        // A repeated active definition cannot terminate. Node eventually
                        // throws this RangeError; report its message without exhausting Rust's stack.
                        if !active_names.insert(key.clone()) {
                            return Err(Failure::thrown("Maximum call stack size exceeded"));
                        }
                        let root = tree.append(target.strip_prefix('=').unwrap_or(&target))?;
                        work.push(Work::LeaveName(key));
                        work.push(Work::Evaluate(root));
                    }
                    Node::Percent { operand, count } => {
                        work.push(Work::Percent(count));
                        work.push(Work::Evaluate(operand));
                    }
                    Node::Unary { negations, operand } => {
                        work.push(Work::Unary(negations));
                        work.push(Work::Evaluate(operand));
                    }
                    Node::Chain { first, rest } => {
                        work.push(Work::Chain(rest.into_iter()));
                        work.push(Work::Evaluate(first));
                    }
                    Node::Call { name, mut args } => {
                        self.call_implementation(&name)?;
                        if self.read_criteria_ranges(&name, &mut args, &mut tree)? {
                            work.push(Work::Call(name, args.into_iter(), Vec::new()));
                        } else {
                            value = Value::Error(ErrorValue::Value);
                        }
                    }
                },
                Work::LeaveName(key) => {
                    active_names.remove(&key);
                }
                Work::Percent(count) => {
                    value = match to_number(&single(value)?) {
                        Err(error) => Value::Error(error),
                        Ok(mut number) => {
                            for _ in 0..count {
                                number /= 100.0;
                            }
                            Value::Number(number)
                        }
                    };
                }
                Work::Unary(signs) => {
                    value = match to_number(&single(value)?) {
                        Err(error) => Value::Error(error),
                        Ok(mut number) => {
                            for negative in signs.iter().rev() {
                                if *negative {
                                    number = -number;
                                }
                            }
                            Value::Number(number)
                        }
                    };
                }
                Work::Chain(mut rest) => {
                    if !value.is_formula_error()
                        && let Some((operator, operand)) = rest.next()
                    {
                        work.push(Work::Right(value, operator, rest));
                        work.push(Work::Evaluate(operand));
                        value = Value::Undefined;
                    }
                }
                Work::Right(left, operator, rest) => {
                    if !value.is_formula_error() {
                        value = apply(operator, left, value)?;
                    }
                    work.push(Work::Chain(rest));
                }
                Work::Call(name, mut args, values) => {
                    if let Some(next) = args.next() {
                        work.push(Work::Argument(name, args, values));
                        work.push(Work::Evaluate(next));
                    } else {
                        value = self.finish_call(&name, values)?;
                    }
                }
                Work::Argument(name, args, mut values) => {
                    values.push(value);
                    value = Value::Undefined;
                    work.push(Work::Call(name, args, values));
                }
            }
        }
        Ok(value)
    }

    /// The area an argument names, itself or through a workbook name; `None` for any other argument.
    fn area_of(&mut self, id: usize, tree: &mut Tree) -> Option<Area> {
        let mut id = id;
        if let Node::Name(name) = &tree.nodes[id] {
            let target = self.context.defined_name(name)?;
            id = tree.append(target.strip_prefix('=').unwrap_or(&target)).ok()?;
        }
        let Node::Reference(text) = &tree.nodes[id] else { return None };
        let SplitReference { sheet, from, to } = split_reference(text);
        let sheet = if sheet.is_empty() { self.context.sheet().to_owned() } else { sheet };
        Area::new(sheet, &from, if to.is_empty() { &from } else { &to }).ok()
    }

    /// Reads the ranges of a criteria function in one shape, each argument becoming what was read. `SUMIF` and `AVERAGEIF`
    /// take from the third range only its first cell and give it the shape of the first; the functions of several criteria
    /// answer `#VALUE!` for ranges of two shapes, which is `false` here. Whole columns go on to the last row any of their
    /// sheets uses.
    fn read_criteria_ranges(&mut self, name: &str, args: &mut [usize], tree: &mut Tree) -> Result<bool, Failure> {
        let places = criteria_ranges(name, args.len());
        let mut areas = Vec::with_capacity(places.len());
        for place in &places {
            let Some(area) = args.get(*place).and_then(|id| self.area_of(*id, tree)) else { return Ok(true) };
            areas.push(area);
        }
        let Some((columns, rows)) = areas.first().map(|area| (area.columns, area.rows)) else { return Ok(true) };
        if !matches!(name, "SUMIF" | "AVERAGEIF") && areas.iter().any(|area| (area.columns, area.rows) != (columns, rows)) {
            return Ok(false);
        }
        let mut used = Extent { rows: 1, columns: 1 };
        if columns.is_none() || rows.is_none() {
            for area in &areas {
                let Some(extent) = self.context.extent(&area.sheet) else { return Ok(true) };
                used = Extent { rows: used.rows.max(extent.rows), columns: used.columns.max(extent.columns) };
            }
        }
        for (place, area) in places.into_iter().zip(areas) {
            let area = Area { columns: Some(columns.unwrap_or(used.columns as f64)), rows: Some(rows.unwrap_or(used.rows)), ..area };
            let value = range_values(&area, self.context)?;
            args[place] = tree.nodes.len();
            tree.nodes.push(Node::Literal(value));
        }
        Ok(true)
    }

    fn call_implementation(&self, name: &str) -> Result<crate::registry::Function, Failure> {
        if NEEDS_REFERENCE.contains(&name) {
            return Err(refuse(format!("{name}, which answers about a cell this engine reads as a value")));
        }
        self.registry.resolve(name).ok_or_else(|| refuse(format!("{name} is not implemented")))
    }

    fn finish_call(&self, name: &str, args: Vec<Value>) -> Result<Value, Failure> {
        let implementation = self.call_implementation(name)?;
        if name == "TEXT" {
            let format = args.get(1).map_or_else(|| "undefined".encode_utf16().collect(), to_js_utf16);
            if has_date_format_units(&format) {
                return Err(refuse("TEXT with a date format, which this engine cannot render"));
            }
        }
        if CRITERIA_FUNCTIONS.contains(&name)
            && args.iter().any(|value| if value.is_text() { has_wildcard_units(&to_js_utf16(value)) } else { string_argument(value).is_some_and(has_wildcard) })
        {
            return Err(refuse(format!("{name} with a wildcard criterion, which this engine does not match")));
        }
        if !ERROR_TOLERANT.contains(&name)
            && !crate::functions::orders_its_own_errors(name)
            && let Some(failed) = args.iter().find(|value| value.is_formula_error())
        {
            return Ok(failed.clone());
        }
        normalize(implementation(&args)?, TEXT_PARSED_DATE.contains(&name))
    }
}

/// The value of one formula, read in the context of its own sheet, with the functions of the whole library.
/// `context.value(sheet, reference)` answers with a cell's value and may recurse. Fails with a refusal when the formula
/// is outside what this engine reads.
pub fn evaluate_formula(formula: &str, context: &mut dyn Context) -> Result<Value, Failure> {
    evaluate_formula_with(library(), formula, context)
}

/// [`evaluate_formula`] with the functions of `registry`.
pub fn evaluate_formula_with(registry: &Registry, formula: &str, context: &mut dyn Context) -> Result<Value, Failure> {
    let text = formula.strip_prefix('=').unwrap_or(formula);
    if js_trim(text).is_empty() {
        return Err(refuse("the formula is empty"));
    }
    // `/\[[^\]]*\]/`: a bracket that is closed later.
    if text.find('[').is_some_and(|open| text[open..].contains(']')) {
        return Err(refuse("a workbook or table reference"));
    }
    let tree = parse(text)?;
    let mut evaluator = Evaluator { registry, context };
    // A formula that comes to an empty cell answers 0.
    match evaluator.evaluate_node(tree)? {
        Value::Null => Ok(Value::Number(0.0)),
        value => normalize(value, false),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::coerce::flatten;
    use crate::registry::Table;

    struct Cells {
        sheet: &'static str,
        cells: HashMap<(String, String), Value>,
        names: HashMap<String, String>,
        extent: Option<Extent>,
        asked: Vec<String>,
    }

    impl Cells {
        fn new() -> Self {
            let mut cells = HashMap::new();
            for (reference, value) in
                [("A1", Value::Number(2.0)), ("A2", Value::Number(3.0)), ("B1", Value::text("north")), ("C1", Value::Bool(true)), ("D1", Value::text("#N/A"))]
            {
                cells.insert(("Sheet1".to_owned(), reference.to_owned()), value);
            }
            cells.insert(("Raw Data".to_owned(), "B2".to_owned()), Value::Number(21.0));
            Self { sheet: "Sheet1", cells, names: HashMap::new(), extent: None, asked: Vec::new() }
        }
    }

    impl Context for Cells {
        fn sheet(&self) -> &str {
            self.sheet
        }

        fn value(&mut self, sheet: &str, reference: &str) -> Result<Value, Failure> {
            self.asked.push(format!("{sheet}!{reference}"));
            Ok(self.cells.get(&(sheet.to_owned(), reference.to_owned())).cloned().unwrap_or_else(|| Value::text("")))
        }

        fn extent(&mut self, _sheet: &str) -> Option<Extent> {
            self.extent
        }

        fn defined_name(&mut self, name: &str) -> Option<String> {
            self.names.get(name).cloned()
        }
    }

    fn sum(args: &[Value]) -> Result<Value, Failure> {
        Ok(Value::Number(flatten(args).iter().filter_map(|value| if let Value::Number(n) = value { Some(*n) } else { None }).sum()))
    }

    fn if_function(args: &[Value]) -> Result<Value, Failure> {
        let truthy = args.first().is_some_and(crate::coerce::is_truthy);
        Ok(args.get(if truthy { 1 } else { 2 }).cloned().unwrap_or(Value::Bool(truthy)))
    }

    fn if_error(args: &[Value]) -> Result<Value, Failure> {
        Ok(match args.first() {
            Some(Value::Error(_)) => args.get(1).cloned().unwrap_or(Value::Undefined),
            Some(other) => other.clone(),
            None => Value::Undefined,
        })
    }

    fn array_answer(_: &[Value]) -> Result<Value, Failure> {
        Ok(Value::Array(vec![Value::Number(1.0)]))
    }

    fn undefined_answer(_: &[Value]) -> Result<Value, Failure> {
        Ok(Value::Undefined)
    }

    fn calc_answer(_: &[Value]) -> Result<Value, Failure> {
        Ok(Value::Error(ErrorValue::Calc))
    }

    fn infinity_answer(_: &[Value]) -> Result<Value, Failure> {
        Ok(Value::Number(f64::INFINITY))
    }

    fn date_answer(_: &[Value]) -> Result<Value, Failure> {
        Ok(Value::Date(mixdog_js::time::local_to_utc_ms(2024, 1, 31, 0, 0, 0, 0)))
    }

    fn thrower(_: &[Value]) -> Result<Value, Failure> {
        Err(Failure::thrown("boom"))
    }

    const TABLE: Table = &[
        ("SUM", sum),
        ("IF", if_function),
        ("IFERROR", if_error),
        ("COUNTIF", sum),
        ("TEXT", sum),
        ("ARRAY", array_answer),
        ("NOTHING", undefined_answer),
        ("CALC", calc_answer),
        ("INFINITY", infinity_answer),
        ("DATE", date_answer),
        ("THROW", thrower),
    ];

    fn run(formula: &str) -> Result<Value, Failure> {
        run_in(&mut Cells::new(), formula)
    }

    fn run_in(cells: &mut Cells, formula: &str) -> Result<Value, Failure> {
        evaluate_formula_with(&Registry::new(&[TABLE]), formula, cells)
    }

    fn number(formula: &str) -> f64 {
        match run(formula) {
            Ok(Value::Number(number)) => number,
            other => panic!("{formula}: {other:?}"),
        }
    }

    fn error(formula: &str) -> ErrorValue {
        match run(formula) {
            Ok(Value::Error(error)) => error,
            other => panic!("{formula}: {other:?}"),
        }
    }

    fn truth(formula: &str) -> bool {
        match run(formula) {
            Ok(Value::Bool(flag)) => flag,
            other => panic!("{formula}: {other:?}"),
        }
    }

    fn refusal(formula: &str) -> String {
        match run(formula) {
            Err(Failure::Unsupported(refusal)) => refusal.reason,
            other => panic!("{formula}: {other:?}"),
        }
    }

    fn text_of(formula: &str) -> String {
        match run(formula) {
            Ok(Value::Text(text)) => text,
            other => panic!("{formula}: {other:?}"),
        }
    }

    #[test]
    fn precedence_coercion_and_error_propagation() {
        assert_eq!(number("=2+3*4"), 14.0);
        assert_eq!(number("=(1+2)*3"), 9.0);
        // Excel binds unary minus tighter than the power operator, so this is 4.
        assert_eq!(number("=-2^2"), 4.0);
        assert_eq!(number("=2^3^2"), 64.0);
        assert_eq!(number("=10%"), 0.1);
        assert_eq!(number("=A1+A2"), 5.0);
        assert_eq!(number("=ZZ9+1"), 1.0);
        assert_eq!(number("=\"3\"+4"), 7.0);
        assert_eq!(number("=TRUE+1"), 2.0);
        assert_eq!(text_of("=\"a\"&\"b\""), "ab");
        assert_eq!(text_of("=1&2"), "12");
        assert_eq!(text_of("=0.1+0.2&\"\""), "0.30000000000000004");
        assert!(truth("=A1>1") && truth("=B1=\"NORTH\"") && truth("=\"a\"<\"B\"") && truth("=2<\"a\""));
        assert_eq!(error("=A1/0"), ErrorValue::Div0);
        assert_eq!(error("=A1/0+1"), ErrorValue::Div0);
        assert_eq!(error("=\"x\"+1"), ErrorValue::Value);
        assert_eq!(error("=(-8)^(1/3)"), ErrorValue::Num);
        assert_eq!(error("=10^400"), ErrorValue::Num);
        assert_eq!(error("=D1+1"), ErrorValue::Na);
        // A text that reads as an error is that error, also when a formula builds it.
        assert_eq!(error("=\"#N\"&\"/A\""), ErrorValue::Na);
    }

    #[test]
    fn a_range_where_one_value_is_expected_is_refused() {
        assert_eq!(refusal("=A1:A2+1"), "a range used where one value is expected");
        assert_eq!(refusal("=A1:A2"), "a function that answers with an array");
        assert_eq!(refusal("=ARRAY()"), "a function that answers with an array");
    }

    #[test]
    fn functions_read_ranges_and_error_tolerant_ones_keep_the_error() {
        assert_eq!(number("=SUM(A1:A2)"), 5.0);
        assert_eq!(number("=sum(A1:A2,10)"), 15.0);
        assert_eq!(number("=_xlfn.SUM(1,2)"), 3.0);
        assert_eq!(number("=IF(A1>1,10,20)"), 10.0);
        assert_eq!(text_of("=IFERROR(1/0,\"safe\")"), "safe");
        // The error of an argument is the answer of a function that does not tolerate it.
        assert_eq!(error("=SUM(1/0,2)"), ErrorValue::Div0);
        assert_eq!(error("=SUM(1,#N/A)"), ErrorValue::Na);
        assert_eq!(text_of("=NOTHING()"), "");
        assert_eq!(error("=CALC()"), ErrorValue::Value);
        assert_eq!(error("=INFINITY()"), ErrorValue::Num);
        assert_eq!(error("=1e999"), ErrorValue::Num);
        assert_eq!(run("=THROW()"), Err(Failure::thrown("boom")));
    }

    #[test]
    fn dates_answer_as_serials_in_the_local_zone() {
        let seoul: mixdog_js::time::Tz = "Asia/Seoul".parse().expect("zone");
        let los_angeles: mixdog_js::time::Tz = "America/Los_Angeles".parse().expect("zone");
        for zone in [seoul, los_angeles] {
            mixdog_js::time::with_local_zone(zone, || assert_eq!(number("=DATE()"), 45322.0));
        }
    }

    #[test]
    fn refusals_carry_the_node_texts() {
        assert_eq!(refusal("=NOTAFUNCTION(1)"), "NOTAFUNCTION is not implemented");
        assert_eq!(refusal("=TaxRate*2"), "defined name TaxRate");
        assert_eq!(refusal("=[Book1]Sheet1!A1"), "a workbook or table reference");
        assert_eq!(refusal("=SUM(A1:A2"), "the call is never closed");
        assert_eq!(refusal("="), "the formula is empty");
        assert_eq!(refusal("=  "), "the formula is empty");
        assert_eq!(refusal("=SUM(A:A)"), "a whole-column reference without a known used range");
        assert_eq!(refusal("=SUM(1:2)"), "a whole-row reference without a known used range");
        let wildcard = "COUNTIF with a wildcard criterion, which this engine does not match";
        assert_eq!(refusal("=COUNTIF(A1:A2,\"n*\")"), wildcard);
        assert_eq!(refusal("=COUNTIF(A1:A2,\"nor?h\")"), wildcard);
        assert_eq!(refusal("=COUNTIF(A1:A2,#NAME?)"), wildcard);
        assert_eq!(number("=COUNTIF(A1:A2,\"n~*\")"), 5.0);
        assert_eq!(refusal("=ROW(A1)"), "ROW, which answers about a cell this engine reads as a value");
        assert_eq!(refusal("=FORMULATEXT(A1)"), "FORMULATEXT, which answers about a cell this engine reads as a value");
        let date_format = "TEXT with a date format, which this engine cannot render";
        assert_eq!(refusal("=TEXT(A1,\"yyyy-mm-dd\")"), date_format);
        // A format of digits and of quoted or escaped letters is no date format; a missing one reads as `undefined`.
        assert_eq!(number("=TEXT(1,\"0.00\")"), 1.0);
        assert_eq!(number("=TEXT(1,\"0 \"\"days\"\"\")"), 1.0);
        assert_eq!(number("=TEXT(1,\"0\\d\")"), 1.0);
        assert_eq!(refusal("=TEXT(1)"), date_format);
    }

    #[test]
    fn whole_columns_and_rows_are_bounded_by_the_used_extent() {
        let mut cells = Cells::new();
        cells.extent = Some(Extent { rows: 2, columns: 3 });
        assert_eq!(run_in(&mut cells, "=SUM(A:A)"), Ok(Value::Number(5.0)));
        assert_eq!(cells.asked, ["Sheet1!A1", "Sheet1!A2"]);
        cells.asked.clear();
        assert_eq!(run_in(&mut cells, "=SUM(1:1)"), Ok(Value::Number(2.0)));
        assert_eq!(cells.asked, ["Sheet1!A1", "Sheet1!B1", "Sheet1!C1"]);
    }

    #[test]
    fn references_name_their_sheet_quoted_or_bare() {
        assert_eq!(number("='Raw Data'!B2*2"), 42.0);
        assert_eq!(text_of("='raw data'!B2"), "");
        let mut cells = Cells::new();
        run_in(&mut cells, "=SUM('It''s'!$b$2:C3)").expect("sum");
        assert_eq!(cells.asked, ["It's!B2", "It's!C2", "It's!B3", "It's!C3"]);
    }

    #[test]
    fn a_range_is_read_in_row_order_and_bounded() {
        let mut cells = Cells::new();
        run_in(&mut cells, "=SUM(B2:A1)").expect("sum");
        assert_eq!(cells.asked, ["Sheet1!A1", "Sheet1!B1", "Sheet1!A2", "Sheet1!B2"]);
        assert_eq!(refusal("=SUM(A1:ZZZ9999999)"), "the range is larger than this engine evaluates");
        assert_eq!(run("=SUM(A0:B1)"), Err(Failure::thrown("Invalid cell reference: A0")));
        assert_eq!(text_of("=A0"), "");
    }

    #[test]
    fn defined_names_read_as_what_they_stand_for() {
        let mut cells = Cells::new();
        cells.names.insert("TaxRate".to_owned(), "'Raw Data'!$B$2".to_owned());
        cells.names.insert("Uplift".to_owned(), "=1.5".to_owned());
        cells.names.insert("Empty".to_owned(), String::new());
        cells.names.insert("Loop".to_owned(), "Loop+1".to_owned());
        assert_eq!(run_in(&mut cells, "=TaxRate*21"), Ok(Value::Number(441.0)));
        assert_eq!(run_in(&mut cells, "=Uplift*4"), Ok(Value::Number(6.0)));
        assert!(matches!(run_in(&mut cells, "=Empty+1"), Err(Failure::Unsupported(refusal)) if refusal.reason == "defined name Empty"));
        // Match Node's thrown circular-name result without overflowing the Rust stack.
        assert_eq!(run_in(&mut cells, "=Loop"), Err(Failure::thrown("Maximum call stack size exceeded")));
    }

    #[test]
    fn a_very_long_formula_does_not_exhaust_the_stack() {
        let long = format!("={}", vec!["1"; 20_000].join("+"));
        assert_eq!(number(&long), 20_000.0);
        let signs = format!("={}1", "-".repeat(20_001));
        assert_eq!(number(&signs), -1.0);
    }

    #[test]
    fn deep_groups_calls_and_defined_names_do_not_use_the_native_stack() {
        let registry = Registry::new(&[&[("SUM", sum)]]);
        let mut cells = Cells::new();
        for depth in [255, 256, 257, 600, 20_000] {
            let groups = format!("{}1{}", "(".repeat(depth), ")".repeat(depth));
            assert_eq!(evaluate_formula_with(&registry, &groups, &mut cells), Ok(Value::Number(1.0)));
            let calls = format!("{}1{}", "SUM(".repeat(depth), ")".repeat(depth));
            assert_eq!(evaluate_formula_with(&registry, &calls, &mut cells), Ok(Value::Number(1.0)));
        }
        for index in 0..2_000 {
            cells.names.insert(format!("NAME_{index}"), format!("NAME_{}", index + 1));
        }
        cells.names.insert("NAME_2000".into(), "7".into());
        assert_eq!(evaluate_formula_with(&registry, "NAME_0", &mut cells), Ok(Value::Number(7.0)));
        cells.names.insert("LOOP".into(), "LOOP".into());
        assert_eq!(evaluate_formula_with(&registry, "LOOP", &mut cells), Err(Failure::thrown("Maximum call stack size exceeded")));
        // Repeated sibling use is not a cycle; only active definitions count.
        assert_eq!(evaluate_formula_with(&registry, "NAME_0+NAME_0", &mut cells), Ok(Value::Number(14.0)));
    }
}
