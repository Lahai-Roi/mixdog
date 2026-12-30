//! What the scratch folders hold, told part by part, and the clearing of a chosen part: the sweeps' own steps, under their
//! lock, without their ages and limits.

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScratchPart {
    /// The TEMP of the session's commands.
    Temp,
    /// What lies beside it.
    SetAside,
    /// The whole folder of a session that is gone.
    Orphan,
    /// A folder no session is known by: the shell's, or one an agent named itself.
    Unnamed,
}

/// One part of one folder of `<data>/scratch`, as it was looked at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scratch {
    /// The folder's name.
    pub folder: String,
    pub part: ScratchPart,
    pub session: Option<String>,
    /// What the part is made of.
    pub paths: Vec<PathBuf>,
    /// Of the names, times and sizes of all it holds, however deep.
    pub stamp: String,
    /// The latest change of any of it.
    pub changed: SystemTime,
    /// Some of it cannot be read: what it is like is not known.
    pub unread: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClearRefusal {
    /// Something of the session may use it now.
    Running,
    /// The report of the agent it belongs to is not read yet.
    Unread,
    Changed,
    Unknown,
    /// The system did not let go of all of it.
    Held,
    /// No sweep removes it.
    Kept,
    Cancelled,
}

/// What a part is made of, and what it is like.
struct Looked {
    paths: Vec<PathBuf>,
    stamp: String,
    changed: SystemTime,
    unread: bool,
    measured: Vec<crate::storage::sizes::Measured>,
}

struct EntryStat {
    is_dir: bool,
    is_file: bool,
    len: u64,
    changed: SystemTime,
    size_stamp: (u64, u64),
    facts: Option<(u64, u64, (u64, u64))>,
}

fn stat_via_metadata(lane: &InLane<MaintenanceIo>, path: &Path, measure_sizes: bool) -> std::io::Result<EntryStat> {
    let meta = mixdog_fsio::symlink_metadata(lane, path)?;
    let facts = if measure_sizes && meta.is_file() { crate::storage::sizes::file_facts(lane, path, &meta) } else { None };
    Ok(EntryStat {
        is_dir: meta.is_dir(),
        is_file: meta.is_file(),
        len: meta.len(),
        changed: changed_at(&meta),
        size_stamp: crate::storage::sizes::stamp_of(&meta),
        facts,
    })
}

#[cfg(windows)]
fn filetime_to_system_time(ft: windows_sys::Win32::Foundation::FILETIME) -> SystemTime {
    /// 1970-01-01 in Windows 100 ns ticks since 1601-01-01.
    const WINDOWS_TICKS_TO_UNIX_EPOCH: u64 = 116_444_736_000_000_000;
    let ticks = (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime);
    if let Some(after) = ticks.checked_sub(WINDOWS_TICKS_TO_UNIX_EPOCH) {
        SystemTime::UNIX_EPOCH + Duration::new(after / 10_000_000, ((after % 10_000_000) * 100) as u32)
    } else {
        let before = WINDOWS_TICKS_TO_UNIX_EPOCH - ticks;
        SystemTime::UNIX_EPOCH - Duration::new(before / 10_000_000, ((before % 10_000_000) * 100) as u32)
    }
}

#[cfg(windows)]
fn stat_entry(lane: &InLane<MaintenanceIo>, path: &Path, measure_sizes: bool) -> std::io::Result<EntryStat> {
    if !measure_sizes {
        return stat_via_metadata(lane, path, false);
    }
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Storage::FileSystem as fs;
    let file = match mixdog_fsio::OpenOptions::new()
        .access_mode(fs::FILE_READ_ATTRIBUTES)
        .share_mode(fs::FILE_SHARE_READ | fs::FILE_SHARE_WRITE | fs::FILE_SHARE_DELETE)
        .custom_flags(fs::FILE_FLAG_BACKUP_SEMANTICS | fs::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(lane, path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(error),
        Err(_) => return stat_via_metadata(lane, path, true),
    };
    let mut bh = fs::BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: `file` is an open handle and `bh` is a plain out struct.
    if unsafe { fs::GetFileInformationByHandle(file.as_raw_handle(), &mut bh) } == 0 {
        return stat_via_metadata(lane, path, true);
    }
    if bh.dwFileAttributes & fs::FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return stat_via_metadata(lane, path, true);
    }
    let is_dir = (bh.dwFileAttributes & fs::FILE_ATTRIBUTE_DIRECTORY) != 0;
    let is_file = !is_dir;
    let len = (u64::from(bh.nFileSizeHigh) << 32) | u64::from(bh.nFileSizeLow);
    let modified = filetime_to_system_time(bh.ftLastWriteTime);
    let created = filetime_to_system_time(bh.ftCreationTime);
    let changed = modified.max(created);
    let size_stamp = (crate::storage::millis(modified), if is_file { len } else { 0 });
    let facts = if is_file {
        let mut std_info = fs::FILE_STANDARD_INFO::default();
        let size = u32::try_from(size_of::<fs::FILE_STANDARD_INFO>()).ok();
        let ok = size.is_some_and(|size| {
            // SAFETY: `file` is an open handle and `std_info` is a plain out struct of the size told.
            unsafe { fs::GetFileInformationByHandleEx(file.as_raw_handle(), fs::FileStandardInfo, std::ptr::from_mut(&mut std_info).cast(), size) != 0 }
        });
        if ok {
            let bytes = u64::try_from(std_info.AllocationSize).unwrap_or(0);
            let names = u64::from(std_info.NumberOfLinks);
            let id = if names < 2 {
                (0, 0)
            } else {
                let number = (u64::from(bh.nFileIndexHigh) << 32) | u64::from(bh.nFileIndexLow);
                (u64::from(bh.dwVolumeSerialNumber), number)
            };
            Some((bytes, names, id))
        } else {
            None
        }
    } else {
        None
    };
    Ok(EntryStat { is_dir, is_file, len, changed, size_stamp, facts })
}

#[cfg(not(windows))]
fn stat_entry(lane: &InLane<MaintenanceIo>, path: &Path, measure_sizes: bool) -> std::io::Result<EntryStat> {
    stat_via_metadata(lane, path, measure_sizes)
}

/// The part made of `names` of `dir` and all below them, links not followed; `None` when there are none.
/// When `measure_at` is `Some(at_ms)`, also computes hardlink-safe [`crate::storage::sizes::Measured`] entries in the
/// same pass: either aggregated under `whole` (for Orphan/Unnamed folders) or one per top-level name (for Temp/SetAside).
/// One of which anything could not be read gets none: the size walk counts what of it can be.
fn part_of(lane: &InLane<MaintenanceIo>, dir: &Path, names: &[OsString], measure_at: Option<u64>, whole: Option<(&Path, (u64, u64))>) -> Option<Looked> {
    // The real path, which on Windows reaches below the path limit.
    let real = mixdog_fsio::canonicalize(lane, dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut names = names.to_vec();
    names.sort();
    let measure_sizes = measure_at.is_some();
    let (mut paths, mut roots, mut changed, mut unread) = (Vec::new(), Vec::new(), SystemTime::UNIX_EPOCH, false);
    let mut whole_own: u64 = 0;
    let mut whole_linked: HashMap<(u64, u64), (u64, u64, u64)> = HashMap::new();
    let mut whole_unread = false;
    for name in names {
        let real_child = real.join(&name);
        match stat_entry(lane, &real_child, measure_sizes) {
            Ok(stat) => roots.push((dir.join(&name), real_child, stat)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                unread = true;
                whole_unread = true;
            }
        }
        paths.push(dir.join(&name));
    }
    let mut stamp = sha2::Sha256::default();
    let mut measured = Vec::new();
    // Iterate roots in reverse order to preserve the exact LIFO stack traversal order for `stamp`.
    for (leaf_path, root_real, root_stat) in roots.into_iter().rev() {
        let root_stamp = root_stat.size_stamp;
        let mut leaf_own: u64 = 0;
        let mut leaf_linked: HashMap<(u64, u64), (u64, u64, u64)> = HashMap::new();
        let mut leaf_unread = false;
        let mut due = vec![(root_real, root_stat)];
        while let Some((path, stat)) = due.pop() {
            mixdog_rt::job_progress();
            let at = stat.changed;
            let below = path.strip_prefix(&real).unwrap_or(&path).to_string_lossy();
            sha2::Digest::update(&mut stamp, format!("{below}|{}|{}\n", mixdog_rt::time::epoch_ms(at), if stat.is_file { stat.len } else { 0 }));
            changed = changed.max(at);
            if measure_sizes
                && stat.is_file
                && let Some((bytes, link_count, id)) = stat.facts
            {
                let (own, linked) = if whole.is_some() { (&mut whole_own, &mut whole_linked) } else { (&mut leaf_own, &mut leaf_linked) };
                if link_count < 2 {
                    *own += bytes;
                } else {
                    linked.entry(id).or_insert((bytes, link_count, 0)).2 += 1;
                }
            }
            if stat.is_dir {
                // Asked of each itself: what a Windows folder tells of its entries lags behind them.
                let look = |entry: std::io::Result<mixdog_fsio::DirEntry>| {
                    let path = entry?.path();
                    stat_entry(lane, &path, measure_sizes).map(|stat| (path, stat))
                };
                let held = mixdog_fsio::read_dir(lane, &path).and_then(|listed| listed.map(look).collect::<std::io::Result<Vec<_>>>());
                match held {
                    Ok(mut held) => {
                        held.sort_by(|(a, _), (b, _)| a.cmp(b));
                        due.append(&mut held);
                    }
                    Err(_) => {
                        unread = true;
                        leaf_unread = true;
                        whole_unread = true;
                    }
                }
            }
        }
        if let Some(at_ms) = measure_at
            && whole.is_none()
            && !leaf_unread
        {
            measured.push(crate::storage::sizes::make_measured(leaf_path, crate::storage::sizes::finish_size(leaf_own, leaf_linked, false), root_stamp, at_ms));
        }
    }
    if let (Some(at_ms), Some((whole_path, whole_stamp))) = (measure_at, whole)
        && !whole_unread
    {
        measured.push(crate::storage::sizes::make_measured(
            whole_path.to_path_buf(),
            crate::storage::sizes::finish_size(whole_own, whole_linked, false),
            whole_stamp,
            at_ms,
        ));
    }
    let stamp = sha2::Digest::finalize(stamp).iter().map(|byte| format!("{byte:02x}")).collect();
    (!paths.is_empty()).then_some(Looked { paths, stamp, changed, unread, measured })
}

/// The names in `dir`, none where it is not there; `None` when they cannot be read.
fn names_in(lane: &InLane<MaintenanceIo>, dir: &Path) -> Option<Vec<OsString>> {
    match mixdog_fsio::read_dir(lane, dir) {
        Ok(listed) => listed.map(|entry| Some(entry.ok()?.file_name())).collect(),
        Err(error) => (error.kind() == std::io::ErrorKind::NotFound).then(Vec::new),
    }
}

/// The parts of the scratch folder `name`, `session` being the one it is known to belong to. None of a folder reached
/// through a link.
fn parts_inner(
    lane: &InLane<MaintenanceIo>,
    data: &Path,
    name: &str,
    session: Option<&str>,
    measure_at: Option<u64>,
) -> Vec<(Scratch, Vec<crate::storage::sizes::Measured>)> {
    let folder = data.join("scratch").join(name);
    if is_linked(lane, data, &folder) || !mixdog_fsio::is_dir(lane, &folder) {
        return Vec::new();
    }
    let told = |part, found: Option<Looked>| {
        let Looked { paths, stamp, changed, unread, measured } = found?;
        Some((Scratch { folder: name.to_owned(), part, session: session.map(str::to_owned), paths, stamp, changed, unread }, measured))
    };
    let unseen =
        |dir: &Path| Looked { paths: vec![dir.to_path_buf()], stamp: String::new(), changed: SystemTime::UNIX_EPOCH, unread: true, measured: Vec::new() };
    let all = names_in(lane, &folder);
    if session.is_none() {
        let part = if crate::sweep_store::ScratchReaper::is_session_folder(name) { ScratchPart::Orphan } else { ScratchPart::Unnamed };
        let folder_meta = mixdog_fsio::symlink_metadata(lane, &folder).ok();
        let own = folder_meta.as_ref().map_or(SystemTime::UNIX_EPOCH, changed_at);
        let folder_stamp = folder_meta.as_ref().map(crate::storage::sizes::stamp_of);
        let whole_target = measure_at.zip(folder_stamp);
        let held = match &all {
            Some(all) => part_of(lane, &folder, all, measure_at, whole_target.map(|(_, stamp)| (folder.as_path(), stamp))).unwrap_or_else(|| {
                let measured = whole_target
                    .map(|(at, stamp)| vec![crate::storage::sizes::make_measured(folder.clone(), crate::storage::sizes::Size::default(), stamp, at)])
                    .unwrap_or_default();
                Looked { unread: false, measured, ..unseen(&folder) }
            }),
            None => unseen(&folder),
        };
        return told(part, Some(Looked { paths: vec![folder.clone()], changed: held.changed.max(own), ..held })).into_iter().collect();
    }
    let temp = CommandTemp::of(lane, &folder);
    let own: Vec<OsString> = temp.iter().flat_map(|temp| [temp.dir(), temp.taken_out()]).filter_map(|dir| dir.file_name().map(OsString::from)).collect();
    let beside = all.map(|all| {
        let mine = |name: &OsString| own.contains(name) || name.to_string_lossy().starts_with(mixdog_tools::exec::TEMP_RECORD);
        all.into_iter().filter(|name| !mine(name)).collect::<Vec<_>>()
    });
    let beside = beside.map_or_else(|| Some(unseen(&folder)), |beside| part_of(lane, &folder, &beside, measure_at, None));
    let temp = temp.filter(|temp| !is_linked(lane, data, &temp.dir()));
    let in_temp = temp
        .and_then(|temp| names_in(lane, &temp.dir()).map_or_else(|| Some(unseen(&temp.dir())), |names| part_of(lane, &temp.dir(), &names, measure_at, None)));
    [told(ScratchPart::Temp, in_temp), told(ScratchPart::SetAside, beside)].into_iter().flatten().collect()
}

fn parts(lane: &InLane<MaintenanceIo>, data: &Path, name: &str, session: Option<&str>) -> Vec<Scratch> {
    parts_inner(lane, data, name, session, None).into_iter().map(|(scratch, _)| scratch).collect()
}

impl TempSweeper {
    async fn sessions_by_folder(&self) -> Result<HashMap<String, String>, String> {
        let folder = |id: &String| Some(session_scratch_dir(&self.data_dir, id)?.file_name()?.to_string_lossy().into_owned());
        Ok(self.sessions.known_ids().await?.into_iter().filter_map(|id| folder(&id).map(|name| (name, id))).collect())
    }

    /// What `<data>/scratch` holds, part by part; `None` when whose it is cannot be told now.
    pub async fn scratch(&self, cancel: &CancellationToken) -> Option<Vec<Scratch>> {
        Some(self.scratch_parts(None, cancel).await?.into_iter().map(|(scratch, _)| scratch).collect())
    }

    /// [`Self::scratch`], with the hardlink-safe [`crate::storage::sizes::Measured`] entries of each part taken in the same pass, so
    /// the storage survey avoids walking `<data>/scratch` a second time.
    pub async fn scratch_measured(&self, cancel: &CancellationToken) -> Option<Vec<(Scratch, Vec<crate::storage::sizes::Measured>)>> {
        self.scratch_parts(Some(crate::storage::millis(mixdog_rt::wall_clock!())), cancel).await
    }

    async fn scratch_parts(&self, measure_at: Option<u64>, cancel: &CancellationToken) -> Option<Vec<(Scratch, Vec<crate::storage::sizes::Measured>)>> {
        let data = self.data_dir.clone();
        let names = move |lane: &InLane<MaintenanceIo>| names_in(lane, &data.join("scratch"));
        let names = on_lane(self.lane, cancel, names).await.ok()??;
        // Asked after the folders were listed ([`known_ids`]).
        let owners = self.sessions_by_folder().await.ok()?;
        let mut found = Vec::new();
        // A job for each: other maintenance gets its turn between two.
        for name in names {
            let (data, name) = (self.data_dir.clone(), name.to_string_lossy().into_owned());
            let owner = owners.get(&name).cloned();
            found.extend(on_lane(self.lane, cancel, move |lane| parts_inner(lane, &data, &name, owner.as_deref(), measure_at)).await.ok()?);
        }
        Some(found)
    }

    /// Why `scratch` cannot be cleared now, and whether a sweep would clear it by itself once it is old enough.
    pub async fn judge(&self, scratch: &Scratch) -> Result<bool, ClearRefusal> {
        if scratch.unread {
            return Err(ClearRefusal::Unknown);
        }
        let id = match (scratch.part, &scratch.session) {
            (ScratchPart::Unnamed, _) => return Err(ClearRefusal::Kept),
            (ScratchPart::Orphan, _) | (_, None) => return Ok(true),
            (_, Some(id)) => id,
        };
        if self.sessions.in_use(id).await {
            return Err(ClearRefusal::Running);
        }
        match self.sessions.standing(id).await {
            Err(_) => Err(ClearRefusal::Unknown),
            Ok(Standing::Agent { heard: false }) => Err(ClearRefusal::Unread),
            Ok(Standing::Agent { .. }) => Ok(scratch.part == ScratchPart::Temp),
            Ok(Standing::Conversation) => {
                let rested = mixdog_rt::wall_clock!().duration_since(scratch.changed).unwrap_or_default() >= STANDING.quota_rest;
                Ok(scratch.part == ScratchPart::Temp && rested)
            }
        }
    }

    /// Clears `part` of the scratch folder `folder` while it is as `stamp` says and nothing may use it; the bytes that went are
    /// added to `freed`, those of a clearing cut short too. A folder that is gone is cleared.
    pub async fn clear(
        &self,
        folder: &str,
        part: ScratchPart,
        stamp: impl Fn(&Scratch) -> bool,
        cancel: &CancellationToken,
        freed: &Arc<AtomicU64>,
    ) -> Result<(), ClearRefusal> {
        let _one = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(ClearRefusal::Cancelled),
            one = self.sweeping.lock() => one,
        };
        let session = self.sessions_by_folder().await.map_err(|_| ClearRefusal::Unknown)?.remove(folder);
        // The watch comes before every question: what runs or ends after an answer is seen by it.
        let watch = session.as_ref().map(|id| self.sessions.watch(id));
        let Some(found) = self.look(folder, part, session.clone(), cancel).await? else { return Ok(()) };
        if !stamp(&found) {
            return Err(ClearRefusal::Changed);
        }
        self.judge(&found).await?;
        let pass = Pass { freed: freed.clone(), ..Pass::new(STANDING, cancel) };
        let names = found.paths.iter().filter_map(|path| path.file_name().map(OsString::from)).collect();
        let cleared = match (part, session, watch) {
            (ScratchPart::Orphan, ..) => {
                // Looking took a while: a session may have come that the folder is.
                if self.sessions_by_folder().await.map_err(|_| ClearRefusal::Unknown)?.contains_key(folder) {
                    return Err(ClearRefusal::Changed);
                }
                self.remove_orphan(folder, pass).await
            }
            (ScratchPart::Temp, Some(id), Some(watch)) => self.free(&id, &self.data_dir.join("scratch").join(folder), watch, names, &pass).await,
            (ScratchPart::SetAside, Some(_), Some(watch)) => self.free_aside(folder, names, watch, &pass).await,
            _ => return Err(ClearRefusal::Kept),
        };
        let paths = found.paths;
        let is_left = move |lane: &InLane<MaintenanceIo>| paths.iter().any(|path| !crate::storage::conversations::is_gone(lane, path));
        if !on_lane(self.lane, &CancellationToken::new(), is_left).await.unwrap_or(true) {
            Ok(())
        } else if cancel.is_cancelled() {
            Err(ClearRefusal::Cancelled)
        } else {
            Err(cleared.err().unwrap_or(ClearRefusal::Held))
        }
    }

    async fn look(&self, folder: &str, part: ScratchPart, session: Option<String>, cancel: &CancellationToken) -> Result<Option<Scratch>, ClearRefusal> {
        let (data, name, ownership) = (self.data_dir.clone(), folder.to_owned(), self.ownership.clone());
        let look = move |lane: &InLane<MaintenanceIo>| {
            if ownership.revalidate().is_err() {
                return Err(ClearRefusal::Unknown);
            }
            let parts = parts(lane, &data, &name, session.as_deref());
            // A session took the folder up again, or is gone.
            if !parts.is_empty() && (part == ScratchPart::Orphan) != session.is_none() {
                return Err(ClearRefusal::Changed);
            }
            Ok(parts.into_iter().find(|found| found.part == part))
        };
        on_lane(self.lane, cancel, look).await.map_err(|_| ClearRefusal::Unknown)?
    }

    async fn remove_orphan(&self, folder: &str, pass: Pass) -> Result<(), ClearRefusal> {
        let (data, cancel, ownership) = (self.data_dir.clone(), pass.cancel.clone(), self.ownership.clone());
        let dir = data.join("scratch").join(folder);
        let job = move |lane: &InLane<MaintenanceIo>| {
            let last = Last { unused: true, unchanged: true, allowed: true };
            if !remove_folder(lane, &data, &dir, last, &pass.cancel, &pass.freed) && ownership.revalidate().is_err() {
                return Err(ClearRefusal::Unknown);
            }
            Ok(())
        };
        on_lane(self.lane, &cancel, job).await.unwrap_or(Err(ClearRefusal::Unknown))
    }

    /// [`Self::free`] of what lies beside TEMP.
    async fn free_aside(&self, folder: &str, names: Vec<OsString>, watch: Arc<dyn UnusedTemp>, pass: &Pass) -> Result<(), ClearRefusal> {
        let (data, dir, ownership, pass) = (self.data_dir.clone(), self.data_dir.join("scratch").join(folder), self.ownership.clone(), pass.clone());
        let cancel = pass.cancel.clone();
        let job = move |lane: &InLane<MaintenanceIo>| {
            if ownership.revalidate().is_err() {
                return Err(ClearRefusal::Unknown);
            }
            let Some(temp) = CommandTemp::ensure(lane, &dir) else { return Err(ClearRefusal::Unknown) };
            if !watch.while_unused(&mut || take_out(lane, &data, &dir, &temp.taken_out(), &names)) {
                return Err(ClearRefusal::Running);
            }
            remove_taken_out(lane, &data, &temp, &pass);
            Ok(())
        };
        on_lane(self.lane, &cancel, job).await.unwrap_or(Err(ClearRefusal::Unknown))
    }
}
