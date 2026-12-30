//! The restore of a workbook in the user's Excel, step by step against a workbook that keeps Excel's own rules: a copy after a hidden
//! sheet lands after the last visible one, a very hidden sheet is neither copied nor deleted, a name is held by one sheet or table, and
//! what refers to a sheet follows its name and is lost with it. What the calls themselves are is held in `actions.rs`.

use std::any::Any;
use std::cell::RefCell;
use std::io::Cursor;
use std::io::Write;
use std::path::Path;
use std::rc::Rc;

use mixdog_fsio::Unlaned;
use mixdog_office_com::actions::document::restore_excel_checkpoint;
use mixdog_office_com::com::Call;
use mixdog_office_com::com::ComError;
use mixdog_office_com::com::ComObject;
use mixdog_office_com::com::DISP_E_MEMBERNOTFOUND;
use mixdog_office_com::com::ItemSource;
use mixdog_office_com::com::Obj;
use mixdog_office_com::com::SafeArray;
use mixdog_office_com::com::Value as Com;
use mixdog_office_com::excel::edit::Editor;
use mixdog_office_com::format::EditContext;
use mixdog_office_com::format::FormatEditor;
use mixdog_office_com::office::Env;
use mixdog_office_com::office::ScriptedApplications;
use mixdog_office_com::platform::FakePlatform;
use mixdog_office_com::ps::payload;
use mixdog_office_com::state::ChartExcel;

const BOOK: &str = "C:\\work\\book.xlsx";

const VISIBLE: i32 = -1;
const HIDDEN: i32 = 0;
const VERY_HIDDEN: i32 = 2;

const WORKSHEET: i32 = -4167;
const CHART: i32 = -4109;

// ---------------------------------------------------------------------------------------------------------------------
// The workbooks.

#[derive(Clone, Debug, PartialEq, Eq)]
struct Sheet {
    id: u32,
    name: String,
    content: &'static str,
    visible: i32,
    table: Option<String>,
    /// A formula, `=Sheet!A1` or `=[book.xlsx]Sheet!A1`.
    reads: String,
    chart: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Name {
    name: String,
    visible: bool,
    refers_to: String,
}

#[derive(Clone, Debug)]
struct Book {
    sheets: Vec<Sheet>,
    names: Vec<Name>,
}

/// Gives the reference in `text` another sheet, where `change` has one for the sheet it names.
fn refer(text: &mut String, change: &dyn Fn(&str) -> Option<String>) {
    let changed = text.strip_prefix('=').and_then(|text| text.rsplit_once('!')).and_then(|(sheet, cell)| change(sheet).map(|sheet| format!("={sheet}!{cell}")));
    if let Some(changed) = changed {
        *text = changed;
    }
}

impl Book {
    fn refer(&mut self, change: &dyn Fn(&str) -> Option<String>) {
        for text in self.sheets.iter_mut().map(|sheet| &mut sheet.reads).chain(self.names.iter_mut().map(|name| &mut name.refers_to)) {
            refer(text, change);
        }
    }

    fn sorted_names(&self) -> Vec<Name> {
        let mut names = self.names.clone();
        names.sort();
        names
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

fn unused(name: &str, taken: &[String], numbered: impl Fn(u32) -> String) -> String {
    let free = |name: &String| !taken.iter().any(|other| other.eq_ignore_ascii_case(name));
    std::iter::once(name.to_owned()).chain((2..).map(numbered)).find(free).expect("a free name")
}

// ---------------------------------------------------------------------------------------------------------------------
// Excel.

/// The call at which Excel refuses: that one alone, or from it on every one (the user is editing a cell).
#[derive(Clone, Copy, Debug)]
enum Fault {
    None,
    At(usize),
    From(usize),
}

struct Excel {
    /// The user's workbook and the checkpoint.
    books: [Book; 2],
    /// The checkpoint's file.
    checkpoint: String,
    alerts: bool,
    /// Excel does not take its alerts back.
    silenced: bool,
    last_id: u32,
    calls: usize,
    fault: Fault,
}

const SILENCED: &str = "Excel is busy.";

fn failure(message: &str) -> ComError {
    ComError { hresult: -2_146_827_284, inner_hresult: -2_146_827_284, message: message.to_owned(), inner_message: message.to_owned(), unknown_member: false }
}

impl Excel {
    fn new(books: [Book; 2], checkpoint: &str, fault: Fault) -> Rc<RefCell<Self>> {
        Rc::new(RefCell::new(Self { books, checkpoint: checkpoint.to_owned(), alerts: true, silenced: false, last_id: 100, calls: 0, fault }))
    }

    fn call(&mut self) -> Result<(), ComError> {
        self.calls += 1;
        let refuses = match self.fault {
            Fault::None => false,
            Fault::At(at) => self.calls == at,
            Fault::From(at) => self.calls >= at,
        };
        if refuses { Err(failure("Call was rejected by callee.")) } else { Ok(()) }
    }

    fn find(&self, id: u32) -> Result<(usize, usize), ComError> {
        let place = |book: usize| self.books[book].sheets.iter().position(|sheet| sheet.id == id).map(|at| (book, at));
        place(0).or_else(|| place(1)).ok_or_else(|| failure("The object invoked has disconnected from its clients."))
    }

    fn rename(&mut self, id: u32, name: &str) -> Result<Com, ComError> {
        let (book, at) = self.find(id)?;
        let book = &mut self.books[book];
        if book.sheets.iter().any(|other| other.id != id && other.name.eq_ignore_ascii_case(name)) {
            return Err(failure("That name is already taken. Try a different one."));
        }
        let old = std::mem::replace(&mut book.sheets[at].name, name.to_owned());
        book.refer(&|sheet| (sheet == old).then(|| name.to_owned()));
        Ok(Com::Empty)
    }

    /// A copy of sheet `id` put at `place` of the workbook `into`. Sheets copied `together` read each other's copies.
    fn insert_copy(&mut self, id: u32, into: usize, place: usize, together: &[u32]) -> Result<(), ComError> {
        let (from, at) = self.find(id)?;
        let mut copy = self.books[from].sheets[at].clone();
        if copy.visible == VERY_HIDDEN {
            return Err(failure("Copy method of Worksheet class failed"));
        }
        self.last_id += 1;
        copy.id = self.last_id;
        if from != into {
            let group: Vec<&str> = self.books[from].sheets.iter().filter(|sheet| together.contains(&sheet.id)).map(|sheet| sheet.name.as_str()).collect();
            let file = file_name(&self.checkpoint);
            refer(&mut copy.reads, &|sheet| (!sheet.starts_with('[') && !group.contains(&sheet)).then(|| format!("[{file}]{sheet}")));
        }
        let sheets = &mut self.books[into].sheets;
        let names: Vec<String> = sheets.iter().map(|sheet| sheet.name.clone()).collect();
        copy.name = unused(&copy.name, &names, |number| format!("{} ({number})", copy.name));
        let tables: Vec<String> = sheets.iter().filter_map(|sheet| sheet.table.clone()).collect();
        copy.table = copy.table.as_ref().map(|table| unused(table, &tables, |number| format!("{table}{number}")));
        sheets.insert(place, copy);
        Ok(())
    }

    fn copy_after(&mut self, id: u32, after: u32) -> Result<Com, ComError> {
        let (into, place) = self.find(after)?;
        let sheets = &self.books[into].sheets;
        let place =
            if sheets[place].visible == VISIBLE { place + 1 } else { sheets.iter().rposition(|sheet| sheet.visible == VISIBLE).map_or(0, |last| last + 1) };
        self.insert_copy(id, into, place, &[])?;
        Ok(Com::Empty)
    }

    fn copy_before(&mut self, ids: &[u32], before: u32) -> Result<Com, ComError> {
        for id in ids {
            let (into, place) = self.find(before)?;
            self.insert_copy(*id, into, place, ids)?;
        }
        Ok(Com::Empty)
    }

    /// An empty sheet behind the others.
    fn add_sheet(&mut self, book: usize) -> u32 {
        self.last_id += 1;
        let sheets = &mut self.books[book].sheets;
        let names: Vec<String> = sheets.iter().map(|sheet| sheet.name.clone()).collect();
        let name = unused("Sheet1", &names, |number| format!("Sheet{number}"));
        sheets.push(Sheet { id: self.last_id, name, content: "", visible: VISIBLE, table: None, reads: String::new(), chart: false });
        self.last_id
    }

    fn delete(&mut self, id: u32) -> Result<Com, ComError> {
        let (book, at) = self.find(id)?;
        let book = &mut self.books[book];
        let shown = book.sheets.iter().filter(|sheet| sheet.visible == VISIBLE).count();
        let visible = book.sheets[at].visible;
        if visible == VERY_HIDDEN || (visible == VISIBLE && shown == 1) {
            return Err(failure("Delete method of Worksheet class failed"));
        }
        let gone = book.sheets.remove(at).name;
        book.refer(&|sheet| (sheet == gone).then(|| "#REF".to_owned()));
        Ok(Com::Bool(true))
    }

    fn name_table(&mut self, id: u32, name: &str) -> Result<Com, ComError> {
        let (book, at) = self.find(id)?;
        let sheets = &mut self.books[book].sheets;
        if sheets.iter().any(|other| other.id != id && other.table.as_ref().is_some_and(|table| table.eq_ignore_ascii_case(name))) {
            return Err(failure("A table or a name of that name already exists."));
        }
        sheets[at].table = Some(name.to_owned());
        Ok(Com::Empty)
    }

    fn add_name(&mut self, book: usize, added: Name) -> Result<Com, ComError> {
        let book = &mut self.books[book];
        let sheet = added.refers_to.trim_start_matches('=').rsplit_once('!').map_or("", |(sheet, _)| sheet);
        if sheet != "#REF" && !book.sheets.iter().any(|other| other.name == sheet) {
            return Err(failure("The syntax of this name isn't correct."));
        }
        // A name that is there keeps the letters it was first written with.
        match book.names.iter().position(|other| other.name.eq_ignore_ascii_case(&added.name)) {
            Some(at) => book.names[at] = Name { name: book.names[at].name.clone(), ..added },
            None => book.names.push(added),
        }
        Ok(Com::Empty)
    }

    fn links(&self, book: usize) -> Com {
        let read = |file: &str| self.books[book].sheets.iter().any(|sheet| sheet.reads.starts_with(&format!("=[{file}]")));
        let links: Vec<Com> = ["C:\\work\\other.xlsx", self.checkpoint.as_str()].into_iter().filter(|path| read(file_name(path))).map(Com::from).collect();
        if links.is_empty() { Com::Empty } else { Com::Array(SafeArray::one_d(1, links)) }
    }

    fn change_link(&mut self, book: usize, from: &str, to: &str) -> Result<Com, ComError> {
        assert_eq!(to, BOOK, "the links to the checkpoint become the workbook's own");
        let file = format!("[{}]", file_name(from));
        let book = &mut self.books[book];
        let names: Vec<String> = book.sheets.iter().map(|sheet| sheet.name.clone()).collect();
        book.refer(&|sheet| {
            sheet.strip_prefix(file.as_str()).map(|sheet| if names.iter().any(|name| name == sheet) { sheet.to_owned() } else { "#REF".to_owned() })
        });
        Ok(Com::Empty)
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The objects a host holds of it.

#[derive(Clone, Debug, PartialEq, Eq)]
enum Which {
    App,
    /// The workbook the user looks at.
    InFront,
    Workbooks,
    Book(usize),
    Sheets(usize),
    /// Sheets taken by an array of names.
    Group(Vec<u32>),
    Sheet(u32),
    Pivots,
    Tables(u32),
    Table(u32),
    Names(usize),
    Name(usize, String),
}

struct Node {
    excel: Rc<RefCell<Excel>>,
    which: Which,
}

struct Items(std::vec::IntoIter<Com>);

impl ItemSource for Items {
    fn next_item(&mut self) -> Result<Option<Com>, ComError> {
        Ok(self.0.next())
    }
}

fn object(excel: &Rc<RefCell<Excel>>, which: Which) -> Com {
    Com::Dispatch(Obj::new(Rc::new(Node { excel: Rc::clone(excel), which })))
}

fn text(value: &Com) -> &str {
    value.as_str().unwrap_or_else(|| panic!("not a text: {value:?}"))
}

fn sheet_id(value: &Com) -> u32 {
    let node = value.as_obj().and_then(|object| object.backend().as_any().downcast_ref::<Node>()).map(|node| &node.which);
    match node {
        Some(Which::Sheet(id)) => *id,
        other => panic!("not a sheet: {other:?}"),
    }
}

impl Node {
    fn sheet(&self, excel: &mut Excel, id: u32, call: &Call<'_>) -> Result<Com, ComError> {
        let (book, at) = excel.find(id)?;
        let sheet = &mut excel.books[book].sheets[at];
        match (call.member, call.value) {
            ("Name", None) => Ok(Com::from(sheet.name.as_str())),
            ("Name", Some(name)) => excel.rename(id, text(name)),
            ("Visible", None) => Ok(Com::I4(sheet.visible)),
            ("Visible", Some(visible)) => {
                sheet.visible = visible.as_i64().and_then(|visible| i32::try_from(visible).ok()).expect("how visible");
                Ok(Com::Empty)
            }
            ("Type", _) => Ok(Com::I4(if sheet.chart { CHART } else { WORKSHEET })),
            ("ProtectContents", _) => Ok(Com::Bool(false)),
            ("ListObjects", _) if !sheet.chart => Ok(object(&self.excel, Which::Tables(id))),
            ("PivotTables", _) if !sheet.chart => Ok(object(&self.excel, Which::Pivots)),
            ("Select", _) => Ok(Com::Empty),
            ("Copy", _) => match call.args {
                [before] => excel.copy_before(&[id], sheet_id(before)),
                [_, after] => excel.copy_after(id, sheet_id(after)),
                other => panic!("copied to {other:?}"),
            },
            ("Delete", _) => excel.delete(id),
            _ => Err(ComError { hresult: DISP_E_MEMBERNOTFOUND, inner_hresult: DISP_E_MEMBERNOTFOUND, unknown_member: true, ..failure("no such member") }),
        }
    }

    fn defined_name(excel: &mut Excel, book: usize, name: &str, member: &str) -> Result<Com, ComError> {
        let names = &mut excel.books[book].names;
        let at = names.iter().position(|other| other.name == name).ok_or_else(|| failure("The name is gone."))?;
        Ok(match member {
            "Name" => Com::from(name),
            "Visible" => Com::Bool(names[at].visible),
            "RefersTo" => Com::from(names[at].refers_to.as_str()),
            "Delete" => {
                names.remove(at);
                Com::Empty
            }
            other => panic!("a name has no {other}"),
        })
    }
}

impl ComObject for Node {
    fn invoke(&self, call: &Call<'_>) -> Result<Com, ComError> {
        let mut excel = self.excel.borrow_mut();
        let excel = &mut *excel;
        let of = |which: Which| Ok(object(&self.excel, which));
        if !matches!(self.which, Which::App | Which::InFront | Which::Workbooks) && call.member != "Close" {
            excel.call()?;
        }
        match (&self.which, call.member) {
            (Which::App, "DisplayAlerts") => match call.value {
                Some(value) => {
                    let alerts = value.as_bool().expect("a truth value");
                    if alerts && excel.silenced {
                        return Err(failure(SILENCED));
                    }
                    excel.alerts = alerts;
                    Ok(Com::Empty)
                }
                None => Ok(Com::Bool(excel.alerts)),
            },
            (Which::App, "ActiveWorkbook") => of(Which::InFront),
            (Which::InFront, "Activate") => Ok(Com::Empty),
            (Which::App, "Workbooks") => of(Which::Workbooks),
            (Which::Workbooks, "Open") => {
                assert_eq!((text(&call.args[0]), &call.args[2]), (excel.checkpoint.as_str(), &Com::Bool(true)), "read-only");
                of(Which::Book(1))
            }
            (Which::Book(_), "Application") => of(Which::App),
            (Which::Book(book), "Sheets" | "Worksheets") => of(Which::Sheets(*book)),
            (Which::Book(book), "Names") => of(Which::Names(*book)),
            (Which::Book(book), "ActiveSheet") => {
                let shown = excel.books[*book].sheets.iter().find(|sheet| sheet.visible == VISIBLE).expect("a visible sheet");
                of(Which::Sheet(shown.id))
            }
            (Which::Book(book), "FullName") => Ok(Com::from(if *book == 0 { BOOK } else { excel.checkpoint.as_str() })),
            (Which::Book(_), "Activate" | "Close" | "Saved") => Ok(Com::Empty),
            (Which::Book(0), "SaveCopyAs") => {
                mixdog_fsio::copy(&Unlaned, &excel.checkpoint, text(&call.args[0])).expect("a copy with the checkpoint's checks");
                Ok(Com::Empty)
            }
            (Which::Book(book), "LinkSources") => Ok(excel.links(*book)),
            (Which::Book(book), "ChangeLink") => excel.change_link(*book, text(&call.args[0]), text(&call.args[1])),
            (Which::Sheets(book), "Count") => Ok(Com::I4(i32::try_from(excel.books[*book].sheets.len()).expect("a count"))),
            (Which::Sheets(book), "Item") => {
                let sheets = &excel.books[*book].sheets;
                let found = match &call.args[0] {
                    Com::Array(names) => {
                        let id = |name: &Com| sheets.iter().find(|sheet| sheet.name == text(name)).map(|sheet| sheet.id);
                        return of(Which::Group(names.data().iter().map(|name| id(name).expect("a sheet of that name")).collect()));
                    }
                    Com::Str(name) => sheets.iter().find(|sheet| sheet.name == *name),
                    index => index.as_i64().and_then(|index| usize::try_from(index - 1).ok()).and_then(|index| sheets.get(index)),
                };
                found.map(|sheet| object(&self.excel, Which::Sheet(sheet.id))).ok_or_else(|| failure("Subscript out of range"))
            }
            (Which::Sheets(book), "Add") => of(Which::Sheet(excel.add_sheet(*book))),
            (Which::Group(ids), "Copy") => excel.copy_before(ids, sheet_id(&call.args[0])),
            (Which::Sheet(id), _) => self.sheet(excel, *id, call),
            (Which::Tables(id), "Count") => excel.find(*id).map(|(book, at)| Com::I4(i32::from(excel.books[book].sheets[at].table.is_some()))),
            (Which::Table(id), "Name") => match call.value {
                Some(name) => excel.name_table(*id, text(name)),
                None => excel.find(*id).map(|(book, at)| Com::from(excel.books[book].sheets[at].table.as_deref().expect("a table"))),
            },
            (Which::Names(book), "Add") => {
                let visible = call.args[2].as_bool().expect("a truth value");
                excel.add_name(*book, Name { name: text(&call.args[0]).to_owned(), visible, refers_to: text(&call.args[1]).to_owned() })
            }
            (Which::Name(book, name), member) => Self::defined_name(excel, *book, name, member),
            (which, member) => panic!("{which:?} has no {member}"),
        }
    }

    fn enum_open(&self) -> Result<Box<dyn ItemSource>, ComError> {
        let mut excel = self.excel.borrow_mut();
        excel.call()?;
        let items: Vec<Which> = match &self.which {
            Which::Sheets(book) => excel.books[*book].sheets.iter().map(|sheet| Which::Sheet(sheet.id)).collect(),
            Which::Names(book) => excel.books[*book].names.iter().map(|name| Which::Name(*book, name.name.clone())).collect(),
            Which::Tables(id) => {
                let (book, at) = excel.find(*id)?;
                excel.books[book].sheets[at].table.iter().map(|_| Which::Table(*id)).collect()
            }
            Which::Pivots => Vec::new(),
            other => panic!("{other:?} is no collection"),
        };
        Ok(Box::new(Items(items.into_iter().map(|which| object(&self.excel, which)).collect::<Vec<_>>().into_iter())))
    }

    fn same_object(&self, other: &dyn ComObject) -> bool {
        other.as_any().downcast_ref::<Node>().is_some_and(|node| node.which == self.which)
    }

    fn identity_key(&self) -> String {
        format!("{:?}", self.which)
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The restore.

fn sheet(id: u32, name: &str, content: &'static str, visible: i32, table: Option<&str>, reads: &str) -> Sheet {
    Sheet { id, name: name.to_owned(), content, visible, table: table.map(str::to_owned), reads: reads.to_owned(), chart: name == "Chart" }
}

fn name(name: &str, visible: bool, refers_to: &str) -> Name {
    Name { name: name.to_owned(), visible, refers_to: refers_to.to_owned() }
}

/// Workbooks as a failed batch left them, each with its checkpoint: every place of hidden and very hidden sheets, the last one too, with
/// all sheets still there and with one gone and one added.
fn workbooks() -> Vec<[Book; 2]> {
    let mut pairs = Vec::new();
    for [data, lists, chart] in
        [[VISIBLE; 3], [VISIBLE, VISIBLE, HIDDEN], [VISIBLE, HIDDEN, VERY_HIDDEN], [HIDDEN, VISIBLE, VERY_HIDDEN], [VERY_HIDDEN, HIDDEN, VISIBLE]]
    {
        let checkpoint = Book {
            sheets: vec![
                sheet(1, "Data", "figures", data, Some("Sales"), "=Lists!A1"),
                sheet(2, "Lists", "choices", lists, None, "=[other.xlsx]S!A1"),
                sheet(3, "Chart", "bars", chart, None, "=Data!A1"),
            ],
            names: vec![name("Total", true, "=Data!R1C1"), name("Choice", false, "=Lists!R2C1")],
        };
        let edited = Book {
            sheets: vec![
                sheet(11, "Data", "edited figures", data, Some("Sales"), "=Lists!A1"),
                sheet(12, "Lists", "edited choices", lists, None, "=[other.xlsx]S!A1"),
                sheet(13, "Chart", "edited bars", chart, None, "=Data!A1"),
            ],
            names: vec![name("Choice", false, "=Lists!R9C1"), name("Extra", true, "=Data!R5C5")],
        };
        let mut other = edited.clone();
        other.sheets.remove(1);
        other.sheets[0].reads = "=#REF!A1".to_owned();
        other.names[0].refers_to = "=#REF!R9C1".to_owned();
        other.sheets.push(sheet(14, "Added", "added", VISIBLE, Some("New"), "=Data!A1"));
        pairs.extend([[edited, checkpoint.clone()], [other, checkpoint]]);
    }
    pairs
}

struct Outcome {
    told: Option<String>,
    book: Book,
    calls: usize,
}

/// The checkpoint's file, whose sheets have no checks to compare, in a folder of its own.
struct Checkpoint(String);

impl Checkpoint {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("mixdog-office-restore-{}-{name}", std::process::id()));
        mixdog_fsio::create_dir_all(&Unlaned, &dir).expect("a folder");
        let mut package = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (part, content) in [("xl/workbook.xml", "<workbook><sheets/></workbook>"), ("xl/_rels/workbook.xml.rels", "<Relationships/>")] {
            package.start_file(part, zip::write::SimpleFileOptions::default()).expect("a part");
            package.write_all(content.as_bytes()).expect("its content");
        }
        let file = dir.join("cp.xlsx");
        mixdog_fsio::write(&Unlaned, &file, package.finish().expect("a package").into_inner()).expect("the checkpoint");
        Self(file.to_string_lossy().into_owned())
    }

    fn restore(&self, books: &[Book; 2], fault: Fault) -> Outcome {
        let excel = Excel::new(books.clone(), &self.0, fault);
        let book = object(&excel, Which::Book(0)).into_obj().expect("an object");
        let told = restore_excel_checkpoint(&book, &self.0).err().map(|error| error.message().to_owned());
        let excel = excel.borrow();
        assert!(excel.alerts, "Excel asks again");
        Outcome { told, book: excel.books[0].clone(), calls: excel.calls }
    }
}

impl Drop for Checkpoint {
    fn drop(&mut self) {
        let _ = mixdog_fsio::remove_dir_all(&Unlaned, Path::new(&self.0).parent().expect("its folder"));
    }
}

/// The sheets without what tells one object from another.
fn plain(sheets: impl IntoIterator<Item = Sheet>) -> Vec<Sheet> {
    sheets.into_iter().map(|sheet| Sheet { id: 0, ..sheet }).collect()
}

#[test]
fn a_workbook_goes_back_to_its_checkpoint_whatever_sheets_are_hidden() {
    let checkpoint = Checkpoint::new("whole");
    for books in workbooks() {
        let outcome = checkpoint.restore(&books, Fault::None);
        assert_eq!(outcome.told, None, "{books:?}");
        assert_eq!(plain(outcome.book.sheets.clone()), plain(books[1].sheets.clone()), "the sheets, their order, their tables and their links");
        assert_eq!(outcome.book.sorted_names(), books[1].sorted_names());
    }
}

#[test]
fn a_defined_name_written_in_other_letters_gives_way_to_the_checkpoints() {
    let [mut book, before] = workbooks().remove(0);
    book.names.push(name("TOTAL", true, "=Data!R7C7"));
    let expected = before.sorted_names();
    let outcome = Checkpoint::new("letters").restore(&[book, before], Fault::None);
    assert_eq!(outcome.told, None);
    assert_eq!(outcome.book.sorted_names(), expected);
}

#[test]
fn whichever_call_excel_refuses_is_told_and_no_sheet_of_the_user_goes_before_the_checkpoints_are_in() {
    let checkpoint = Checkpoint::new("refused");
    let hidden_or_not = |sheet: Sheet| Sheet { id: 0, visible: VISIBLE, ..sheet };
    for books in workbooks() {
        let [before, saved] = &books;
        let calls = checkpoint.restore(&books, Fault::None).calls;
        for call in 1..=calls {
            for fault in [Fault::At(call), Fault::From(call)] {
                let Outcome { told, book, .. } = checkpoint.restore(&books, fault);
                let told = told.unwrap_or_else(|| panic!("{fault:?} went unsaid: {book:?}"));
                if told.contains("has every sheet") || told.contains("was put back, but") {
                    let held: Vec<Sheet> = book.sheets.iter().cloned().map(hidden_or_not).collect();
                    assert!(saved.sheets.iter().cloned().map(hidden_or_not).all(|sheet| held.contains(&sheet)), "{fault:?}: {told}\n{book:?}");
                } else if matches!(fault, Fault::At(_)) {
                    assert_eq!((&book.sheets, book.sorted_names()), (&before.sheets, before.sorted_names()), "{fault:?}: {told}");
                } else {
                    let left = before.sheets.iter().filter(|own| book.sheets.iter().any(|sheet| sheet.id == own.id && sheet.content == own.content));
                    assert_eq!(left.count(), before.sheets.len(), "{fault:?}: a sheet is lost: {told}\n{book:?}");
                }
            }
        }
    }
}

/// Excel that does not take its alerts back is told where nothing else went wrong, and never instead of what did.
#[test]
fn alerts_that_stay_off_do_not_hide_why_a_workbook_was_not_put_back() {
    let checkpoint = Checkpoint::new("silenced");
    // The second call reads the checkpoint's sheets.
    for (fault, said, unsaid) in [(Fault::None, SILENCED, "was not put back"), (Fault::At(2), "was not put back", SILENCED)] {
        let excel = Excel::new(workbooks().remove(0), &checkpoint.0, fault);
        excel.borrow_mut().silenced = true;
        let book = object(&excel, Which::Book(0)).into_obj().expect("an object");
        let error = restore_excel_checkpoint(&book, &checkpoint.0).expect_err("a refusal");
        assert!(error.message().contains(said) && !error.message().contains(unsaid), "{}", error.message());
    }
}

#[test]
fn a_copied_sheet_is_named_and_not_the_hidden_one_at_the_end() {
    let [mut book, checkpoint] = workbooks().remove(4);
    book.sheets.pop();
    let excel = Excel::new([book, checkpoint], "", Fault::None);
    let object = object(&excel, Which::Book(0)).into_obj().expect("an object");
    let (platform, applications, mut chart_excel) = (FakePlatform::new(), ScriptedApplications::new(), ChartExcel::default());
    let mut context = EditContext { env: Env { platform: &platform, applications: &applications }, chart_excel: &mut chart_excel };
    let op = payload::parse_payload(r#"{"op":"copy_sheet","sheet":"Data","name":"Draft"}"#).expect("an operation");
    let record = Editor.apply_operation(&mut context, &object, &op, false, false).expect("copied").expect("a record");
    assert_eq!(payload::property(&record, "sheet"), mixdog_office_com::ps::Value::string("Draft"));
    let sheets: Vec<(String, &str, i32)> = excel.borrow().books[0].sheets.iter().map(|sheet| (sheet.name.clone(), sheet.content, sheet.visible)).collect();
    let expected = [("Data", "edited figures", VISIBLE), ("Draft", "edited figures", VISIBLE), ("Lists", "edited choices", HIDDEN)];
    assert_eq!(sheets, expected.map(|(name, content, visible)| (name.to_owned(), content, visible)));
}
