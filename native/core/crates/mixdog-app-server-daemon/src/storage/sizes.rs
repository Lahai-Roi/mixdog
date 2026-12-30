//! What files take on the disk: the bytes allocated to them, each file once however many names it has. Links are not
//! followed.

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use std::time::SystemTime;

use mixdog_rt::InLane;
use mixdog_rt::MaintenanceIo;
use mixdog_rt::time::Instant;
use serde::Deserialize;
use serde::Serialize;
use tokio_util::sync::CancellationToken;

use super::millis;

/// How long the size of a folder stands while its own times say nothing: what changes deep in it leaves them as they are.
const STANDS: Duration = Duration::from_secs(24 * 60 * 60);
/// The same of a folder something works in.
const STANDS_IN_USE: Duration = Duration::from_secs(60 * 60);
/// How long one lane job measures before other maintenance gets its turn.
const TURN: Duration = Duration::from_secs(1);

/// Volume and number of a file with several names, and its bytes.
type Linked = (u64, u64, u64);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Size {
    /// Of files all of whose names are inside: what their removal frees.
    pub own: u64,
    /// The files with a name elsewhere too.
    pub linked: Vec<Linked>,
    /// It is at least this much: some of it could not be read.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

/// 64 KiB of 8-byte aligned storage reused across directory reads in one turn.
#[cfg(windows)]
const DIR_BUF_UNITS: usize = 8 * 1024;

/// One measured path.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Leaf {
    size: Size,
    /// The path's own time and size when it was measured, and when that was (epoch ms).
    stamp: (u64, u64),
    at: u64,
}

pub(crate) fn stamp_of(meta: &std::fs::Metadata) -> (u64, u64) {
    (meta.modified().map_or(0, millis), if meta.is_file() { meta.len() } else { 0 })
}

pub(crate) fn finish_size(own: u64, linked: HashMap<(u64, u64), (u64, u64, u64)>, partial: bool) -> Size {
    let mut size = Size { own, linked: Vec::new(), partial };
    for ((volume, number), (bytes, names, seen)) in linked {
        if seen >= names {
            size.own += bytes;
        } else {
            size.linked.push((volume, number, bytes));
        }
    }
    size.linked.sort_unstable();
    size
}

pub(crate) fn make_measured(path: PathBuf, size: Size, stamp: (u64, u64), at: u64) -> Measured {
    Measured { path, now: Some(Leaf { size, stamp, at }) }
}

/// The bytes a file takes, its names, and its identity on its volume.
#[cfg(unix)]
fn facts(_: &InLane<MaintenanceIo>, _: &Path, meta: &std::fs::Metadata, _single: bool) -> Option<(u64, u64, (u64, u64))> {
    use std::os::unix::fs::MetadataExt;
    Some((meta.blocks() * 512, meta.nlink(), (meta.dev(), meta.ino())))
}

#[cfg(windows)]
fn facts_path(lane: &InLane<MaintenanceIo>, path: &Path, single: bool) -> Option<(u64, u64, (u64, u64))> {
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Storage::FileSystem as fs;
    let file = mixdog_fsio::OpenOptions::new()
        .access_mode(fs::FILE_READ_ATTRIBUTES)
        .share_mode(fs::FILE_SHARE_READ | fs::FILE_SHARE_WRITE | fs::FILE_SHARE_DELETE)
        .custom_flags(fs::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(lane, path)
        .ok()?;
    let mut told = fs::FILE_STANDARD_INFO::default();
    let size = u32::try_from(size_of::<fs::FILE_STANDARD_INFO>()).ok()?;
    // SAFETY: the handle is open for the call, and `told` is a plain out struct of the size told.
    let read = unsafe { fs::GetFileInformationByHandleEx(file.as_raw_handle(), fs::FileStandardInfo, std::ptr::from_mut(&mut told).cast(), size) };
    if read == 0 {
        return None;
    }
    let (bytes, names) = (u64::try_from(told.AllocationSize).unwrap_or(0), u64::from(told.NumberOfLinks));
    if single || names < 2 {
        return Some((bytes, names, (0, 0)));
    }
    let mut by_handle = fs::BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: as above.
    if unsafe { fs::GetFileInformationByHandle(file.as_raw_handle(), &mut by_handle) } == 0 {
        return None;
    }
    let number = u64::from(by_handle.nFileIndexHigh) << 32 | u64::from(by_handle.nFileIndexLow);
    Some((bytes, names, (u64::from(by_handle.dwVolumeSerialNumber), number)))
}

#[cfg(windows)]
fn facts(lane: &InLane<MaintenanceIo>, path: &Path, _: &std::fs::Metadata, single: bool) -> Option<(u64, u64, (u64, u64))> {
    facts_path(lane, path, single)
}

pub(crate) fn file_facts(lane: &InLane<MaintenanceIo>, path: &Path, meta: &std::fs::Metadata) -> Option<(u64, u64, (u64, u64))> {
    facts(lane, path, meta, false)
}

/// Opens a file directly by its 64-bit NTFS file ID relative to an open directory handle on the same volume, returning
/// `(AllocationSize, NumberOfLinks)` without path traversal or UTF-16 path allocation.
#[cfg(windows)]
fn open_by_id_standard_info(dir_handle: std::os::windows::io::RawHandle, file_id: i64) -> Option<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::io::FromRawHandle;
    use std::os::windows::io::OwnedHandle;

    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem as fs;

    let desc = fs::FILE_ID_DESCRIPTOR {
        dwSize: u32::try_from(size_of::<fs::FILE_ID_DESCRIPTOR>()).ok()?,
        Type: fs::FileIdType,
        Anonymous: fs::FILE_ID_DESCRIPTOR_0 { FileId: file_id },
    };
    // SAFETY: `dir_handle` is a valid open handle on the target volume and `desc` is a fully initialized FILE_ID_DESCRIPTOR.
    let raw = unsafe {
        fs::OpenFileById(
            dir_handle,
            &desc,
            fs::FILE_READ_ATTRIBUTES,
            fs::FILE_SHARE_READ | fs::FILE_SHARE_WRITE | fs::FILE_SHARE_DELETE,
            std::ptr::null(),
            fs::FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        return None;
    }
    // SAFETY: `raw` is a newly created valid handle returned by `OpenFileById`.
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut told = fs::FILE_STANDARD_INFO::default();
    let size = u32::try_from(size_of::<fs::FILE_STANDARD_INFO>()).ok()?;
    // SAFETY: `handle` is open for the call and `told` is a plain out struct of the size told.
    let read = unsafe { fs::GetFileInformationByHandleEx(handle.as_raw_handle(), fs::FileStandardInfo, std::ptr::from_mut(&mut told).cast(), size) };
    if read == 0 {
        return None;
    }
    Some((u64::try_from(told.AllocationSize).unwrap_or(0), u64::from(told.NumberOfLinks)))
}

/// Whether an entry with these attributes is a link or a mount point. A cloud or deduplicated file is a reparse point too, and takes
/// room where it is; `tag` is what a listing gives as the `EaSize` of a reparse point.
#[cfg(windows)]
fn leads_elsewhere(attributes: u32, tag: u32) -> bool {
    const SYMLINK: u32 = 0xA000_000C;
    const MOUNT_POINT: u32 = 0xA000_0003;
    attributes & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0 && matches!(tag, SYMLINK | MOUNT_POINT)
}

/// Adds what is in folder `dir`, told by the folder itself without opening any of it: the folders, and the bytes its files take.
/// An error when it did not tell all; one that is gone holds nothing.
#[cfg(windows)]
fn told_by(lane: &InLane<MaintenanceIo>, dir: &Path, folders: &mut Vec<PathBuf>, bytes: &mut u64, buf: &mut [u64]) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES;
    use windows_sys::Win32::Storage::FileSystem as fs;
    let folder = mixdog_fsio::OpenOptions::new()
        .access_mode(fs::FILE_LIST_DIRECTORY)
        .share_mode(fs::FILE_SHARE_READ | fs::FILE_SHARE_WRITE | fs::FILE_SHARE_DELETE)
        .custom_flags(fs::FILE_FLAG_BACKUP_SEMANTICS | fs::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(lane, dir);
    let folder = match folder {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        opened => opened?,
    };
    let size = u32::try_from(std::mem::size_of_val(buf)).map_err(std::io::Error::other)?;
    loop {
        // SAFETY: the handle is open for the call, and `buf` is a buffer of the size told, aligned as the entries are.
        let read = unsafe { fs::GetFileInformationByHandleEx(folder.as_raw_handle(), fs::FileFullDirectoryInfo, buf.as_mut_ptr().cast(), size) };
        if read == 0 {
            let error = std::io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) { Ok(()) } else { Err(error) };
        }
        mixdog_rt::job_progress();
        let mut at = buf.as_ptr().cast::<u8>();
        loop {
            let entry = at.cast::<fs::FILE_FULL_DIR_INFO>();
            // SAFETY: the system filled the buffer with entries, each at the offset the one before states and aligned to 8, its
            // name of the stated length behind it.
            let (next, attributes, tag, allocated, name) = unsafe {
                let length = (*entry).FileNameLength as usize / size_of::<u16>();
                let name = std::slice::from_raw_parts(std::ptr::addr_of!((*entry).FileName).cast::<u16>(), length);
                ((*entry).NextEntryOffset as usize, (*entry).FileAttributes, (*entry).EaSize, (*entry).AllocationSize, name)
            };
            if leads_elsewhere(attributes, tag) {
                // Not followed.
            } else if attributes & fs::FILE_ATTRIBUTE_DIRECTORY == 0 {
                *bytes += u64::try_from(allocated).unwrap_or(0);
            } else if name != [u16::from(b'.')] && name != [u16::from(b'.'); 2] {
                folders.push(dir.join(std::ffi::OsString::from_wide(name)));
            }
            if next == 0 {
                break;
            }
            // SAFETY: the next entry begins this far on, within the buffer.
            at = unsafe { at.add(next) };
        }
    }
}

/// A folder whose entries are being read, from where the last turn ended.
#[cfg(windows)]
struct Listing {
    dir: PathBuf,
    folder: mixdog_fsio::File,
    /// The serial number of its volume; 0 when it is not known.
    volume: u64,
    /// Some of its entries were read.
    begun: bool,
}

#[cfg(windows)]
impl Listing {
    fn open(lane: &InLane<MaintenanceIo>, dir: &Path) -> std::io::Result<Self> {
        use std::os::windows::io::AsRawHandle;

        use windows_sys::Win32::Storage::FileSystem as fs;
        let open = |access| {
            mixdog_fsio::OpenOptions::new()
                .access_mode(access)
                .share_mode(fs::FILE_SHARE_READ | fs::FILE_SHARE_WRITE | fs::FILE_SHARE_DELETE)
                .custom_flags(fs::FILE_FLAG_BACKUP_SEMANTICS | fs::FILE_FLAG_OPEN_REPARSE_POINT)
                .open(lane, dir)
        };
        let folder = open(fs::FILE_LIST_DIRECTORY | fs::FILE_READ_ATTRIBUTES)
            .or_else(|error| if error.kind() == std::io::ErrorKind::PermissionDenied { open(fs::FILE_LIST_DIRECTORY) } else { Err(error) })?;
        let mut told = fs::BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: `folder` is an open directory handle and `told` is a plain out struct.
        let read = unsafe { fs::GetFileInformationByHandle(folder.as_raw_handle(), &mut told) };
        let volume = if read == 0 { 0 } else { u64::from(told.dwVolumeSerialNumber) };
        Ok(Self { dir: dir.to_path_buf(), folder, volume, begun: false })
    }
}

struct WalkScratch {
    #[cfg(windows)]
    buf: Vec<u64>,
    #[cfg(windows)]
    folders: Vec<PathBuf>,
}

impl WalkScratch {
    fn new() -> Self {
        Self {
            #[cfg(windows)]
            buf: vec![0u64; DIR_BUF_UNITS],
            #[cfg(windows)]
            folders: Vec::new(),
        }
    }
}

enum Next {
    Folder(PathBuf),
    File(PathBuf, std::fs::Metadata),
    #[cfg(windows)]
    Listing(Listing),
}

/// The measuring of one path and all below it, which goes on where the last turn ended.
pub struct Walk {
    stamp: (u64, u64),
    due: Vec<Next>,
    own: u64,
    linked: HashMap<(u64, u64), (u64, u64, u64)>,
    partial: bool,
}

impl Walk {
    fn new(lane: &InLane<MaintenanceIo>, path: &Path, meta: std::fs::Metadata) -> Self {
        // The real path, which on Windows reaches below the path limit; the path itself may be a link.
        let real = path.parent().and_then(|parent| Some(mixdog_fsio::canonicalize(lane, parent).ok()?.join(path.file_name()?)));
        let mut walk = Self { stamp: stamp_of(&meta), due: Vec::new(), own: 0, linked: HashMap::new(), partial: false };
        walk.meet(real.unwrap_or_else(|| path.to_path_buf()), meta);
        walk
    }

    fn meet(&mut self, path: PathBuf, meta: std::fs::Metadata) {
        if meta.is_dir() {
            self.due.push(Next::Folder(path));
        } else if meta.is_file() {
            self.due.push(Next::File(path, meta));
        }
    }

    fn read_dir_fallback(&mut self, lane: &InLane<MaintenanceIo>, path: &Path) {
        let is_unread = |error: std::io::Error| error.kind() != std::io::ErrorKind::NotFound;
        match mixdog_fsio::read_dir(lane, path) {
            Ok(listed) => {
                for entry in listed {
                    let Ok(entry) = entry else {
                        self.partial = true;
                        break;
                    };
                    match entry.metadata(lane) {
                        Ok(meta) => self.meet(entry.path(), meta),
                        Err(error) => self.partial |= is_unread(error),
                    }
                }
            }
            Err(error) => self.partial |= is_unread(error),
        }
    }

    /// Counts one name of a file by its [`facts`].
    fn count(&mut self, (bytes, names, id): (u64, u64, (u64, u64))) {
        if names < 2 {
            self.own += bytes;
        } else {
            self.linked.entry(id).or_insert((bytes, names, 0)).2 += 1;
        }
    }

    /// Reads the entries of `listing` until `until`, at least one buffer of them; what is left of them is due. A file with several
    /// names here is opened once, by its id.
    #[cfg(windows)]
    fn list_on(&mut self, lane: &InLane<MaintenanceIo>, mut listing: Listing, buf: &mut [u64], until: Instant, stop: &CancellationToken) {
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::io::AsRawHandle;

        use windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES;
        use windows_sys::Win32::Storage::FileSystem as fs;
        let handle = listing.folder.as_raw_handle();
        let size = u32::try_from(std::mem::size_of_val(buf)).unwrap_or(u32::MAX);
        loop {
            // SAFETY: the handle is open for the call, and `buf` is a buffer of at least the size told, aligned to 8.
            let read = unsafe { fs::GetFileInformationByHandleEx(handle, fs::FileIdBothDirectoryInfo, buf.as_mut_ptr().cast(), size) };
            if read == 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                    return;
                }
                if listing.begun || error.kind() == std::io::ErrorKind::PermissionDenied {
                    self.partial = true;
                } else {
                    // A file system that does not tell ids.
                    self.read_dir_fallback(lane, &listing.dir);
                }
                return;
            }
            listing.begun = true;
            let mut at = buf.as_ptr().cast::<u8>();
            loop {
                mixdog_rt::job_progress();
                let entry = at.cast::<fs::FILE_ID_BOTH_DIR_INFO>();
                // SAFETY: the system filled the buffer with entries, each at the offset the one before states and aligned to 8, its
                // name of the stated length behind it.
                let (next, attributes, tag, file_id, name) = unsafe {
                    let length = (*entry).FileNameLength as usize / size_of::<u16>();
                    let name = std::slice::from_raw_parts(std::ptr::addr_of!((*entry).FileName).cast::<u16>(), length);
                    ((*entry).NextEntryOffset as usize, (*entry).FileAttributes, (*entry).EaSize, (*entry).FileId, name)
                };
                let path = || listing.dir.join(std::ffi::OsString::from_wide(name));
                if leads_elsewhere(attributes, tag) {
                    // Not followed.
                } else if attributes & fs::FILE_ATTRIBUTE_DIRECTORY != 0 {
                    if name != [u16::from(b'.')] && name != [u16::from(b'.'); 2] {
                        self.due.push(Next::Folder(path()));
                    }
                } else {
                    let id = (listing.volume, file_id as u64);
                    let has_id = listing.volume != 0 && file_id != 0;
                    if has_id && let Some(seen) = self.linked.get_mut(&id) {
                        seen.2 += 1;
                    } else if has_id && let Some((bytes, names)) = open_by_id_standard_info(handle, file_id) {
                        self.count((bytes, names, id));
                    } else if let Some(facts) = facts_path(lane, &path(), false) {
                        self.count(facts);
                    }
                }
                if next == 0 {
                    break;
                }
                // SAFETY: the next entry begins this far on, within the buffer.
                at = unsafe { at.add(next) };
            }
            if stop.is_cancelled() || Instant::now() >= until {
                self.due.push(Next::Listing(listing));
                return;
            }
        }
    }

    /// Goes on until `until`; whether all of it is measured. A folder that cannot be listed leaves the size partial. The files of a
    /// `single` place have one name each, so nothing asks how many they have.
    fn goes_on(&mut self, lane: &InLane<MaintenanceIo>, single: bool, until: Instant, stop: &CancellationToken, scratch: &mut WalkScratch) -> bool {
        #[cfg(not(windows))]
        let _ = scratch;
        while let Some(next) = self.due.pop() {
            mixdog_rt::job_progress();
            if stop.is_cancelled() || Instant::now() >= until {
                self.due.push(next);
                return false;
            }
            match next {
                #[cfg(windows)]
                Next::Folder(path) if single => {
                    scratch.folders.clear();
                    self.partial |= told_by(lane, &path, &mut scratch.folders, &mut self.own, &mut scratch.buf).is_err();
                    self.due.extend(scratch.folders.drain(..).map(Next::Folder));
                }
                #[cfg(windows)]
                Next::Folder(path) => match Listing::open(lane, &path) {
                    Ok(listing) => self.list_on(lane, listing, &mut scratch.buf, until, stop),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => self.partial = true,
                    Err(_) => self.read_dir_fallback(lane, &path),
                },
                #[cfg(windows)]
                Next::Listing(listing) => self.list_on(lane, listing, &mut scratch.buf, until, stop),
                #[cfg(not(windows))]
                Next::Folder(path) => self.read_dir_fallback(lane, &path),
                Next::File(path, meta) => {
                    let Some((bytes, names, id)) = facts(lane, &path, &meta, single) else { continue };
                    if single {
                        self.own += bytes;
                    } else {
                        self.count((bytes, names, id));
                    }
                }
            }
        }
        true
    }

    fn size(self) -> Size {
        finish_size(self.own, self.linked, self.partial)
    }
}

/// The paths to measure below `roots` so that each of `items` has a size of its own: an item's path, and whatever lies beside
/// one, whole. A folder that cannot be listed is one itself. A root may be a link, to where the person keeps all of the kind: what
/// it leads to is listed. A link below is not followed.
pub fn leaves(lane: &InLane<MaintenanceIo>, roots: &[PathBuf], items: &HashSet<PathBuf>) -> Vec<PathBuf> {
    let above: HashSet<&Path> = items.iter().flat_map(|path| path.ancestors().skip(1)).collect();
    let (mut unread, mut leaves) = (roots.to_vec(), Vec::new());
    while let Some(path) = unread.pop() {
        mixdog_rt::job_progress();
        let Ok(meta) = mixdog_fsio::symlink_metadata(lane, &path) else { continue };
        let is_linked_root = meta.is_symlink() && roots.contains(&path);
        if is_linked_root || meta.is_dir() && !items.contains(&path) && above.contains(path.as_path()) {
            let listed = mixdog_fsio::read_dir(lane, &path).and_then(|listed| listed.map(|entry| Ok(entry?.path())).collect::<std::io::Result<Vec<_>>>());
            match listed {
                Ok(mut listed) => unread.append(&mut listed),
                Err(_) => leaves.push(path),
            }
        } else {
            leaves.push(path);
        }
    }
    leaves.extend(items.iter().filter(|path| !roots.iter().any(|root| path.starts_with(root))).cloned());
    leaves.sort();
    leaves
}

/// The sizes measured so far, by path.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Sizes(BTreeMap<PathBuf, Arc<Leaf>>);

impl Sizes {
    /// The paths at and below `path` that are measured, with their sizes.
    pub fn below<'a>(&'a self, path: &'a Path) -> impl Iterator<Item = (&'a PathBuf, &'a Size)> {
        self.0.range(path.to_path_buf()..).take_while(move |(at, _)| at.starts_with(path)).map(|(at, leaf)| (at, &leaf.size))
    }

    /// Whether [`Self::keep_only`] would remove at least one entry.
    pub fn would_drop(&self, of: impl Fn(&Path) -> bool, leaves: &HashSet<&Path>) -> bool {
        self.0.keys().any(|path| of(path) && !leaves.contains(path.as_path()))
    }

    /// Only the paths of `leaves` stay among those `of` names.
    pub fn keep_only(&mut self, of: impl Fn(&Path) -> bool, leaves: &HashSet<&Path>) {
        self.0.retain(|path, _| !of(path) || leaves.contains(path.as_path()));
    }

    /// Puts what was measured, and takes out what is gone; the bytes it is less than was known. What was not read is not less.
    pub fn put(&mut self, measured: Vec<Measured>) -> u64 {
        let mut less = 0;
        for Measured { path, now } in measured {
            let before = self.0.get(&path).map_or(0, |leaf| leaf.size.own);
            if !now.as_ref().is_some_and(|now| now.size.partial) {
                less += before.saturating_sub(now.as_ref().map_or(0, |now| now.size.own));
            }
            match now {
                Some(now) => drop(self.0.insert(path, Arc::new(now))),
                None => drop(self.0.remove(&path)),
            }
        }
        less
    }

    pub fn iter(&self) -> impl Iterator<Item = (&PathBuf, &Size)> {
        self.0.iter().map(|(path, leaf)| (path, &leaf.size))
    }

    pub(super) fn raw_iter(&self) -> impl Iterator<Item = (&PathBuf, &Arc<Leaf>)> {
        self.0.iter()
    }

    pub(super) fn into_raw(self) -> BTreeMap<PathBuf, Arc<Leaf>> {
        self.0
    }

    pub(super) fn insert_raw(&mut self, path: PathBuf, leaf: Arc<Leaf>) {
        self.0.insert(path, leaf);
    }

    pub(super) fn remove_raw(&mut self, path: &Path) -> bool {
        self.0.remove(path).is_some()
    }

    pub fn contains(&self, path: &Path) -> bool {
        self.0.contains_key(path)
    }

    pub fn lessen(&mut self, path: &Path, bytes: u64) {
        if let Some(leaf) = self.0.get_mut(path) {
            Arc::make_mut(leaf).size.own = leaf.size.own.saturating_sub(bytes);
        }
    }

    /// Whether a path at or above `path` was measured and not all of it could be read.
    pub fn is_open(&self, path: &Path) -> bool {
        path.ancestors().any(|at| self.0.get(at).is_some_and(|leaf| leaf.size.partial))
    }

    /// What is known of `path`, for [`measure_some`] to tell whether it still stands. A partial size never does.
    pub fn known(&self, path: &Path) -> Option<((u64, u64), u64)> {
        self.0.get(path).filter(|leaf| !leaf.size.partial).map(|leaf| (leaf.stamp, leaf.at))
    }
}

/// A path as it was measured; without a size when it is gone.
pub struct Measured {
    path: PathBuf,
    now: Option<Leaf>,
}

impl Measured {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

/// A path to measure.
pub struct Due {
    pub path: PathBuf,
    /// What is known of it, where that may stand.
    pub known: Option<((u64, u64), u64)>,
    /// Something works in it.
    pub in_use: bool,
    /// No file in it has another name anywhere.
    pub single: bool,
    /// How far an earlier turn came.
    pub walk: Option<Walk>,
}

/// Measures from the end of `due`, for [`TURN`], those whose known size does not stand any more; one that takes longer stays in
/// it and goes on in the next turn. `None` when `stop` fired.
pub fn measure_some(lane: &InLane<MaintenanceIo>, due: &mut Vec<Due>, now: SystemTime, stop: &CancellationToken) -> Option<Vec<Measured>> {
    let (until, mut measured) = (Instant::now() + TURN, Vec::new());
    let mut scratch = WalkScratch::new();
    while Instant::now() < until {
        let Some(mut one) = due.pop() else { break };
        mixdog_rt::job_progress();
        let mut walk = match one.walk.take() {
            Some(walk) => walk,
            None => {
                let meta = match mixdog_fsio::symlink_metadata(lane, &one.path) {
                    Ok(meta) => meta,
                    Err(error) => {
                        let unread = || Leaf { size: Size { partial: true, ..Size::default() }, stamp: (0, 0), at: millis(now) };
                        let now = (error.kind() != std::io::ErrorKind::NotFound).then(unread);
                        measured.push(Measured { path: one.path, now });
                        continue;
                    }
                };
                let stands = if one.in_use { STANDS_IN_USE } else { STANDS };
                let fresh = |at: u64| !meta.is_dir() || Duration::from_millis(millis(now).saturating_sub(at)) < stands;
                if one.known.is_some_and(|(then, at)| then == stamp_of(&meta) && fresh(at)) {
                    continue;
                }
                Walk::new(lane, &one.path, meta)
            }
        };
        if walk.goes_on(lane, one.single, until, stop, &mut scratch) {
            let stamp = walk.stamp;
            measured.push(Measured { path: one.path, now: Some(Leaf { size: walk.size(), stamp, at: millis(now) }) });
        } else {
            one.walk = Some(walk);
            due.push(one);
        }
        if stop.is_cancelled() {
            return None;
        }
    }
    Some(measured)
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "tests lay out fixture files on the test thread")]
mod tests {
    use super::*;

    fn link_dir(target: &Path, link: &Path) {
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
            assert!(made.status.success(), "mklink: {made:?}");
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    /// A listing the system refuses is not one that ended.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_listing_that_fails_is_not_its_end() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("no folder");
        std::fs::write(&file, "x").unwrap();
        let (lane, cancel) = (mixdog_rt::testing::tokens().maintenance_io, CancellationToken::new());
        let told = crate::storage::on_lane(lane, &cancel, move |lane| {
            let mut buf = vec![0u64; DIR_BUF_UNITS];
            told_by(lane, &file, &mut Vec::new(), &mut 0, &mut buf)
        })
        .await
        .unwrap();
        assert!(told.is_err());
    }

    /// A flat folder of more than one buffer is left at the end of a turn and gone on with in the next, no entry twice or left out.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_large_flat_folder_goes_on_where_the_last_turn_ended() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("flat");
        std::fs::create_dir(&root).unwrap();
        for n in 0..600 {
            std::fs::write(root.join(format!("{n:04}{}", "x".repeat(100))), vec![b'a'; 5_000]).unwrap();
        }
        let (lane, cancel) = (mixdog_rt::testing::tokens().maintenance_io, CancellationToken::new());
        let (turns, sliced, whole) = crate::storage::on_lane(lane, &cancel, move |lane| {
            let stop = CancellationToken::new();
            let mut scratch = WalkScratch::new();
            let walk = || Walk::new(lane, &root, mixdog_fsio::symlink_metadata(lane, &root).unwrap());
            let mut whole = walk();
            assert!(whole.goes_on(lane, false, Instant::now() + Duration::from_secs(30), &stop, &mut scratch));
            let (mut sliced, mut turns) = (walk(), 0);
            sliced.due = vec![Next::Listing(Listing::open(lane, &root).unwrap())];
            while let Some(Next::Listing(listing)) = sliced.due.pop() {
                turns += 1;
                sliced.list_on(lane, listing, &mut scratch.buf, Instant::now(), &stop);
            }
            (turns, sliced.size(), whole.size())
        })
        .await
        .unwrap();
        assert!(turns > 2, "a buffer a turn: {turns}");
        assert_eq!(sliced, whole);
        assert!(whole.own >= 600 * 5_000 && !whole.partial, "{whole:?}");
    }

    /// Only links and mount points lead elsewhere: a file a cloud drive or deduplication keeps as a reparse point is counted.
    #[cfg(windows)]
    #[test]
    fn only_links_and_mount_points_are_passed_over() {
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        let (symlink, mount_point, cloud, dedup) = (0xA000_000C, 0xA000_0003, 0x9000_001A, 0x8000_0013);
        assert_eq!([symlink, mount_point, cloud, dedup].map(|tag| leads_elsewhere(FILE_ATTRIBUTE_REPARSE_POINT, tag)), [true, true, false, false]);
        assert!(!leads_elsewhere(FILE_ATTRIBUTE_NORMAL, symlink), "without the attribute it is the size of extended attributes");
    }

    /// The Windows listing by ids matches the fallback `read_dir` + `facts` walk byte-for-byte on normal files, nested folders,
    /// empty/resident files, internal hardlinks, external hardlinks, and skips directory junctions.
    #[cfg(windows)]
    #[tokio::test]
    async fn windows_linked_enumeration_matches_fallback_with_hardlinks_and_junctions() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("tree");
        let nested = root.join("sub").join("deep");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        std::fs::write(root.join("empty.bin"), b"").unwrap();
        std::fs::write(root.join("tiny.txt"), b"hello").unwrap();
        std::fs::write(nested.join("big.bin"), vec![b'a'; 12_000]).unwrap();
        // Internal hardlink pair: both names live inside `root`, so deleting `root` frees it (`own`).
        let internal_a = root.join("internal_a.bin");
        let internal_b = nested.join("internal_b.bin");
        std::fs::write(&internal_a, vec![b'b'; 16_384]).unwrap();
        std::fs::hard_link(&internal_a, &internal_b).unwrap();
        // External hardlink: one name inside `root`, one outside, so it belongs to `linked`.
        let external_out = outside.join("shared_out.bin");
        let external_in = root.join("shared_in.bin");
        std::fs::write(&external_out, vec![b'c'; 24_576]).unwrap();
        std::fs::hard_link(&external_out, &external_in).unwrap();
        // Junction to a large outside directory must never be followed.
        std::fs::write(outside.join("huge.bin"), vec![b'z'; 200_000]).unwrap();
        link_dir(&outside, &root.join("linked_outside"));

        let (lane, cancel) = (mixdog_rt::testing::tokens().maintenance_io, CancellationToken::new());
        let root_fast = root.clone();
        let root_ref = root.clone();
        let (fast, fallback, single_fast) = crate::storage::on_lane(lane, &cancel, move |lane| {
            let meta = mixdog_fsio::symlink_metadata(lane, &root_fast).unwrap();
            let mut walk_fast = Walk::new(lane, &root_fast, meta);
            let mut scratch = WalkScratch::new();
            let stop = CancellationToken::new();
            assert!(walk_fast.goes_on(lane, false, Instant::now() + Duration::from_secs(30), &stop, &mut scratch));
            let fast_size = walk_fast.size();

            // Reference walk using `read_dir_fallback` + `facts`.
            let meta = mixdog_fsio::symlink_metadata(lane, &root_ref).unwrap();
            let mut walk_ref = Walk::new(lane, &root_ref, meta);
            while let Some(next) = walk_ref.due.pop() {
                match next {
                    Next::Folder(path) => walk_ref.read_dir_fallback(lane, &path),
                    Next::File(path, meta) => {
                        let Some((bytes, names, id)) = facts(lane, &path, &meta, false) else { continue };
                        if names < 2 {
                            walk_ref.own += bytes;
                        } else {
                            walk_ref.linked.entry(id).or_insert((bytes, names, 0)).2 += 1;
                        }
                    }
                    Next::Listing(_) => unreachable!("`read_dir_fallback` lists whole"),
                }
            }
            let ref_size = walk_ref.size();

            // Also verify `single == true` reuses the same buffer across directories and skips junctions.
            let meta = mixdog_fsio::symlink_metadata(lane, &root_ref).unwrap();
            let mut walk_single = Walk::new(lane, &root_ref, meta);
            assert!(walk_single.goes_on(lane, true, Instant::now() + Duration::from_secs(30), &stop, &mut scratch));
            (fast_size, ref_size, walk_single.size())
        })
        .await
        .unwrap();

        assert_eq!(fast, fallback);
        assert!(!fast.partial);
        assert_eq!(fast.linked.len(), 1, "only the external hardlink stays in linked: {fast:?}");
        assert!(fast.linked[0].2 >= 24_576, "external hardlink bytes: {fast:?}");
        assert!(fast.own >= 12_000 + 16_384 && fast.own < 100_000, "internal hardlink counted once, junction skipped: {fast:?}");
        assert!(single_fast.linked.is_empty() && single_fast.own < 150_000, "single skips junction too: {single_fast:?}");
    }

    /// Cross-platform parity: `measure_some` accounts internal hardlinks once in `own`, external hardlinks in `linked`, and
    /// never follows directory links.
    #[tokio::test]
    async fn measure_some_accounts_internal_and_external_hardlinks_and_skips_links() {
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("tree");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(tree.join("a")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let internal_1 = tree.join("int1.bin");
        let internal_2 = tree.join("a").join("int2.bin");
        std::fs::write(&internal_1, vec![b'1'; 16_384]).unwrap();
        std::fs::hard_link(&internal_1, &internal_2).unwrap();

        let external_out = outside.join("ext_out.bin");
        let external_in = tree.join("ext_in.bin");
        std::fs::write(&external_out, vec![b'2'; 20_480]).unwrap();
        std::fs::hard_link(&external_out, &external_in).unwrap();

        std::fs::write(outside.join("giant.bin"), vec![b'9'; 300_000]).unwrap();
        link_dir(&outside, &tree.join("link_out"));

        let (lane, cancel) = (mixdog_rt::testing::tokens().maintenance_io, CancellationToken::new());
        let path = tree.clone();
        let measured = crate::storage::on_lane(lane, &cancel, move |lane| {
            let mut due = vec![Due { path, known: None, in_use: false, single: false, walk: None }];
            measure_some(lane, &mut due, SystemTime::now(), &CancellationToken::new()).unwrap()
        })
        .await
        .unwrap();

        let mut sizes = Sizes::default();
        sizes.put(measured);
        let size = sizes.below(&tree).next().unwrap().1;
        assert!(!size.partial);
        assert!(size.own >= 16_384 && size.own < 64_000, "internal hardlink counted once in own, link skipped: {size:?}");
        assert_eq!(size.linked.len(), 1, "external hardlink tracked in linked: {size:?}");
        assert!(size.linked[0].2 >= 20_480, "external hardlink bytes: {size:?}");
    }
}
