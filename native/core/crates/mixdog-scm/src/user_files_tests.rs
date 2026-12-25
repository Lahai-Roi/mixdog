//! The user's files under the pane's git actions: names git could read as a pattern, content that is not UTF-8, long
//! selections, renames by letter case, a project below the work tree's top, and sign-ins nobody can answer.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "tests build their fixture repositories and run git on the test thread")]

use std::path::Path;
use std::path::PathBuf;

use mixdog_core_api::CoreRequest;
use mixdog_core_api::DomainService;
use mixdog_core_api::call::CallContext;
use mixdog_core_api::ids::ConnectionId;
use mixdog_core_api::ids::Method;
use mixdog_protocol::Origin;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::engine::Repo;
use crate::golden_tests::append_config;
use crate::golden_tests::copy_tree;
use crate::golden_tests::empty_repo_template;
use crate::golden_tests::engine_scratch;
use crate::golden_tests::git;
use crate::golden_tests::real_tempdir;
use crate::review_dispatch_tests::service_over;
use crate::testing::TestProcesses;

/// `한글` in CP949, and `메모` in UTF-16LE behind its byte order mark.
const CP949: &[u8] = b"\xc7\xd1\xb1\xdb";
const UTF16: &[u8] = b"\xff\xfe\x54\xba\xa8\xba\r\0\n\0";

fn empty_repo() -> (tempfile::TempDir, PathBuf) {
    let dir = real_tempdir();
    let repo = dir.path().join("작업 폴더");
    copy_tree(&empty_repo_template().join("repo"), &repo);
    append_config(&repo, "[user]\n\tname = Test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\tquotePath = false\n");
    (dir, repo)
}

async fn open(cwd: &Path) -> Repo {
    let scm = crate::engine::Scm::new(TestProcesses::shared(), mixdog_rt::testing::tokens().maintenance_io, engine_scratch());
    scm.open(cwd, &CancellationToken::new()).await.unwrap()
}

fn commit_all(repo: &Path) {
    git(repo, &["add", "-A"]);
    git(repo, &["commit", "-q", "-m", "base"]);
}

fn status(repo: &Path) -> Vec<String> {
    let listing = git_bytes(repo, &["status", "--porcelain", "-z", "--untracked-files=all"]);
    String::from_utf8(listing).unwrap().split_terminator('\0').map(str::to_owned).collect()
}

fn git_bytes(repo: &Path, args: &[&str]) -> Vec<u8> {
    let out = crate::git_launch::std_command().args(args).current_dir(repo).output().unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    out.stdout
}

fn show_bytes(repo: &Path, spec: &str) -> Vec<u8> {
    git_bytes(repo, &["cat-file", "blob", spec])
}

#[tokio::test]
async fn ignoring_a_file_keeps_every_byte_of_a_gitignore_in_another_encoding() {
    let cp949 = [b"# ", CP949, b"\r\nold/\r\n*.log"].concat();
    for before in [cp949.as_slice(), UTF16] {
        let (_dir, repo) = empty_repo();
        std::fs::write(repo.join(".gitignore"), before).unwrap();
        std::fs::write(repo.join("비밀 [1].txt"), "x").unwrap();
        let open = open(&repo).await;
        open.ignore("비밀 [1].txt", "file").await.unwrap();
        let after = std::fs::read(repo.join(".gitignore")).unwrap();
        assert!(after.starts_with(before), "{after:?}");
        assert_eq!(status(&repo), ["?? .gitignore"], "the file is ignored now");
        open.ignore("비밀 [1].txt", "file").await.unwrap();
        assert_eq!(std::fs::read(repo.join(".gitignore")).unwrap(), after, "a line that is there is not added again");
    }
    let (_dir, repo) = empty_repo();
    std::fs::create_dir(repo.join(".gitignore")).unwrap();
    assert!(open(&repo).await.ignore("a.txt", "file").await.is_err(), "a file that cannot be read is no empty one");
}

#[tokio::test]
async fn stage_unstage_and_discard_touch_the_named_file_only() {
    let (_dir, repo) = empty_repo();
    let (picked, neighbour) = ("문서 함/보고서[1].txt", "문서 함/보고서1.txt");
    std::fs::create_dir(repo.join("문서 함")).unwrap();
    let both = |text: &str| [picked, neighbour].iter().for_each(|name| std::fs::write(repo.join(name), text).unwrap());
    let read = |name: &str| std::fs::read_to_string(repo.join(name)).unwrap();
    let one = [picked.to_owned()];

    // No commit yet: unstage and discard go through `rm --cached` and `clean`.
    both("base\n");
    let open = open(&repo).await;
    git(&repo, &["add", "-A"]);
    open.unstage(&one).await.unwrap();
    assert_eq!(status(&repo), [format!("A  {neighbour}"), format!("?? {picked}")]);
    git(&repo, &["add", "-A"]);
    open.revert_file(picked, false, "all").await.unwrap();
    assert_eq!(status(&repo), [format!("A  {neighbour}")]);

    both("base\n");
    commit_all(&repo);
    both("edited\n");
    open.stage(&one).await.unwrap();
    assert_eq!(status(&repo), [format!(" M {neighbour}"), format!("M  {picked}")]);
    git(&repo, &["add", "-A"]);
    open.unstage(&one).await.unwrap();
    assert_eq!(status(&repo), [format!("M  {neighbour}"), format!(" M {picked}")]);
    git(&repo, &["reset", "-q"]);
    for mode in ["worktree", "all"] {
        both("edited\n");
        open.revert_file(picked, false, mode).await.unwrap();
        assert_eq!((read(picked).as_str(), read(neighbour).as_str()), ("base\n", "edited\n"), "{mode}");
    }
    git(&repo, &["checkout", "-q", "."]);
    for name in ["초안[1].txt", "초안1.txt"] {
        std::fs::write(repo.join(name), "draft").unwrap();
    }
    open.revert_file("초안[1].txt", true, "all").await.unwrap();
    assert_eq!(status(&repo), ["?? 초안1.txt"]);
}

#[tokio::test]
async fn a_diff_shows_the_named_file_only_from_any_folder_of_the_work_tree() {
    let (_dir, repo) = empty_repo();
    std::fs::create_dir(repo.join("하위 폴더")).unwrap();
    let names = ["하위 폴더/a[1].txt", "하위 폴더/a1.txt"];
    let write = |text: &str| names.iter().for_each(|name| std::fs::write(repo.join(name), text).unwrap());
    write("old\n");
    commit_all(&repo);
    write("new\n");
    let below = repo.join("하위 폴더");
    let (open, cancel) = (open(&below).await, CancellationToken::new());
    let scm = &open.scm;
    let one_file = |patch: &str| {
        assert!(patch.contains("+new"), "{patch}");
        assert!(!patch.contains("a1.txt"), "{patch}");
    };
    one_file(scm.git_diff(&below, &cancel, names[0], false, true, false).await.unwrap().as_str().unwrap());
    one_file(&crate::phone_review::git_review_diff(&scm.git, &cancel, &below, names[0], false, "uncommitted").await.unwrap());
    std::fs::write(repo.join("새 파일.txt"), "new\n").unwrap();
    let context = scm.git_request_context(&below, &cancel, &[names[0].to_owned(), "새 파일.txt".into()], "").await.unwrap();
    one_file(context["files"][0]["patch"].as_str().unwrap());
    one_file(context["files"][1]["patch"].as_str().unwrap());
    commit_all(&repo);
    one_file(scm.git_show_diff(&below, &cancel, &git(&repo, &["rev-parse", "HEAD"]), names[0]).await.unwrap().as_str().unwrap());
}

/// The names alone are longer than a Windows command line (32,767 characters).
#[tokio::test]
async fn several_hundred_long_names_are_staged_unstaged_and_committed_byte_for_byte() {
    let (_dir, repo) = empty_repo();
    std::fs::write(repo.join("그대로.txt"), "stays\n").unwrap();
    commit_all(&repo);
    // Linux allows 255 bytes for one name, so the length is spread over a folder and a file.
    let folder = "보고서".repeat(20);
    std::fs::create_dir(repo.join(&folder)).unwrap();
    let paths: Vec<String> = (0..300).map(|n| format!("{folder}/[{n}] {}.txt", "가나다".repeat(18))).collect();
    let body = |n: usize| [if n.is_multiple_of(2) { CP949 } else { UTF16 }, n.to_string().as_bytes()].concat();
    for (n, path) in paths.iter().enumerate() {
        std::fs::write(repo.join(path), body(n)).unwrap();
    }
    std::fs::write(repo.join("그대로.txt"), "edited, not picked\n").unwrap();
    let open = open(&repo).await;
    open.stage(&paths).await.unwrap();
    assert_eq!(status(&repo).iter().filter(|row| row.starts_with("A ")).count(), 300);
    // One name git does not know must not cost the others.
    let with_unknown = [&paths[..], &["없는 파일.txt".to_owned()]].concat();
    open.unstage(&with_unknown).await.unwrap();
    assert_eq!(status(&repo).iter().filter(|row| row.starts_with("??")).count(), 300);
    open.commit_paths("many", &paths).await.unwrap();
    assert_eq!(status(&repo), [" M 그대로.txt"]);
    for n in [0, 1, 299] {
        assert_eq!(show_bytes(&repo, &format!("HEAD:{}", paths[n])), body(n));
    }
}

#[tokio::test]
async fn a_rename_by_letter_case_alone_is_committed() {
    let (_dir, repo) = empty_repo();
    std::fs::create_dir(repo.join("Docs")).unwrap();
    for name in ["Readme.md", "Other.txt", "Docs/a.md", "Docs/b.md"] {
        std::fs::write(repo.join(name), "one\ntwo\nthree\n").unwrap();
    }
    commit_all(&repo);
    let open = open(&repo).await;
    let head = || git(&repo, &["ls-tree", "-r", "--name-only", "HEAD"]).replace("\r\n", "\n");
    git(&repo, &["mv", "Readme.md", "README.md"]);
    std::fs::write(repo.join("Other.txt"), "not picked\n").unwrap();
    open.commit_paths("case", &["README.md".into()]).await.unwrap();
    assert_eq!(head(), "Docs/a.md\nDocs/b.md\nOther.txt\nREADME.md");
    assert_eq!(status(&repo), [" M Other.txt"]);

    if !cfg!(any(windows, target_os = "macos")) {
        // Two names are two files there: the deletion is a row of its own, to be picked or not.
        return;
    }
    // Rewritten too, so git lists a deletion and an addition; and a folder, every file of it.
    git(&repo, &["mv", "README.md", "ReadMe.md"]);
    std::fs::write(repo.join("ReadMe.md"), "all new\n").unwrap();
    git(&repo, &["add", "ReadMe.md"]);
    git(&repo, &["mv", "Docs", "docs-moving"]);
    git(&repo, &["mv", "docs-moving", "docs"]);
    open.commit_paths("case again", &["ReadMe.md".into(), "docs/a.md".into(), "docs/b.md".into()]).await.unwrap();
    assert_eq!(head(), "Other.txt\nReadMe.md\ndocs/a.md\ndocs/b.md");
    assert_eq!(status(&repo), [" M Other.txt"]);

    // A folder with one of its files picked: that one moves, the other stays a rename to commit.
    git(&repo, &["mv", "docs", "docs-moving"]);
    git(&repo, &["mv", "docs-moving", "DOCS"]);
    open.commit_paths("one of the folder", &["DOCS/a.md".into()]).await.unwrap();
    assert_eq!(head(), "DOCS/a.md\nOther.txt\nReadMe.md\ndocs/b.md");
    assert_eq!(status(&repo), ["R  DOCS/b.md", "docs/b.md", " M Other.txt"]);
    open.commit_paths("the rest", &["DOCS/b.md".into()]).await.unwrap();
    assert_eq!(head(), "DOCS/a.md\nDOCS/b.md\nOther.txt\nReadMe.md");

    // A new file goes where the folder's new name is, committed before the renamed files are.
    git(&repo, &["mv", "DOCS", "docs-moving"]);
    git(&repo, &["mv", "docs-moving", "docs"]);
    std::fs::write(repo.join("docs/new.md"), "new\n").unwrap();
    open.commit_paths("a new one", &["docs/new.md".into()]).await.unwrap();
    assert_eq!(head(), "DOCS/a.md\nDOCS/b.md\nOther.txt\nReadMe.md\ndocs/new.md");
}

/// The pane discards a rename's old name, then its new one: with letter case alone between them both are one file here.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test]
async fn discarding_a_rename_by_letter_case_brings_the_file_back() {
    for edited in [false, true] {
        for with_old_name in [true, false] {
            let (_dir, repo) = empty_repo();
            std::fs::create_dir(repo.join("Docs")).unwrap();
            let names = ["Readme.md", "Docs/가 [1].md", "Docs/b.md"];
            for name in names {
                std::fs::write(repo.join(name), name).unwrap();
            }
            commit_all(&repo);
            for (from, to) in [("Readme.md", "README.md"), ("Docs", "moving"), ("moving", "docs")] {
                git(&repo, &["mv", from, to]);
            }
            let renamed = ["README.md", "docs/가 [1].md", "docs/b.md"];
            if edited {
                std::fs::write(repo.join(renamed[0]), "staged").unwrap();
                git(&repo, &["add", "-A"]);
                std::fs::write(repo.join(renamed[0]), "on disk").unwrap();
            }
            let open = open(&repo).await;
            for (old, new) in names.iter().zip(renamed) {
                if with_old_name {
                    open.revert_file(old, false, "all").await.unwrap();
                }
                open.revert_file(new, false, "all").await.unwrap();
            }
            for name in names {
                assert_eq!(std::fs::read_to_string(repo.join(name)).unwrap(), name, "edited {edited}, old name {with_old_name}");
            }
            assert_eq!(status(&repo), [""; 0], "edited {edited}, old name {with_old_name}");
        }
    }
}

#[tokio::test]
async fn a_name_that_starts_with_a_dash_is_committed() {
    let (_dir, repo) = empty_repo();
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    commit_all(&repo);
    std::fs::write(repo.join("--force [1].txt"), "x\n").unwrap();
    std::fs::write(repo.join("a.txt"), "not picked\n").unwrap();
    open(&repo).await.commit_paths("dash", &["--force [1].txt".into()]).await.unwrap();
    assert_eq!(status(&repo), [" M a.txt"]);
    assert_eq!(show_bytes(&repo, "HEAD:--force [1].txt"), b"x\n");
}

/// The hunks the pane cuts out of the text it was given (`splitGitPatchHunks`).
fn pane_hunks(patch: &str) -> Vec<String> {
    let patch = patch.replace("\r\n", "\n");
    let starts: Vec<usize> = patch.match_indices("\n@@ ").map(|(at, _)| at + 1).collect();
    let ends = starts.iter().skip(1).copied().chain([patch.len()]);
    starts.iter().zip(ends).map(|(start, end)| format!("{}{}", &patch[..starts[0]], &patch[*start..end])).collect()
}

#[tokio::test]
async fn a_staged_hunk_holds_the_bytes_of_the_file() {
    let (_dir, repo) = empty_repo();
    let (name, twin) = ("보고서 [1].txt", "보고서 1.txt");
    let text = |first: &[u8], last: &[u8]| {
        let filler = (0..20).map(|n| [CP949, format!(" {n}\r\n").as_bytes()].concat()).collect::<Vec<_>>().concat();
        [first, b"\r\n", &filler, last, b"\r\n"].concat()
    };
    let edited = [CP949, b" new"].concat();
    for file in [name, twin] {
        std::fs::write(repo.join(file), text(b"first", b"last")).unwrap();
    }
    commit_all(&repo);
    for file in [name, twin] {
        std::fs::write(repo.join(file), text(&edited, &edited)).unwrap();
    }
    let (open, cancel) = (open(&repo).await, CancellationToken::new());
    let shown = async |staged: bool| {
        let patch = open.scm.git_diff(&repo, &cancel, name, staged, !staged, false).await.unwrap();
        pane_hunks(patch.as_str().unwrap())
    };
    let hunks = shown(false).await;
    assert_eq!(hunks.len(), 2);
    assert!(hunks[0].contains(char::REPLACEMENT_CHARACTER));
    open.apply_patch(name, &hunks[1], false).await.unwrap();
    assert_eq!(show_bytes(&repo, &format!(":{name}")), text(b"first", &edited), "the second hunk, and nothing else");
    assert_eq!(show_bytes(&repo, &format!(":{twin}")), text(b"first", b"last"));
    open.apply_patch(name, &shown(false).await[0], false).await.unwrap();
    assert_eq!(show_bytes(&repo, &format!(":{name}")), text(&edited, &edited));
    open.apply_patch(name, &shown(true).await[1], true).await.unwrap();
    assert_eq!(show_bytes(&repo, &format!(":{name}")), text(&edited, b"last"));
    // A hunk of a file that moved on names bytes nobody has any more.
    let old = shown(false).await;
    std::fs::write(repo.join(name), text(&edited, b"other")).unwrap();
    assert!(open.apply_patch(name, &old[0], false).await.is_err());
    assert_eq!(show_bytes(&repo, &format!(":{name}")), text(&edited, b"last"));
}

/// The remote answers 401 to everything; the credential helper stands in for Git Credential Manager, which opens a window
/// unless told not to, and `core.askPass` for the window Git for Windows brings.
#[tokio::test]
async fn only_a_user_at_this_machine_is_asked_to_sign_in() {
    use std::io::Read;
    use std::io::Write;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let _ = stream.read(&mut [0u8; 4096]);
            let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    });
    let (dir, repo) = empty_repo();
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    commit_all(&repo);
    let asked = dir.path().join("asked");
    let marker = asked.to_string_lossy().replace('\\', "/");
    let askpass = dir.path().join("askpass.sh");
    std::fs::write(&askpass, format!("#!/bin/sh\necho askpass >> '{marker}'\necho x\n")).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&askpass, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    git(&repo, &["config", "core.askPass", &askpass.to_string_lossy().replace('\\', "/")]);
    git(&repo, &["config", "--add", "credential.helper", ""]);
    git(&repo, &["config", "--add", "credential.helper", &format!("!f() {{ test \"$GCM_INTERACTIVE\" = never || echo window >> '{marker}'; }}; f")]);
    git(&repo, &["config", "core.sshCommand", &format!("f() {{ test \"$SSH_ASKPASS_REQUIRE\" = force || echo console >> '{marker}'; exit 1; }}; f")]);
    git(&repo, &["remote", "add", "origin", &format!("http://127.0.0.1:{port}/r.git")]);
    git(&repo, &["remote", "add", "ssh", "ssh://git@example.invalid/r.git"]);
    git(&repo, &["config", "branch.main.remote", "origin"]);
    git(&repo, &["config", "branch.main.merge", "refs/heads/main"]);

    let handle = service_over(TestProcesses::shared(), Default::default());
    let run = async |method: &'static str, ctx: CallContext| {
        let request = CoreRequest { method: Method(method), params: json!({ "cwd": repo }), op: None, ctx };
        handle.call(request).await.err().expect("the remote refuses");
        std::fs::read_to_string(&asked).unwrap_or_default()
    };
    let from = |origin| CallContext::connection(ConnectionId(1), origin, CancellationToken::new());
    for (method, ctx) in [
        ("git/fetch", from(Origin::Relay)),
        ("git/pull", from(Origin::Relay)),
        ("git/push", from(Origin::Relay)),
        ("git/sync", from(Origin::Relay)),
        ("git/pull", from(Origin::Ssh)),
        ("git/pull", CallContext::internal("agent")),
    ] {
        let who = format!("{method} {:?}", (&ctx.origin, &ctx.caller));
        assert_eq!(run(method, ctx).await, "", "{who}");
    }
    git(&repo, &["config", "branch.main.remote", "ssh"]);
    assert_eq!(run("git/pull", from(Origin::Relay)).await, "");
    // Windows gives the user's pull a console nobody sees, so ssh may not ask there either.
    assert_eq!(run("git/pull", from(Origin::Local)).await.contains("console"), !cfg!(windows));
    git(&repo, &["config", "branch.main.remote", "origin"]);
    // The helper's own window is not asserted: an automation shell may export GCM_INTERACTIVE itself.
    let shown = run("git/pull", from(Origin::Local)).await;
    assert!(shown.contains("askpass"), "{shown}");
}
