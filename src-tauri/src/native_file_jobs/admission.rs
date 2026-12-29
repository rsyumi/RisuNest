//! Native admission shared by file workers and server sync. A claim is answered at once; only `claim_after_sweep` asks again.
use std::sync::{Arc, Mutex};
/// About a second. A file job that runs longer refuses the step.
const SWEEP_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
/// Makes a claim for a step that someone waits for. The sweep of stored messages holds the library only for a moment,
/// so a claim that `busy` names as refused is made again until then. This blocks the thread. A step that can be stopped
/// checks that in `claim`, whose other refusals end the wait.
pub(crate) fn claim_after_sweep<T, E>(busy: impl Fn(&E) -> bool, mut claim: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    let deadline = std::time::Instant::now() + SWEEP_WAIT;
    loop {
        match claim() {
            Err(error) if busy(&error) && std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            result => return result,
        }
    }
}
#[derive(Default, Debug)]
pub(crate) struct Admission(Mutex<State>);
#[derive(Default, Debug)]
struct State {
    files: usize,
    staging: usize,
    external: usize,
    exclusive: bool,
    server: bool,
}
#[derive(Debug)]
pub(crate) struct Permit {
    admission: Arc<Admission>,
    kind: Kind,
}
#[derive(Debug)]
enum Kind {
    File(bool),
    Staging,
    External,
    Server,
}
impl Admission {
    /// External transfers may store a body before its owner. Only cleanup
    /// checks this counter, so unrelated jobs and saves can still run.
    pub(crate) fn external(self: &Arc<Self>) -> Result<Permit, &'static str> {
        let mut state = self.0.lock().map_err(|_| "library-operation-state-unavailable")?;
        state.external += 1;
        Ok(Permit { admission: self.clone(), kind: Kind::External })
    }
    pub(crate) fn external_active(&self) -> bool {
        self.0.lock().map_or(true, |state| state.external != 0)
    }

    pub(crate) fn file(self: &Arc<Self>, exclusive: bool) -> Result<Permit, &'static str> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| "library-operation-state-unavailable")?;
        if state.server
            || state.exclusive
            || (exclusive && (state.files != 0 || state.staging != 0))
        {
            return Err("library-operation-busy");
        }
        state.files += 1;
        state.exclusive = exclusive;
        Ok(Permit {
            admission: self.clone(),
            kind: Kind::File(exclusive),
        })
    }
    pub(crate) fn staging(self: &Arc<Self>) -> Result<Permit, &'static str> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| "library-operation-state-unavailable")?;
        if state.exclusive {
            return Err("library-operation-busy");
        }
        state.staging += 1;
        Ok(Permit {
            admission: self.clone(),
            kind: Kind::Staging,
        })
    }
    pub(crate) fn server(self: &Arc<Self>) -> Result<Permit, &'static str> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| "library-operation-state-unavailable")?;
        if state.server || state.files != 0 {
            return Err("library-operation-busy");
        }
        state.server = true;
        Ok(Permit {
            admission: self.clone(),
            kind: Kind::Server,
        })
    }
}
impl Permit {
    pub(crate) fn upgrade_staging(&mut self) -> Result<(), &'static str> {
        if matches!(self.kind, Kind::File(true)) {
            return Ok(());
        }
        if !matches!(self.kind, Kind::Staging) {
            return Err("library-operation-state-unavailable");
        }
        let mut state = self
            .admission
            .0
            .lock()
            .map_err(|_| "library-operation-state-unavailable")?;
        if state.server || state.files != 0 || state.staging != 1 {
            return Err("library-operation-busy");
        }
        state.staging -= 1;
        state.files += 1;
        state.exclusive = true;
        self.kind = Kind::File(true);
        Ok(())
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut state) = self.admission.0.lock() {
            match self.kind {
                Kind::File(exclusive) => {
                    state.files -= 1;
                    if exclusive {
                        state.exclusive = false;
                    }
                }
                Kind::Staging => state.staging -= 1,
                Kind::External => state.external -= 1,
                Kind::Server => state.server = false,
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_upstream_staging_overlaps_receive_and_upgrades_only_when_lanes_are_idle() {
        let admission = Arc::new(Admission::default());
        let mut staging = admission.staging().unwrap();
        let receive = admission.server().unwrap();
        assert!(staging.upgrade_staging().is_err());
        assert!(admission.file(true).is_err());
        drop(receive);
        let ordinary = admission.file(false).unwrap();
        assert!(staging.upgrade_staging().is_err());
        drop(ordinary);
        let other_stage = admission.staging().unwrap();
        assert!(staging.upgrade_staging().is_err());
        drop(other_stage);
        staging.upgrade_staging().unwrap();
        staging.upgrade_staging().unwrap();
        assert!(admission.server().is_err());
        assert!(admission.file(false).is_err());
        assert!(admission.staging().is_err());
        drop(staging);
        assert!(admission.server().is_ok());
    }

    #[test]
    fn server_and_backup_exclude_each_other_until_owner_settles() {
        let admission = Arc::new(Admission::default());
        let server = admission.server().unwrap();
        assert!(admission.file(true).is_err());
        assert!(admission.file(false).is_err());
        // A cancellation flag alone cannot release the owner's permit.
        assert!(admission.file(true).is_err());
        drop(server);
        let backup = admission.file(true).unwrap();
        assert!(admission.server().is_err());
        assert!(admission.file(false).is_err());
        drop(backup);
        assert!(admission.server().is_ok());
    }
    #[test]
    fn backup_excludes_existing_files_but_normal_worker_concurrency_is_preserved() {
        let admission = Arc::new(Admission::default());
        let first = admission.file(false).unwrap();
        let second = admission.file(false).unwrap();
        assert!(admission.file(true).is_err());
        assert!(admission.server().is_err());
        drop(first);
        assert!(admission.file(true).is_err());
        drop(second);
        assert!(admission.file(true).is_ok());
    }
    /// A worker that releases its permit over a network wait is what lets
    /// anything exclusive run at all, and it is admitted again once that has
    /// finished rather than being locked out by it.
    #[test]
    fn a_released_worker_permit_admits_an_exclusive_run_and_is_taken_again_after_it() {
        let admission = Arc::new(Admission::default());
        let worker = admission.file(false).unwrap();
        assert!(admission.file(true).is_err());
        drop(worker);
        let exclusive = admission.file(true).unwrap();
        assert!(admission.file(false).is_err());
        drop(exclusive);
        assert!(admission.file(false).is_ok());
    }
    #[test]
    fn concurrent_claims_have_one_owner() {
        let admission = Arc::new(Admission::default());
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let threads: Vec<_> = (0..2)
            .map(|index| {
                let admission = admission.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    let claim = if index == 0 {
                        admission.server()
                    } else {
                        admission.file(true)
                    };
                    barrier.wait();
                    claim.is_ok()
                })
            })
            .collect();
        barrier.wait();
        barrier.wait();
        assert_eq!(
            threads
                .into_iter()
                .map(|t| usize::from(t.join().unwrap()))
                .sum::<usize>(),
            1
        );
    }
}
