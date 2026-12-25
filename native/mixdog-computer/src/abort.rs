//! The release a stopped session runs from a fresh process: let go of any
//! key or button left down and undo the no-activate holds the host recorded.
//! The pointer and the focus stay where they are: whether the person used the
//! desktop since the session took them is known to nobody here.

use crate::platform;

/// The marker the stopped host used (MixdogAbortCleanup.RunInput): without it
/// the receipt cannot be found, and a random one would release nothing real.
fn marker_check() -> Result<(), String> {
    if cfg!(windows) && crate::config::host_input_marker().is_none() {
        return Err("input_marker_unavailable".into());
    }
    Ok(())
}

pub fn run() -> i32 {
    let released = marker_check().and_then(|()| platform::release_owned_input());
    // Independent of the release (MixdogAbortCleanup.Run, backend/program.ts:109-115).
    let recovered = platform::recover_inactive_ledger();
    let mut code = 0;
    for error in [released, recovered].into_iter().filter_map(Result::err) {
        eprintln!("mixdog-computer abort cleanup: {error}");
        code = 1;
    }
    code
}
