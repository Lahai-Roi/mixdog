//! `mixdogd skill-run`: the program the `mixdog-skill-node` launchers start, the replacement of
//! `src/skill-script-entry.mjs`.

use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::process::ExitCode;

use mixdog_fsio::Unlaned;
use mixdog_js::nodepath;

use crate::Outcome;
use crate::argv::SKILL_ARGV_ENV;
use crate::argv::USAGE;
use crate::argv::decode_skill_argv;
use crate::argv::entry_arguments;
use crate::inventory::utc_today;
use crate::shipped::run_native;
use crate::shipped::shipped_script;
use crate::user::UserScriptRuntime;

/// Windows' `canonicalize` answers `\\?\C:\x`; the path a script sees is `C:\x`.
fn without_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path.to_path_buf(),
    }
}

/// Writes what the script printed, unbuffered, and returns its exit code. Stderr goes first: every native
/// script writes all of its stderr lines before its stdout line (validate-skill's warnings and errors before
/// "Valid skill", inventory prints one stream per run), so this is the order of the calls.
fn emit(outcome: &Outcome) -> i32 {
    emit_to(outcome, &mut std::io::stdout().lock(), &mut std::io::stderr().lock())
}

fn emit_to(outcome: &Outcome, stdout: &mut impl Write, stderr: &mut impl Write) -> i32 {
    let write = |stream: &mut dyn Write, text: &str| stream.write_all(text.as_bytes()).and_then(|()| stream.flush());
    // A closed pipe ends the output, as it does a Node script's console; any other loss fails the run.
    let lost = |result: std::io::Result<()>| result.is_err_and(|error| error.kind() != std::io::ErrorKind::BrokenPipe);
    let stderr_lost = lost(write(stderr, &outcome.stderr));
    let stdout_lost = lost(write(stdout, &outcome.stdout));
    if (stderr_lost || stdout_lost) && outcome.code == 0 { 1 } else { outcome.code }
}

/// The process exit code: its low byte, never 0 for a failure.
fn exit_code(code: i32) -> ExitCode {
    match u8::try_from(code & 0xff) {
        Ok(0) if code != 0 => ExitCode::from(1),
        Ok(byte) => ExitCode::from(byte),
        Err(_) => ExitCode::from(1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Failing(std::io::ErrorKind, bool);

    impl Write for Failing {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.1 { Ok(buf.len()) } else { Err(self.0.into()) }
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Err(self.0.into())
        }
    }

    fn outcome(code: i32) -> Outcome {
        Outcome { code, stdout: "out\n".into(), stderr: "err\n".into() }
    }

    #[test]
    fn lost_output_fails_a_successful_run_but_a_closed_pipe_does_not() {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        assert_eq!(emit_to(&outcome(0), &mut out, &mut err), 0);
        assert_eq!((out.as_slice(), err.as_slice()), (b"out\n".as_slice(), b"err\n".as_slice()));
        for writes in [false, true] {
            let full = || Failing(std::io::ErrorKind::WriteZero, writes);
            assert_eq!(emit_to(&outcome(0), &mut full(), &mut Vec::new()), 1, "stdout write ok: {writes}");
            assert_eq!(emit_to(&outcome(0), &mut Vec::new(), &mut full()), 1, "stderr write ok: {writes}");
            assert_eq!(emit_to(&outcome(3), &mut full(), &mut full()), 3, "a script failure keeps its code");
            let closed = || Failing(std::io::ErrorKind::BrokenPipe, writes);
            assert_eq!(emit_to(&outcome(0), &mut closed(), &mut closed()), 0, "a closed pipe is no failure");
        }
    }

    #[test]
    fn the_exit_code_keeps_its_low_byte_and_a_failure_is_never_zero() {
        assert_eq!(exit_code(42), ExitCode::from(42));
        assert_eq!(exit_code(256), ExitCode::from(1));
        assert_eq!(exit_code(-1), ExitCode::from(255));
        assert_eq!(exit_code(0), ExitCode::from(0));
    }

    #[test]
    fn a_verbatim_prefix_is_dropped() {
        assert_eq!(without_verbatim_prefix(Path::new(r"\\?\C:\a\b.mjs")), PathBuf::from(r"C:\a\b.mjs"));
        assert_eq!(without_verbatim_prefix(Path::new(r"\\?\UNC\srv\share\b.mjs")), PathBuf::from(r"\\srv\share\b.mjs"));
        assert_eq!(without_verbatim_prefix(Path::new("/a/b.mjs")), PathBuf::from("/a/b.mjs"));
    }

    #[test]
    fn a_missing_script_keeps_its_resolved_path() {
        let path = script_path("no-such-dir-xyz/missing.mjs");
        assert!(path.is_absolute() && path.ends_with("missing.mjs"));
    }
    #[test]
    fn a_builtin_plaintext_extract_runs_without_an_office_engine_or_script_interpreter() {
        assert!(crate::source_extract::installed_office_engine().is_none());
        let dir = tempfile::tempdir().expect("isolated folder");
        // A copied/exported built-in is recognized by content even when the unavailable
        // interpreter cannot name its install's skills root. No current-directory change.
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/defaults/skills/pptx/scripts/source-extract.mjs");
        let script = dir.path().join("copied-extract.mjs");
        mixdog_testkit::write(&script, mixdog_testkit::read(source));
        let input = dir.path().join("source.txt");
        mixdog_testkit::write(&input, "A supplied fact that needs no Office engine.\n");
        let code = skill_run(
            vec![script.into_os_string(), input.into_os_string()],
            UserScriptRuntime::Unavailable { reason: "test interpreter is unavailable".into() },
        );
        assert_eq!(code, ExitCode::SUCCESS, "the native text path must not fall through to the unavailable interpreter");
    }
    #[test]
    fn an_unrecognized_user_script_still_reports_the_unavailable_interpreter() {
        let dir = tempfile::tempdir().expect("isolated folder");
        let script = dir.path().join("user-script.mjs");
        mixdog_testkit::write(&script, "console.log('a user-owned script');\n");
        assert!(shipped_script(&Unlaned, &script, &dir.path().join("skills")).is_none());
        let code = skill_run(vec![script.into_os_string()], UserScriptRuntime::Unavailable { reason: "test interpreter is unavailable".into() });
        assert_eq!(code, ExitCode::from(1));
    }
}

/// Runs the skill script `args` names (what follows `skill-run` on the command line) and returns its exit
/// code. A shipped script with a native version runs in this process; any other goes to `user_runtime`.
pub fn skill_run(args: Vec<OsString>, user_runtime: UserScriptRuntime) -> ExitCode {
    let command_line: Vec<String> = args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
    let carried_value = std::env::var_os(SKILL_ARGV_ENV).map(|value| value.to_string_lossy().into_owned());
    let carried = command_line.is_empty() && decode_skill_argv(carried_value.as_deref()).is_some();
    let entry = entry_arguments(&command_line, carried_value.as_deref());
    let Some(target) = entry.target.filter(|target| !target.is_empty()) else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let script = script_path(&target);
    let skills_root = user_runtime.skills_root().unwrap_or_else(|| PathBuf::from("defaults").join("skills"));
    // A recognized built-in never falls back to the user interpreter, which would run deleted product code.
    let code = match shipped_script(&Unlaned, &script, &skills_root).and_then(|shipped| shipped.native) {
        Some(native) => emit(&run_native(&Unlaned, native, &entry.args, &utc_today())),
        None => user_runtime.run(&script, &entry.args, carried),
    };
    exit_code(code)
}
/// The script against the working directory, then through its real path; a missing file keeps the resolved
/// path, which the failure then names.
fn script_path(target: &str) -> PathBuf {
    let resolved = PathBuf::from(nodepath::resolve_host(&[target]));
    match mixdog_fsio::canonicalize(&Unlaned, &resolved) {
        Ok(real) => without_verbatim_prefix(&real),
        Err(_) => resolved,
    }
}
