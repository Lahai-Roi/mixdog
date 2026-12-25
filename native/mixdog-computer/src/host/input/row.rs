//! Whether a ref's control turned up in another item's row. Every row of a list has the same buttons under the same names, and a list
//! may show its next items through the elements of the last ones, so neither the control's label nor its identity tells. A row's text
//! changes while its item stays, too (a download's percentage), so that a change alone proves nothing: what proves another item is a
//! thing of one row that now stands in another.

use crate::a11y::near;
use std::collections::HashMap;

/// The roles whose elements repeat along a list, a tree, a grid or a tab strip.
const ROWS: [&str; 4] = ["ListItem", "TreeItem", "DataItem", "TabItem"];

/// The roles of a title in a row, and those of what only says how its item fares: a control's label says what it does.
const TITLES: [&str; 3] = ["Text", "Hyperlink", "DataItem"];
const STATES: [&str; 3] = ["Button", "Image", "ProgressBar"];

/// One element as a read of its window showed it.
#[derive(Clone, Copy)]
pub(super) struct Seen<'a> {
    pub role: &'a str,
    pub name: &'a str,
    pub automation_id: &'a str,
    pub bounds: (f64, f64, f64, f64),
}

/// The role, name and automation id of an element.
type Label<'a> = (&'a str, &'a str, &'a str);

impl<'a> Seen<'a> {
    fn label(&self) -> Label<'a> {
        (self.role, self.name, self.automation_id)
    }

    /// Whether `other` is this element, read again.
    pub(super) fn is(&self, other: &Seen) -> bool {
        self.label() == other.label() && near(self.bounds, other.bounds)
    }

    fn left(&self) -> f64 {
        self.bounds.0
    }

    fn middle(&self) -> (f64, f64) {
        let (x, y, width, height) = self.bounds;
        (x + width / 2.0, y + height / 2.0)
    }

    /// Whether the middle of `other` is within this element.
    pub(super) fn holds(&self, other: &Seen) -> bool {
        let ((x, y, width, height), (across, down)) = (self.bounds, other.middle());
        x <= across && across <= x + width && y <= down && down <= y + height
    }

    /// Whether the middle of `other` is on this element's height.
    fn beside(&self, other: &Seen) -> bool {
        let ((_, y, _, height), (_, down)) = (self.bounds, other.middle());
        y <= down && down <= y + height
    }

    pub(super) fn moved(&self, (across, down): (f64, f64)) -> Seen<'a> {
        let (x, y, width, height) = self.bounds;
        Seen { bounds: (x + across, y + down, width, height), ..*self }
    }
}

/// The row a control is in, as places in what was read.
struct Row {
    /// The row elements around the control, none where the tree names no row.
    rows: Vec<usize>,
    /// The one of them that is the whole row.
    widest: Option<usize>,
    /// What is in the row, the control and the row elements among it, in ascending order.
    members: Vec<usize>,
}

/// The controls with `target`'s label that stand elsewhere: the ones of the other rows.
fn twins<'a>(target: &Seen, seen: &[Seen<'a>]) -> Vec<Seen<'a>> {
    seen.iter().filter(|other| other.label() == target.label() && !near(other.bounds, target.bounds)).copied().collect()
}

/// The row of `target`: what the widest row element around it holds that holds none of `others`, the same control of the other rows (a
/// branch or a list does). Rows the tree does not name are lines: what stands beside the control and beside none of `others`.
fn row_of(target: &Seen, seen: &[Seen], others: &[Seen]) -> Row {
    let own = |row: &Seen| ROWS.contains(&row.role) && !row.is(target) && row.holds(target) && !others.iter().any(|other| row.holds(other));
    let rows: Vec<usize> = (0..seen.len()).filter(|&at| own(&seen[at])).collect();
    let area = |at: usize| seen[at].bounds.2 * seen[at].bounds.3;
    let widest = rows.iter().copied().max_by(|&a, &b| area(a).total_cmp(&area(b)));
    let within = |one: &Seen| match widest {
        Some(row) => seen[row].holds(one),
        None => !others.is_empty() && one.beside(target) && !others.iter().any(|other| one.beside(other)),
    };
    Row { members: (0..seen.len()).filter(|&at| within(&seen[at])).collect(), rows, widest }
}

/// The labels a single element of `seen` has, each with its place: only those can tell one row from the others.
fn telling<'a>(seen: &[Seen<'a>]) -> HashMap<Label<'a>, usize> {
    let mut places: HashMap<Label, Option<usize>> = HashMap::new();
    for (at, one) in seen.iter().enumerate().filter(|(_, one)| !one.name.trim().is_empty()) {
        places.entry(one.label()).and_modify(|place| *place = None).or_insert(Some(at));
    }
    places.into_iter().filter_map(|(label, at)| Some((label, at?))).collect()
}

/// The places of the row elements `target` was seen in, and of all else in its row. Of the only control of its label, where the tree
/// names no row, that is what stood beside it.
pub(super) fn seen_in(target: &Seen, seen: &[Seen]) -> (Vec<usize>, Vec<usize>) {
    let others = twins(target, seen);
    let Row { rows, mut members, .. } = row_of(target, seen, &others);
    if rows.is_empty() && others.is_empty() {
        members = (0..seen.len()).filter(|&at| seen[at].beside(target)).collect();
    }
    members.retain(|&at| seen[at].label() != target.label());
    (rows, members)
}

/// Whether the number in `word` belongs to the name of a file ("file1.zip"), which has its extension behind it, and is no place's
/// ("1.", "#1", "No.1").
fn of_file(word: &str) -> bool {
    let behind = word.trim_start_matches(|sign: char| !sign.is_numeric());
    let mut signs = behind.chars().skip_while(|sign| *sign != '.').skip(1);
    signs.next().is_some_and(char::is_alphanumeric) && behind.chars().any(char::is_alphabetic)
}

/// Whether `one` may be called after its place ("3", "Row 2"): it has no letters, or another element of its role is called so but for
/// the number. Files are not, however alike their names.
fn numbered(one: &Seen, seen: &[Seen]) -> bool {
    let words = |name: &str| name.chars().filter(|sign| !sign.is_numeric()).collect::<String>();
    let own = words(one.name);
    if !own.chars().any(char::is_alphabetic) {
        return true;
    }
    let mut numbers = one.name.split_whitespace().filter(|word| word.contains(char::is_numeric));
    let file = numbers.next().is_some_and(of_file) && numbers.all(of_file);
    !file && seen.iter().any(|other| other.role == one.role && other.name != one.name && words(other.name) == own)
}

/// The place of the first text of `row` from the left, if that is the item's title: every row has such a text there, each another one.
/// A mark that several rows share, or that is one of a few states, does not name an item.
fn title(row: &Row, target: &Seen, seen: &[Seen]) -> Option<usize> {
    let lettered = |at: &usize| seen[*at].name.chars().any(char::is_alphabetic);
    let texts = row.members.iter().copied().filter(lettered).filter(|at| !row.rows.contains(at) && seen[*at].label() != target.label());
    let first = texts.min_by(|&a, &b| seen[a].left().total_cmp(&seen[b].left()).then(seen[a].bounds.1.total_cmp(&seen[b].bounds.1)))?;
    let one = &seen[first];
    let in_column = |other: &&Seen| other.role == one.role && near((one.left(), 0.0, 0.0, 0.0), (other.left(), 0.0, 0.0, 0.0));
    let column: Vec<&str> = seen.iter().filter(in_column).map(|other| other.name).collect();
    let alone = column.iter().all(|name| column.iter().filter(|other| *other == name).count() == 1);
    (TITLES.contains(&one.role) && column.len() > 1 && alone && !numbered(one, seen)).then_some(first)
}

/// A row in one read: the places of its members, and what was read.
type Read<'a, 'b> = (&'a [usize], &'a [Seen<'b>]);

/// Whether `row` has something of `role` by a label that the row of the other read does not have.
fn has_new(role: &str, row: Read, other: Read) -> bool {
    let in_other = |one: &Seen| other.0.iter().any(|&at| other.1[at].label() == one.label());
    row.0.iter().map(|&at| &row.1[at]).any(|one| one.role == role && !one.name.trim().is_empty() && !in_other(one))
}

/// Whether the control seen as `target` in `before`, which stands at `stands` in `now`, is in another item's row by now: something only
/// one element was called and only one is called now went from its row to another, or came from another. Where the tree names the rows
/// and one such thing stayed, that is not enough: a "now playing" goes from item to item, and a number stays while the items pass it.
/// Then it takes both, one that went and one that came, or one of them in exchange for a thing of its role, as a title takes the place
/// of a title that is gone. What stands beside the control where the tree names no row may be no part of its row, and tells nothing by
/// staying. Where the row's own name stayed, whatever else went or came is its item's state ("Running", "Pause"), and so it is where
/// its `title` stayed and what went or came can be no title. Rows nothing tells, and rows whose every text is new, are not told from
/// the same item with other words: not another's.
pub(super) fn another(target: &Seen, stands: &Seen, before: &[Seen], now: &[Seen]) -> bool {
    let by = (stands.bounds.0 - target.bounds.0, stands.bounds.1 - target.bounds.1);
    // A read that shows only one of the control is judged by the rows of the other read.
    let mut others = twins(target, before);
    others.extend(twins(stands, now).iter().map(|twin| twin.moved((-by.0, -by.1))));
    let was = row_of(target, before, &others);
    let is = row_of(stands, now, &others.iter().map(|other| other.moved(by)).collect::<Vec<_>>());
    let (told, tells) = (telling(before), telling(now));
    let (row_before, row_now): (Read, Read) = ((&was.members, before), (&is.members, now));
    let (mut stayed, mut exchanged) = (false, false);
    let (mut went, mut came) = (Vec::new(), Vec::new());
    for (&label, at) in &told {
        let Some(to) = tells.get(&label).filter(|_| label != target.label()) else { continue };
        match (was.members.binary_search(at).is_ok(), is.members.binary_search(to).is_ok()) {
            (true, true) => stayed = true,
            (true, false) => {
                went.push(&before[*at]);
                exchanged |= has_new(label.0, row_now, row_before);
            }
            (false, true) => {
                came.push(&now[*to]);
                exchanged |= has_new(label.0, row_before, row_now);
            }
            (false, false) => {}
        }
    }
    if went.is_empty() && came.is_empty() {
        return false;
    }
    if was.rows.is_empty() || is.rows.is_empty() || !stayed {
        return true;
    }
    if !exchanged && (went.is_empty() || came.is_empty()) {
        return false;
    }
    let same = |first: Option<usize>, then: Option<usize>| {
        let label = before[first?].label();
        (label == now[then?].label() && told.get(&label) == first.as_ref() && tells.get(&label) == then.as_ref()).then_some((first?, then?))
    };
    if same(was.widest, is.widest).is_some_and(|(row, _)| !numbered(&before[row], before)) {
        return false;
    }
    // A text that stayed before one that went is a title before a state, or a state before a title: a link alone tells which.
    let state = |one: &Seen, title: &Seen| one.left() >= title.left() && (STATES.contains(&one.role) || (one.role == "Text" && title.role == "Hyperlink"));
    let title = same(title(&was, target, before), title(&is, stands, now));
    !title.is_some_and(|(first, then)| went.iter().all(|one| state(one, &before[first])) && came.iter().all(|one| state(one, &now[then])))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen<'a>(role: &'a str, name: &'a str, x: f64, y: f64, width: f64) -> Seen<'a> {
        Seen { role, name, automation_id: "", bounds: (x, y, width, 20.0) }
    }

    /// A list of messages, each a row of `role` with a title and a Delete button, beside a sidebar.
    fn inbox<'a>(row: Option<&'a str>, titles: &[&'a str]) -> Vec<Seen<'a>> {
        let mut all = vec![seen("Hyperlink", "Sent", 0.0, 0.0, 80.0), seen("Hyperlink", "Inbox", 0.0, 400.0, 80.0)];
        for (at, title) in titles.iter().enumerate() {
            let y = 40.0 * at as f64;
            all.extend(row.map(|role| seen(role, "", 100.0, y, 500.0)));
            all.push(seen("Hyperlink", title, 110.0, y, 200.0));
            all.push(seen("Button", "Delete", 500.0, y, 60.0));
        }
        all
    }

    fn delete_at<'a>(at: usize) -> Seen<'a> {
        seen("Button", "Delete", 500.0, 40.0 * at as f64, 60.0)
    }

    /// Whether the Delete button of row `at` is another row's once `before` became `now` around it.
    fn taken(at: usize, before: &[Seen], now: &[Seen]) -> bool {
        another(&delete_at(at), &delete_at(at), before, now)
    }

    /// The first message went, one came in, or the only one was followed by another: the button in the same place is another row's.
    #[test]
    fn a_button_that_took_the_place_of_another_rows_is_not_the_same() {
        for row in [Some("ListItem"), Some("TabItem"), None] {
            let before = inbox(row, &["one", "two", "three"]);
            for now in [["two", "three"].as_slice(), &["zero", "one", "two"], &["two"], &["two", "one", "three"]] {
                assert!(taken(0, &before, &inbox(row, now)), "{row:?} {now:?}");
            }
            assert!(taken(0, &inbox(row, &["one"]), &inbox(row, &["zero", "one"])), "{row:?}: one came in above the only one");
        }
    }

    /// The tree was built again with the same rows, or a row further down changed.
    #[test]
    fn a_redraw_that_leaves_the_row_as_it_was_keeps_its_button() {
        for row in [Some("ListItem"), Some("DataItem"), None] {
            let before = inbox(row, &["one", "two", "three"]);
            for now in [["one", "two", "three"].as_slice(), &["one", "two"], &["one", "two", "four", "five"]] {
                assert!(!taken(1, &before, &inbox(row, now)), "{row:?} {now:?}");
            }
        }
    }

    /// The rows of a numbered list keep their numbers while the items pass them: sorted anew, the first one gone, one come in above,
    /// titles there are two of, and titles of two kinds. A row that keeps its item keeps its button.
    #[test]
    fn a_button_beside_a_number_that_stayed_is_refused_once_another_item_is_there() {
        let list = |titles: &[(&'static str, &'static str)]| {
            let mut all = inbox(Some("ListItem"), &vec![""; titles.len()]);
            for (at, (number, &(role, title))) in ["1", "2", "3"].into_iter().zip(titles).enumerate() {
                all.extend([seen("Text", number, 105.0, 40.0 * at as f64, 5.0), seen(role, title, 120.0, 40.0 * at as f64, 200.0)]);
            }
            all
        };
        let links = |titles: &[&'static str]| list(&titles.iter().map(|&title| ("Hyperlink", title)).collect::<Vec<_>>());
        let before = links(&["one", "two", "three"]);
        let cases: [(&[&str], [bool; 3]); 6] = [
            (&["two", "one", "three"], [true, true, false]),
            (&["three", "two", "one"], [true, false, true]),
            (&["two", "three"], [true, true, false]),
            (&["zero", "one", "two"], [true, true, true]),
            (&["one", "two", "three"], [false; 3]),
            (&["one", "two (read)", "three"], [false; 3]),
        ];
        for (now, others) in cases {
            let taken: Vec<bool> = (0..now.len()).map(|at| taken(at, &before, &links(now))).collect();
            assert_eq!(taken, others[..now.len()], "{now:?}");
        }
        assert!(taken(0, &links(&["draft", "report", "draft"]), &links(&["report", "draft"])));
        let (link, text) = (("Hyperlink", "one"), ("Text", "two"));
        assert!(taken(0, &list(&[link, text]), &list(&[text, link])));
    }

    /// The row's own text changed and its item did not: a percentage in the row's name, a mark that went, and a "Pause" that one item
    /// alone has, which came from another one or went to it, while the title stays.
    #[test]
    fn a_row_whose_own_text_changed_keeps_its_button() {
        for row in [Some("ListItem"), None] {
            assert!(!taken(0, &inbox(row, &["setup.exe, 34%", "b.zip, 1%"]), &inbox(row, &["setup.exe, 35%", "b.zip, 2%"])), "{row:?}");
        }
        let with = |playing: usize, unread: Option<usize>| {
            let mut all = inbox(Some("ListItem"), &["one", "two"]);
            all.push(seen("Button", "Pause", 400.0, 40.0 * playing as f64, 40.0));
            all.extend(unread.map(|at| seen("Image", "Unread", 350.0, 40.0 * at as f64, 40.0)));
            all
        };
        assert!(!taken(0, &with(1, Some(0)), &with(0, None)));
        assert!(!taken(1, &with(1, Some(0)), &with(0, None)));
        assert!(!taken(1, &with(0, Some(0)), &with(0, Some(1))));
    }

    /// Two items that keep their titles trade their states, or the "Pause" and "Play" of the one that runs: each keeps its button,
    /// whether the row or a text in it has the title, in a numbered list as well.
    #[test]
    fn a_row_that_keeps_its_title_keeps_its_button_whatever_its_state() {
        let list = |role: &'static str, states: &[&'static str], named: bool, number: bool| {
            let mut all = inbox((!named).then_some("ListItem"), &vec![""; states.len()]);
            for (at, (state, title)) in states.iter().copied().zip(["a.zip", "b.zip", "c.zip"]).enumerate() {
                let y = 40.0 * at as f64;
                if named {
                    all.push(seen("ListItem", title, 100.0, y, 500.0));
                } else {
                    all.push(seen(if role == "Text" { "Hyperlink" } else { "Text" }, title, 120.0, y, 100.0));
                }
                all.extend(number.then(|| seen("Text", ["1", "2", "3"][at], 105.0, y, 5.0)));
                all.push(seen(role, state, 300.0, y, 60.0));
            }
            all
        };
        let cases: [(&'static str, &[&'static str], &[&'static str]); 4] = [
            ("Text", &["Running", "Queued"], &["Queued", "Running"]),
            ("Text", &["Running", "Queued", "Waiting"], &["Done", "Running", "Queued"]),
            ("Button", &["Pause", "Play"], &["Play", "Pause"]),
            ("Button", &["Pause", "Play", "Play"], &["Play", "Pause", "Play"]),
        ];
        for (role, before, now) in cases {
            for (named, number) in [(false, false), (false, true), (true, false)] {
                let (before, now) = (list(role, before, named, number), list(role, now, named, number));
                for at in 0..2 {
                    assert!(!taken(at, &before, &now), "{role} {at} {named} {number}");
                }
            }
        }
    }

    /// Files whose names differ by a number alone are told apart by it, as links or as the names of their rows. A name that numbers the
    /// rows tells no item.
    #[test]
    fn files_with_numbers_in_their_names_are_titles_and_numbered_places_are_not() {
        let list = |row: bool, items: [(&'static str, &'static str); 2]| {
            let mut all = inbox((!row).then_some("ListItem"), &["", ""]);
            for (at, (title, state)) in items.into_iter().enumerate() {
                let y = 40.0 * at as f64;
                all.push(if row { seen("ListItem", title, 100.0, y, 500.0) } else { seen("Hyperlink", title, 120.0, y, 100.0) });
                all.push(seen("Text", state, 300.0, y, 60.0));
            }
            all
        };
        for row in [false, true] {
            for (one, two) in [("file1.zip", "file2.zip"), ("clip 01.mp4", "clip 02.mp4"), ("IMG_001.jpg", "IMG_002.jpg")] {
                let (before, now) = ([(one, "Running"), (two, "Queued")], [(one, "Queued"), (two, "Running")]);
                for at in 0..2 {
                    assert!(!taken(at, &list(row, before), &list(row, now)), "{one} {at} {row}");
                }
            }
        }
        for (one, two) in [("Row 1", "Row 2"), ("No.1", "No.2"), ("1\u{bc88}", "2\u{bc88}"), ("\u{c81c}1\u{d589}", "\u{c81c}2\u{d589}"), ("#1", "#2")] {
            let (before, now) = ([(one, "a.zip"), (two, "b.zip")], [(one, "b.zip"), (two, "a.zip")]);
            assert!(taken(0, &list(true, before), &list(true, now)), "{one}");
        }
    }

    /// The first place of a queue stays "Running" while the items pass it: its state is no title, behind the title or before it.
    #[test]
    fn a_state_that_stayed_does_not_keep_the_button_of_another_item() {
        let queue = |items: &[(&'static str, &'static str)], state_first: bool, title: &'static str| {
            let mut all = inbox(Some("ListItem"), &vec![""; items.len()]);
            for (at, &(state, name)) in items.iter().enumerate() {
                let (left, right) = if state_first { (120.0, 300.0) } else { (300.0, 120.0) };
                all.extend([seen("Text", state, left, 40.0 * at as f64, 60.0), seen(title, name, right, 40.0 * at as f64, 60.0)]);
            }
            all
        };
        let (a, b) = ("a.zip", "b.zip");
        for role in ["Text", "Hyperlink"] {
            for state_first in [false, true] {
                let of = |items: &[(&'static str, &'static str)]| queue(items, state_first, role);
                assert!(taken(0, &of(&[("Running", a), ("Queued", b), ("Queued", "c.zip")]), &of(&[("Running", b), ("Queued", "c.zip")])));
                assert!(taken(0, &of(&[("Running", a), ("Queued", b)]), &of(&[("Running", b)])), "{role} {state_first}");
                assert!(taken(0, &of(&[("Running", a), ("Queued", b)]), &of(&[("Running", b), ("Queued", a)])), "{role} {state_first}");
            }
        }
        assert!(taken(0, &queue(&[("Slot 1", a), ("Slot 2", b)], true, "Text"), &queue(&[("Slot 1", b), ("Slot 2", a)], true, "Text")));
    }

    /// A control that moved with its row, as a scroll moves it, is looked for where it stands.
    #[test]
    fn a_control_that_scrolled_with_its_row_is_judged_where_it_stands() {
        let before = inbox(Some("ListItem"), &["one", "two", "three"]);
        let up: Vec<Seen> = before.iter().map(|one| one.moved((0.0, -40.0))).collect();
        assert!(!another(&delete_at(1), &delete_at(0), &before, &up));
        assert!(another(&delete_at(1), &delete_at(1), &before, &up), "the button that stayed in place while the items went up under it");
    }

    /// A control of its own label needs nothing beside it: a dialog's button, and a link of a navigation list.
    #[test]
    fn a_control_of_its_own_label_is_the_same_whatever_changed_around_it() {
        let save = seen("Button", "Save", 500.0, 80.0, 60.0);
        let text = |name| seen("Edit", name, 100.0, 80.0, 60.0);
        assert!(!another(&save, &save, &[save, text("a")], &[save, text("b")]));
        let link = |name, at: f64| [seen("ListItem", "", 0.0, 40.0 * at, 80.0), seen("Hyperlink", name, 0.0, 40.0 * at, 80.0)];
        let nav = |last| [link("Home", 0.0), link("Settings", 1.0), link(last, 2.0)].concat();
        let settings = seen("Hyperlink", "Settings", 0.0, 40.0, 80.0);
        assert!(!another(&settings, &settings, &nav("Help"), &nav("About")));
    }

    /// Rows that look alike in all that was read, and rows whose every text is new, prove nothing: the button is used as it is.
    #[test]
    fn rows_that_nothing_tells_apart_do_not_refuse_their_buttons() {
        let alike = inbox(Some("ListItem"), &["draft", "draft"]);
        assert!(!taken(0, &alike, &alike));
        assert!(!taken(0, &[delete_at(0), delete_at(1)], &inbox(Some("ListItem"), &["one", "two"])));
        assert!(!taken(0, &inbox(Some("ListItem"), &["one", "two"]), &inbox(Some("ListItem"), &["eleven", "twelve"])));
    }

    /// A named row speaks for itself, a cell called like its button does not, and a branch that holds both rows is neither's.
    #[test]
    fn the_row_is_the_widest_one_that_holds_no_other_rows_button() {
        let seen = |name, at: f64| {
            [
                Seen { bounds: (100.0, 40.0 * at, 500.0, 40.0), ..seen("TreeItem", name, 0.0, 0.0, 0.0) },
                seen("DataItem", "Delete", 490.0, 40.0 * at, 80.0),
                seen("Button", "Delete", 500.0, 40.0 * at, 60.0),
            ]
        };
        let branch = Seen { role: "TreeItem", name: "Mail", automation_id: "", bounds: (90.0, 0.0, 600.0, 400.0) };
        let tree = |rows: &[&'static str]| -> Vec<Seen<'static>> {
            let rows = rows.iter().enumerate().flat_map(|(at, &name)| seen(name, at as f64));
            [branch].into_iter().chain(rows).collect()
        };
        let both = tree(&["one", "two"]);
        let (rows, told) = seen_in(&delete_at(1), &both);
        assert_eq!(told.iter().map(|&at| both[at].name).collect::<Vec<_>>(), ["two", "Delete"]);
        assert_eq!(rows.iter().map(|&at| both[at].name).collect::<Vec<_>>(), ["two", "Delete"]);
        assert!(taken(0, &tree(&["one"]), &tree(&["zero", "one"])));
    }
}
