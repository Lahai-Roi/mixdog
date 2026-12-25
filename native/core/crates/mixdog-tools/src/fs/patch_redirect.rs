//! Patch target redirection, Node's `read-redirects.mjs`: a header path that no longer exists is
//! re-pointed at the unique relocated file, so a patch written against a moved file still lands on
//! it. A hallucinated absolute prefix is peeled first (`findBySuffixStrip`), then the file's
//! basename is looked for under the patch root (`findFileByBasename`, one hit only).

use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

use mixdog_core_api::domain::common::AbsPath;
use mixdog_core_api::domain::fs::EntryKind;
use mixdog_core_api::domain::tool::ToolContext;
use mixdog_core_api::domain::tool::ToolError;
use unicode_normalization::UnicodeNormalization;

use super::common::*;
use super::patch_hunk::Kind;
use super::patch_hunk::Section;

/// How long the basename scan may run (`BASENAME_SCAN_DEADLINE_MS`); hits found by then still count.
const BASENAME_SCAN_DEADLINE: Duration = Duration::from_millis(750);
/// Directories the scan reads at most (`maxDirs`).
const BASENAME_SCAN_MAX_DIRS: usize = 6000;
/// Segments peeled off a requested path at most (`findBySuffixStrip`'s `maxIterations`).
const SUFFIX_STRIP_MAX: usize = 12;
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "vendor",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".idea",
    ".vscode",
];

fn key(path: &Path) -> String {
    mixdog_scm::locks::path_key(path)
}

/// `path.relative(base, full)` when `full` lies inside `base` (the root itself gives an empty path).
pub(super) fn relative_inside(base: &Path, full: &Path) -> Option<PathBuf> {
    let (mut b, mut f) = (base.components(), full.components());
    loop {
        match (b.next(), f.next()) {
            (None, rest) => return Some(rest.into_iter().chain(f).collect()),
            (Some(x), Some(y)) if key(Path::new(x.as_os_str())) == key(Path::new(y.as_os_str())) => {}
            _ => return None,
        }
    }
}

/// Node `patchHeaderPathForResolved`: the header spelling of a resolved path. A folder of the base named `~` is spelled so that
/// it is not read as the home folder.
fn header_path(base: &Path, full: &Path) -> String {
    match relative_inside(base, full) {
        Some(rel) if !rel.as_os_str().is_empty() => {
            let rel = fwd(&rel);
            if super::read_paths::from_home(&rel) { format!("./{rel}") } else { rel }
        }
        _ => full.to_string_lossy().into_owned(),
    }
}

/// `path` once it is admitted as a path inside the patch root `base`; a candidate the guard refuses is not one.
async fn admitted(ctx: &ToolContext, base: &AbsPath, path: &Path) -> Option<AbsPath> {
    admit(ctx, base, &path.to_string_lossy(), Access::Write).await.ok()?.ok()
}

async fn is_file(ctx: &ToolContext, base: &AbsPath, path: &Path) -> Option<AbsPath> {
    let abs = admitted(ctx, base, path).await?;
    let stat = ctx.files.stat(ctx.io.interactive, abs.clone()).await.ok()?;
    (stat.kind == EntryKind::File).then_some(abs)
}

/// `findBySuffixStrip`: peels leading segments off the requested path and stats the tail under the
/// root, in its other Unicode form too; a tail of fewer than two segments never counts.
async fn suffix_strip(ctx: &ToolContext, base: &AbsPath, requested: &Path) -> Option<PathBuf> {
    let text = fwd(requested);
    let segments: Vec<&str> = text
        .split('/')
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !(s.len() == 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':'))
        .collect();
    let iterations = segments.len().saturating_sub(1).min(SUFFIX_STRIP_MAX);
    for i in 0..iterations {
        let tail = &segments[i..];
        if tail.len() < 2 {
            break;
        }
        let candidate = tail.iter().fold(base.as_path().to_path_buf(), |acc, part| acc.join(part));
        let Some(abs) = admitted(ctx, base, &candidate).await else { continue };
        let found = match ctx.files.stat(ctx.io.interactive, abs.clone()).await {
            Ok(stat) => Some((abs, stat)),
            Err(_) => existing_form(ctx, "apply_patch", base, &abs.as_path().to_string_lossy(), Access::Write).await.ok().flatten(),
        };
        if let Some((abs, stat)) = found
            && matches!(stat.kind, EntryKind::File | EntryKind::Dir)
        {
            return Some(abs.as_path().to_path_buf());
        }
    }
    None
}

/// `findFileByBasename` with `limit: 2`: a breadth-first scan, shallow hits first, of at most
/// 6000 directories within 750 ms, skipping hidden and vendor directories. A name is the same in
/// any case and either Unicode form. What was found when it stops still counts.
#[allow(clippy::result_large_err, reason = "preserve the canonical ToolError/FsError payload and exact filesystem-tool error contract without API boxing")]
async fn basename_hits(ctx: &ToolContext, base: &AbsPath, requested: &Path) -> Result<Vec<PathBuf>, ToolError> {
    let fold = |name: &std::ffi::OsStr| name.to_string_lossy().nfc().collect::<String>().to_lowercase();
    let Some(target) = requested.file_name().map(fold) else { return Ok(Vec::new()) };
    let stop = std::time::Instant::now() + BASENAME_SCAN_DEADLINE;
    let mut queue = std::collections::VecDeque::from([base.clone()]);
    let mut hits: Vec<PathBuf> = Vec::new();
    let mut scanned = 0usize;
    while hits.len() < 2 && scanned < BASENAME_SCAN_MAX_DIRS {
        let Some(dir) = queue.pop_front() else { break };
        if ctx.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if std::time::Instant::now() >= stop {
            break;
        }
        scanned += 1;
        if !followable(ctx, &dir).await {
            continue;
        }
        let Ok(entries) = ctx.files.list_dir(ctx.io.interactive, dir).await else { continue };
        for entry in entries {
            let path = entry.path.as_path();
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            match entry.kind {
                EntryKind::Dir => {
                    if !(name.starts_with('.') || SKIP_DIRS.contains(&name.as_str())) {
                        queue.push_back(entry.path.clone());
                    }
                }
                EntryKind::File if path.file_name().map(fold).as_ref() == Some(&target) && path != requested => {
                    hits.push(path.to_path_buf());
                    if hits.len() >= 2 {
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    Ok(hits)
}
/// `uniqueExistingPatchTarget`: the one existing file the missing `requested` path most likely
/// meant. Only a path inside the patch root is ever relocated.
#[allow(clippy::result_large_err, reason = "preserve the canonical ToolError/FsError payload and exact filesystem-tool error contract without API boxing")]
async fn unique_existing_target(ctx: &ToolContext, base: &AbsPath, requested: &AbsPath) -> Result<Option<AbsPath>, ToolError> {
    if relative_inside(base.as_path(), requested.as_path()).is_none() {
        return Ok(None);
    }
    if let Some(path) = suffix_strip(ctx, base, requested.as_path()).await
        && let Some(found) = is_file(ctx, base, &path).await
    {
        return Ok(Some(found));
    }
    let hits = basename_hits(ctx, base, requested.as_path()).await?;
    match hits.as_slice() {
        [only] => Ok(is_file(ctx, base, only).await),
        _ => Ok(None),
    }
}

/// The header spelling of the file meant by `named`, resolved to `requested`, when that path is missing: the one in the
/// name's other Unicode form, else its one relocated twin; `None` when it exists or no twin is found.
#[allow(clippy::result_large_err, reason = "preserve the canonical ToolError/FsError payload and exact filesystem-tool error contract without API boxing")]
pub(super) async fn relocated_header(ctx: &ToolContext, base: &AbsPath, named: &str, requested: &AbsPath) -> Result<Option<String>, ToolError> {
    admit(ctx, base, &requested.as_path().to_string_lossy(), Access::Write).await?.map_err(|text| crate::orch::util::refused("write-path-guard", text))?;
    if ctx.files.stat(ctx.io.interactive, requested.clone()).await.is_ok() {
        return Ok(None);
    }
    let found = match existing_form(ctx, "apply_patch", base, named, Access::Write).await? {
        Some((found, _)) => Some(found),
        None => unique_existing_target(ctx, base, requested).await?,
    };
    let Some(found) = found else { return Ok(None) };
    Ok((key(found.as_path()) != key(requested.as_path())).then(|| header_path(base.as_path(), found.as_path())))
}

/// Node `rewriteV4AReadRedirects`: every non-Add section whose file is missing and has one
/// relocated twin is rewritten to the twin's path.
#[allow(clippy::result_large_err, reason = "preserve the canonical ToolError/FsError payload and exact filesystem-tool error contract without API boxing")]
pub(super) async fn redirect_sections(ctx: &ToolContext, base: &AbsPath, sections: Vec<Section>) -> Result<Vec<Section>, ToolError> {
    let mut out = Vec::with_capacity(sections.len());
    for mut section in sections {
        if section.kind != Kind::Add && !section.path.is_empty() {
            let requested = resolve_path(base, &section.path)?;
            if let Some(header) = relocated_header(ctx, base, &section.path, &requested).await? {
                section.path = header;
            }
        }
        out.push(section);
    }
    Ok(out)
}
