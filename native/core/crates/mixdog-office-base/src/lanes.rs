//! A job of the office engines on a runtime lane.

use mixdog_rt::{CancellationToken, InLane, LaneToken};

use crate::working_copy::{follow, followed};

/// Puts `job` on `lane` and waits for its answer; a lane that cannot take it, or drops it unrun, is the error text. What the job writes
/// is the caller's ([`written_during`](crate::working_copy::written_during)).
pub async fn lane_job<L, R, F>(lane: L, cancel: &CancellationToken, job: F) -> Result<R, String>
where
    L: LaneToken,
    R: Send + 'static,
    F: FnOnce(&InLane<L>) -> R + Send + 'static,
{
    let file = followed();
    let job = move |lane: &InLane<L>| follow(file, || job(lane));
    let handle = lane.submit_wait(cancel, job).await.map_err(|error| error.to_string())?;
    handle.await.map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use mixdog_fsio::Unlaned;

    use super::*;
    use crate::working_copy::{Earlier, replace_file, written_during};

    #[test]
    fn a_job_answers_through_its_lane() {
        let lanes = mixdog_rt::testing::tokens();
        let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
        let cases: [(&str, Result<usize, String>); 3] = [("", Ok(0)), ("lane", Ok(4)), ("레인", Ok(6))];
        for (text, expected) in cases {
            let owned = text.to_owned();
            let answer = runtime.block_on(lane_job(lanes.cpu_bulk, &CancellationToken::new(), move |_| owned.len()));
            assert_eq!(answer, expected, "{text}");
        }
    }

    /// The lanes with threads of their own are installed process-wide: this test needs a process of its own (nextest).
    #[test]
    fn what_a_call_has_a_lane_write_is_its_own_and_is_put_back() {
        let (_executors, lanes) = mixdog_rt::exec::boot(mixdog_rt::exec::RtConfig::for_cores(2)).expect("the executors");
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("scan.pdf");
        mixdog_fsio::write(&Unlaned, &path, b"before").expect("write");
        let earlier = Earlier::keep(&Unlaned, &path).expect("kept");
        let target = path.clone();
        let (answer, written) = written_during(&path, || {
            runtime.block_on(lane_job(lanes.durability_io, &CancellationToken::new(), move |lane| {
                replace_file(lane, &target, b"with its text layer").map(|()| std::thread::current().id())
            }))
        });
        assert_ne!(answer.expect("the lane took it").expect("written"), std::thread::current().id());
        assert_eq!(mixdog_fsio::read(&Unlaned, &path).expect("read"), b"with its text layer");
        assert_eq!(earlier.put_back(&Unlaned, written.as_deref()), Ok(true));
        assert_eq!(mixdog_fsio::read(&Unlaned, &path).expect("read"), b"before");
    }
}
