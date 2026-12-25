//! The working copy of a document: how its name is told. And how a finished file takes a name: built beside it, then moved to a name
//! nothing has, or over a file the caller said may go, which is kept until the call has succeeded.
//!
//! An edit lands in `<name>.mixdog-edit.<ext>` beside the document, a later one in `<name>.mixdog-edit-2.<ext>` and so on. The
//! copy belongs to the user once it exists: only the session that made it writes to it.

use std::cell::RefCell;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use mixdog_fsio::{File, ReadProof, WriteProof};

use crate::values::sha256;

/// What the name of a working copy carries before its extension; the later copies of a document add `-2`, `-3`, ….
pub const WORKING_COPY_MARK: &str = ".mixdog-edit";

/// The document's own name in `stem`, the name of a working copy without its extension; `None` when it is not one's.
pub fn working_copy_stem(stem: &str) -> Option<&str> {
    let named = match stem.rsplit_once('-') {
        Some((named, number)) if !number.is_empty() && number.bytes().all(|digit| digit.is_ascii_digit()) => named,
        _ => stem,
    };
    let at = named.len().checked_sub(WORKING_COPY_MARK.len())?;
    let marked = named.is_char_boundary(at) && named[at..].eq_ignore_ascii_case(WORKING_COPY_MARK);
    marked.then(|| &named[..at])
}

/// Whether `path` is named as a working copy is.
pub fn is_working_copy(path: &Path) -> bool {
    path.file_stem().is_some_and(|stem| working_copy_stem(&stem.to_string_lossy()).is_some())
}

/// What tells whether a file is still the one that was written: `None` when it cannot be read.
pub fn fingerprint<P: ReadProof>(proof: &P, path: &Path) -> Option<String> {
    mixdog_fsio::read(proof, path).ok().map(sha256)
}

/// A name of its own beside `path`, with the extension of `path`: Office adds the one it misses.
fn beside(path: &Path, mark: &str) -> PathBuf {
    let token = uuid::Uuid::new_v4().simple().to_string();
    let mut name = path.file_stem().unwrap_or_default().to_owned();
    name.push(format!("{mark}{}", &token[..16]));
    if let Some(extension) = path.extension() {
        name.push(".");
        name.push(extension);
    }
    path.with_file_name(name)
}

/// The name a file that is to be `path` is built under.
pub fn build_name(path: &Path) -> PathBuf {
    beside(path, ".mixdog-tmp-")
}

/// An error when `path` holds another file than the one of the [`fingerprint`] `expected`: somebody saved it since. The renames below ask
/// this right before every attempt, for a program that keeps one waiting may be saving.
fn unchanged<P: ReadProof>(proof: &P, path: &Path, expected: &str) -> io::Result<()> {
    match mixdog_fsio::read(proof, path) {
        Ok(now) if sha256(&now) == expected => Ok(()),
        Ok(_) => {
            let told = format!("{} was saved by another program meanwhile, so it stays as it is", path.display());
            Err(io::Error::new(ErrorKind::AlreadyExists, told))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// Moves the file `built` to `path`, a name nothing on disk has. The name is claimed by creating the file: of two programs that want
/// it one gets it, the other [`ErrorKind::AlreadyExists`].
pub fn move_to_new<P: WriteProof>(proof: &P, built: &Path, path: &Path) -> io::Result<()> {
    drop(File::create_new(proof, path)?);
    let claimed = sha256(b"");
    let moved = mixdog_statefile::rename_with_retry_if(proof, built, path, || unchanged(proof, path, &claimed));
    if moved.is_err() && mixdog_fsio::metadata(proof, path).is_ok_and(|claimed| claimed.len() == 0) {
        let _ = mixdog_fsio::remove_file(proof, path);
    }
    moved
}

/// Moves the file `built` over the one at `path`, or through the link there, while that still is the one of the [`fingerprint`]
/// `expected`. One somebody saved since stays: [`ErrorKind::AlreadyExists`]. When none is there any more, `path` is a new name.
pub fn move_over<P: WriteProof>(proof: &P, built: &Path, path: &Path, expected: &str) -> io::Result<()> {
    if !mixdog_fsio::exists(proof, path)? {
        return move_to_new(proof, built, path);
    }
    if !mixdog_fsio::is_symlink(proof, path) {
        return mixdog_statefile::rename_with_retry_if(proof, built, path, || unchanged(proof, path, expected));
    }
    replace(proof, path, &mixdog_fsio::read(proof, built)?, Some(expected))?;
    let _ = mixdog_fsio::remove_file(proof, built);
    Ok(())
}

/// Puts `kept`, the file as it was before a call, back at `path`. Only what that call itself wrote goes: `written` is the
/// [`fingerprint`] of it, `None` when nothing tells that it wrote, and a file somebody saved since stays. Answers whether something was
/// put back; on an error, which is a sentence for the answer of the call, `kept` stays too.
pub fn put_back<P: WriteProof>(proof: &P, kept: &Path, path: &Path, written: Option<&str>) -> Result<bool, String> {
    let failed = |error: io::Error| {
        format!("{} could not be put back ({error}): it may hold a part of this call, and {} holds it as it was before.", path.display(), kept.display())
    };
    let before = sha256(mixdog_fsio::read(proof, kept).map_err(failed)?);
    let now = match mixdog_fsio::read(proof, path) {
        Ok(now) => sha256(now),
        Err(error) if error.kind() == ErrorKind::NotFound => String::new(),
        Err(error) => return Err(failed(error)),
    };
    if now == before {
        let _ = mixdog_fsio::remove_file(proof, kept);
        return Ok(false);
    }
    if !now.is_empty() && written != Some(now.as_str()) {
        let whose =
            if written.is_some() { "saved meanwhile by another program" } else { "changed meanwhile, by another program or by this call before it broke off" };
        return Err(format!("{} was {whose}, so it stays as it is; {} holds it as it was before this call.", path.display(), kept.display()));
    }
    move_over(proof, kept, path, &now).map_err(failed)?;
    Ok(true)
}

/// An error with one more sentence, as those of [`put_back`].
pub fn with_sentence(error: &str, sentence: &str) -> String {
    let stop = if error.ends_with(['.', '!', '?']) { "" } else { "." };
    format!("{error}{stop} {sentence}")
}

/// The file a call replaces, kept beside it until the call has succeeded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Earlier {
    path: PathBuf,
    kept: PathBuf,
}

impl Earlier {
    pub fn keep<P: WriteProof>(proof: &P, path: &Path) -> io::Result<Self> {
        let kept = beside(path, ".mixdog-earlier-");
        if let Err(error) = mixdog_fsio::copy(proof, path, &kept) {
            let _ = mixdog_fsio::remove_file(proof, &kept);
            return Err(error);
        }
        Ok(Self { path: path.to_path_buf(), kept })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Where the file is kept meanwhile.
    pub fn kept(&self) -> &Path {
        &self.kept
    }

    /// The call succeeded: the earlier file goes.
    pub fn let_go<P: WriteProof>(&self, proof: &P) {
        let _ = mixdog_fsio::remove_file(proof, &self.kept);
    }

    /// The call failed: [`put_back`].
    pub fn put_back<P: WriteProof>(&self, proof: &P, written: Option<&str>) -> Result<bool, String> {
        put_back(proof, &self.kept, &self.path, written)
    }
}

/// The file a finished one may take the place of.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Replace {
    /// None: the name has to be free.
    Nothing,
    /// The one that has this [`fingerprint`].
    Own(String),
    /// The one there: the caller said so.
    Any,
}

impl Replace {
    /// Whether a file of this fingerprint may go.
    pub fn allows(&self, held: Option<&str>) -> bool {
        match self {
            Self::Nothing => false,
            Self::Own(own) => held == Some(own.as_str()),
            Self::Any => true,
        }
    }
}

/// Moves the finished file `built` to `path`: to a name nothing took meanwhile or, as `replace` allows, over the file there, which is
/// answered as it was. [`ErrorKind::AlreadyExists`] is a file that has to stay.
pub fn land<P: WriteProof>(proof: &P, built: &Path, path: &Path, replace: &Replace) -> io::Result<Option<Earlier>> {
    if *replace == Replace::Nothing {
        return move_to_new(proof, built, path).map(|()| None);
    }
    // A read-only file, or one another program holds, refuses before anything is kept.
    drop(File::options().write(true).open(proof, path)?);
    let earlier = Earlier::keep(proof, path)?;
    if let Err(error) = replace_kept(proof, built, &earlier, replace) {
        earlier.let_go(proof);
        return Err(error);
    }
    Ok(Some(earlier))
}

/// Moves `built` over the file `earlier` keeps. What was kept tells whether that one may go, not an earlier look, and it goes only while
/// it is what is there: somebody may save the file at any time.
fn replace_kept<P: WriteProof>(proof: &P, built: &Path, earlier: &Earlier, replace: &Replace) -> io::Result<()> {
    let held = sha256(mixdog_fsio::read(proof, earlier.kept())?);
    if !replace.allows(Some(&held)) {
        return Err(ErrorKind::AlreadyExists.into());
    }
    move_over(proof, built, earlier.path(), &held)
}

/// The file [`written_during`] follows, and the fingerprint of what [`replace_file`] wrote there last.
#[derive(Clone)]
pub(crate) struct Followed {
    path: PathBuf,
    written: Arc<Mutex<Option<String>>>,
}

thread_local! {
    static FOLLOWED: RefCell<Option<Followed>> = const { RefCell::new(None) };
}

/// The file followed on this thread, for the work it hands to another one.
pub(crate) fn followed() -> Option<Followed> {
    FOLLOWED.with_borrow(Clone::clone)
}

/// Runs `work` with `file` followed on this thread.
pub(crate) fn follow<T>(file: Option<Followed>, work: impl FnOnce() -> T) -> T {
    let outer = FOLLOWED.replace(file);
    let done = work();
    FOLLOWED.set(outer);
    done
}

/// Runs `work` and answers with its result the [`fingerprint`] of the bytes it last wrote to `path` with [`replace_file`], itself or in
/// a [`lane_job`](crate::lanes::lane_job), whatever the file holds by then; `None` when it wrote none.
pub fn written_during<T>(path: &Path, work: impl FnOnce() -> T) -> (T, Option<String>) {
    let file = Followed { path: path.to_path_buf(), written: Arc::default() };
    let done = follow(Some(file.clone()), work);
    let written = file.written.lock().unwrap_or_else(PoisonError::into_inner).take();
    (done, written)
}

/// Writes `bytes` as the whole of `path`: beside it first, then renamed over it, so a write that fails or is cut off leaves the
/// document as it was. One somebody saves meanwhile stays: [`ErrorKind::AlreadyExists`].
pub fn replace_file<P: WriteProof>(proof: &P, path: &Path, bytes: &[u8]) -> io::Result<()> {
    replace(proof, path, bytes, None)
}

/// [`replace_file`] over the file of the fingerprint `expected`; without one, over the file that is there as the write begins.
fn replace<P: WriteProof>(proof: &P, path: &Path, bytes: &[u8], expected: Option<&str>) -> io::Result<()> {
    let named = path;
    // A link is written through, not replaced by a file of its own.
    let linked = if mixdog_fsio::is_symlink(proof, path) { mixdog_fsio::canonicalize(proof, path).ok() } else { None };
    let path = linked.as_deref().unwrap_or(path);
    let there = mixdog_fsio::exists(proof, path)?;
    if there {
        // A read-only document, or one another program holds, refuses at once and with the system's own reason.
        drop(File::options().write(true).open(proof, path)?);
    }
    let token = uuid::Uuid::new_v4().simple().to_string();
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(format!(".mixdog-tmp-{}", &token[..16]));
    let beside = path.with_file_name(name);
    let written = (|| -> io::Result<()> {
        if there {
            // The permissions, and on Windows the named streams (the mark of a downloaded file), go with the document.
            mixdog_fsio::copy(proof, path, &beside)?;
        }
        let expected = match expected {
            Some(expected) => expected.to_owned(),
            None if there => sha256(mixdog_fsio::read(proof, &beside)?),
            None => String::new(),
        };
        let mut file = File::options().write(true).create(true).truncate(true).open(proof, &beside)?;
        file.write_all(bytes)?;
        match file.sync_all(proof) {
            // A network or cloud drive refuses the flush and still takes the file.
            Err(error) if !matches!(error.kind(), ErrorKind::PermissionDenied | ErrorKind::Unsupported | ErrorKind::InvalidInput) => return Err(error),
            _ => {}
        }
        drop(file);
        mixdog_statefile::rename_with_retry_if(proof, &beside, path, || unchanged(proof, path, &expected))
    })();
    if written.is_err() {
        let _ = mixdog_fsio::remove_file(proof, &beside);
        return written;
    }
    if let Some(file) = followed().filter(|file| file.path == named) {
        *file.written.lock().unwrap_or_else(PoisonError::into_inner) = Some(sha256(bytes));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use mixdog_fsio::Unlaned;

    use super::*;

    #[test]
    fn a_working_copy_is_told_by_its_name_with_or_without_a_number() {
        for (stem, document) in
            [("report.mixdog-edit", "report"), ("report.v2.MIXDOG-EDIT-12", "report.v2"), (".mixdog-edit", ""), ("보고서.mixdog-edit-2", "보고서")]
        {
            assert_eq!(working_copy_stem(stem), Some(document), "{stem}");
        }
        for stem in ["report", "report-2", "report.mixdog-edit-", "report.mixdog-edit-b", "report.mixdog-edited", "보고서", ""] {
            assert_eq!(working_copy_stem(stem), None, "{stem}");
        }
        assert!(is_working_copy(Path::new("work/report.mixdog-edit-2.docx")));
        assert!(!is_working_copy(Path::new("work.mixdog-edit/report.docx")));
    }

    fn put(path: &Path, bytes: &[u8]) {
        mixdog_fsio::write(&Unlaned, path, bytes).expect("write");
    }

    fn get(path: &Path) -> Vec<u8> {
        mixdog_fsio::read(&Unlaned, path).expect("read")
    }

    fn count(folder: &Path) -> usize {
        mixdog_fsio::read_dir(&Unlaned, folder).expect("dir").count()
    }

    #[test]
    fn a_new_name_goes_to_one_of_two_programs() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("report.docx");
        let (first, second) = (build_name(&path), build_name(&path));
        assert!(first != second && first.extension() == path.extension() && first.parent() == path.parent());
        put(&first, b"first");
        put(&second, b"second");
        move_to_new(&Unlaned, &first, &path).expect("the first takes the name");
        assert_eq!(move_to_new(&Unlaned, &second, &path).expect_err("taken").kind(), ErrorKind::AlreadyExists);
        assert_eq!((get(&path), get(&second)), (b"first".to_vec(), b"second".to_vec()));
        assert!(move_to_new(&Unlaned, &dir.path().join("nothing.docx"), &dir.path().join("free.docx")).is_err());
        assert_eq!(count(dir.path()), 2, "a name that was claimed for nothing is free again");
    }

    #[test]
    fn only_what_the_call_wrote_is_put_back_and_what_was_kept_outlives_a_failed_put_back() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("a.docx");
        put(&path, b"before");
        let earlier = Earlier::keep(&Unlaned, &path).expect("kept");
        assert_eq!(earlier.put_back(&Unlaned, None), Ok(false), "nothing was written");
        assert_eq!(count(dir.path()), 1);

        let earlier = Earlier::keep(&Unlaned, &path).expect("kept");
        put(&path, b"half a call");
        let written = fingerprint(&Unlaned, &path);
        assert_eq!(earlier.put_back(&Unlaned, written.as_deref()), Ok(true));
        assert_eq!((get(&path), count(dir.path())), (b"before".to_vec(), 1));

        let earlier = Earlier::keep(&Unlaned, &path).expect("kept");
        put(&path, b"what the user saved meanwhile");
        for written in [written.as_deref(), None] {
            let told = earlier.put_back(&Unlaned, written).expect_err("not the call's own");
            assert!(told.contains("another program") && told.contains(&earlier.kept.display().to_string()), "{told}");
        }
        assert_eq!((get(&path), get(&earlier.kept)), (b"what the user saved meanwhile".to_vec(), b"before".to_vec()));

        // The name cannot be written: a folder has taken it.
        mixdog_fsio::remove_file(&Unlaned, &path).expect("removed");
        mixdog_fsio::create_dir(&Unlaned, &path).expect("a folder");
        assert!(earlier.put_back(&Unlaned, None).is_err());
        assert_eq!(get(&earlier.kept), b"before");
    }

    #[test]
    fn a_file_goes_only_when_it_is_the_one_that_may_be_replaced() {
        let dir = tempfile::tempdir().expect("dir");
        let (path, built) = (dir.path().join("a.docx"), dir.path().join("built.docx"));
        put(&path, b"own");
        let own = Replace::Own(fingerprint(&Unlaned, &path).expect("own"));
        // Saved by the user after the call had looked at the file.
        put(&path, b"the user's");
        put(&built, b"new");
        for refused in [&own, &Replace::Nothing] {
            assert_eq!(land(&Unlaned, &built, &path, refused).expect_err("stays").kind(), ErrorKind::AlreadyExists);
            assert_eq!((get(&path), get(&built), count(dir.path())), (b"the user's".to_vec(), b"new".to_vec(), 2));
        }
        let earlier = land(&Unlaned, &built, &path, &Replace::Any).expect("landed").expect("kept");
        assert_eq!((get(&path), get(earlier.kept())), (b"new".to_vec(), b"the user's".to_vec()));
        earlier.let_go(&Unlaned);
        put(&path, b"own");
        put(&built, b"new");
        assert!(land(&Unlaned, &built, &path, &own).expect("landed").is_some());
    }

    #[test]
    fn a_file_saved_after_it_was_kept_is_not_replaced() {
        let dir = tempfile::tempdir().expect("dir");
        let (path, built) = (dir.path().join("a.docx"), dir.path().join("built.docx"));
        put(&path, b"own");
        put(&built, b"new");
        let own = Replace::Own(fingerprint(&Unlaned, &path).expect("own"));
        let earlier = Earlier::keep(&Unlaned, &path).expect("kept");
        put(&path, b"saved by the user");
        for replace in [&own, &Replace::Any] {
            let error = replace_kept(&Unlaned, &built, &earlier, replace).expect_err("stays");
            assert!(error.kind() == ErrorKind::AlreadyExists && error.to_string().contains("another program"), "{error}");
            assert_eq!((get(&path), get(&built), get(earlier.kept())), (b"saved by the user".to_vec(), b"new".to_vec(), b"own".to_vec()));
        }
        // Moved away instead, the name is free.
        mixdog_fsio::remove_file(&Unlaned, &path).expect("removed");
        replace_kept(&Unlaned, &built, &earlier, &own).expect("landed");
        assert_eq!(get(&path), b"new");
    }

    /// Another program has the file open so that no rename can replace it, saves it once `ready` says so, and only then lets go.
    #[cfg(windows)]
    fn saved_while_it_is_held(path: &Path, ready: impl Fn() -> bool + Send + 'static) -> std::thread::JoinHandle<()> {
        const READ_AND_WRITE: u32 = 3;
        let held = File::options().read(true).share_mode(READ_AND_WRITE).open(&Unlaned, path).expect("held");
        let path = path.to_path_buf();
        std::thread::spawn(move || {
            while !ready() {
                mixdog_fsio::sleep(&Unlaned, std::time::Duration::from_millis(1));
            }
            put(&path, b"saved by the user");
            drop(held);
        })
    }

    #[cfg(windows)]
    #[test]
    fn a_file_saved_while_a_rename_waits_for_the_program_that_holds_it_is_not_replaced() {
        let dir = tempfile::tempdir().expect("dir");
        let (path, built) = (dir.path().join("a.docx"), dir.path().join("built.docx"));
        put(&path, b"own");
        put(&built, b"new");
        // Long enough for the first attempt to have been made, far less than the attempts take together.
        let saving = saved_while_it_is_held(&path, || {
            mixdog_fsio::sleep(&Unlaned, std::time::Duration::from_millis(150));
            true
        });
        let error = move_over(&Unlaned, &built, &path, &sha256(b"own")).expect_err("stays");
        saving.join().expect("saved");
        assert!(error.kind() == ErrorKind::AlreadyExists && error.to_string().contains("another program"), "{error}");
        assert_eq!((get(&path), get(&built)), (b"saved by the user".to_vec(), b"new".to_vec()));

        put(&path, b"own");
        let folder = dir.path().to_path_buf();
        let saving = saved_while_it_is_held(&path, move || {
            let mut files = mixdog_fsio::read_dir(&Unlaned, &folder).expect("dir").map(|entry| entry.expect("entry").path());
            files.any(|file| file.to_string_lossy().contains(".mixdog-tmp-") && mixdog_fsio::read(&Unlaned, &file).is_ok_and(|bytes| bytes == b"an edit"))
        });
        let error = replace_file(&Unlaned, &path, b"an edit").expect_err("stays");
        saving.join().expect("saved");
        assert!(error.to_string().contains("another program"), "{error}");
        assert_eq!((get(&path), count(dir.path())), (b"saved by the user".to_vec(), 2));
    }

    #[test]
    fn what_a_call_wrote_is_told_by_its_bytes_and_not_by_what_the_file_holds_later() {
        let dir = tempfile::tempdir().expect("dir");
        let (path, other) = (dir.path().join("a.docx"), dir.path().join("b.docx"));
        put(&path, b"before");
        let earlier = Earlier::keep(&Unlaned, &path).expect("kept");
        let ((), written) = written_during(&path, || {
            replace_file(&Unlaned, &path, b"half a call").expect("written");
            replace_file(&Unlaned, &other, b"another file").expect("written");
            put(&path, b"saved by the user before the call failed");
        });
        assert_eq!(written, Some(sha256(b"half a call")));
        assert!(earlier.put_back(&Unlaned, written.as_deref()).is_err());
        assert_eq!(get(&path), b"saved by the user before the call failed");
        assert_eq!(written_during(&path, || put(&path, b"x")).1, None, "not a write of the call");
    }

    #[test]
    fn a_replaced_file_is_whole_and_a_refused_write_leaves_the_document_alone() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("a.docx");
        for bytes in [&b"first"[..], b"2nd"] {
            replace_file(&Unlaned, &path, bytes).expect("written");
            assert_eq!(mixdog_fsio::read(&Unlaned, &path).expect("read"), bytes);
        }
        let folder = dir.path().join("a folder");
        mixdog_fsio::create_dir(&Unlaned, &folder).expect("folder");
        assert!(replace_file(&Unlaned, &folder, b"x").is_err());
        assert!(mixdog_fsio::is_dir(&Unlaned, &folder));
        let mut read_only = mixdog_fsio::metadata(&Unlaned, &path).expect("metadata").permissions();
        read_only.set_readonly(true);
        mixdog_fsio::set_permissions(&Unlaned, &path, read_only.clone()).expect("read-only");
        assert!(replace_file(&Unlaned, &path, b"x").is_err());
        assert_eq!(mixdog_fsio::read(&Unlaned, &path).expect("read"), b"2nd");
        assert_eq!(mixdog_fsio::read_dir(&Unlaned, dir.path()).expect("dir").count(), 2, "nothing is left beside the document");
        #[allow(clippy::permissions_set_readonly_false, reason = "the test's own file, so its folder can go")]
        read_only.set_readonly(false);
        mixdog_fsio::set_permissions(&Unlaned, &path, read_only).expect("writable");
    }
}
