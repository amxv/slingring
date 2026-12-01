//! The service holds an exclusive permit. Only a guardian holding the generation
//! lock can start Chrome, and only while the original permit is still held.
//! A closed permit or proxy pipe ends the browser lifetime even before CDP exists.
use anyhow::{Context, Result, ensure};
use fs2::FileExt;
use rustix::process::{Pid, getppid, setsid, test_kill_process_group};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

#[path = "browser_stock/group.rs"]
pub(crate) mod group;

const PROXY: &str = "--private-slingring-launch-proxy";
const GUARD: &str = "--private-slingring-launch-guardian";
pub(crate) const LAUNCHER: &str = "AGENT_BROWSER_OWNED_LAUNCHER";
const GENERATION: &str = "SLINGRING_HELPER_GENERATION";
const PROFILES: &str = "helper-generations";
const PAUSE: Duration = Duration::from_millis(25);

#[derive(Default, Clone)]
pub struct Lease(Arc<Mutex<Option<(PathBuf, File)>>>);

fn lockfile(path: &Path, create: bool) -> Result<File> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(create)
        .mode(0o600)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(path)?;
    let meta = f.metadata()?;
    ensure!(
        meta.is_file()
            && meta.uid() == rustix::process::geteuid().as_raw()
            && meta.mode() & 0o077 == 0,
        "invalid launch lock"
    );
    Ok(f)
}

fn busy(file: &File) -> Result<bool> {
    match FileExt::try_lock_exclusive(file) {
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(true),
        Err(e) => Err(e.into()),
        Ok(()) => {
            FileExt::unlock(file)?;
            Ok(false)
        }
    }
}

fn private(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir()
            && meta.uid() == rustix::process::geteuid().as_raw()
            && meta.mode() & 0o077 == 0,
        "invalid launch directory"
    );
    Ok(())
}

pub(crate) async fn retire(path: &Path) -> Result<()> {
    private(path)?;
    // A service can die between mkdir and creating the two locks. The path
    // is given to a launcher only after both exist and their directory syncs.
    if !path.join("owner").try_exists()?
        && !path.join("pending").try_exists()?
        && !path.join("browser").try_exists()?
    {
        fs::remove_dir_all(path)?;
        return Ok(());
    }
    let guard = lockfile(&path.join("guard"), false)?;
    let start = Instant::now();
    loop {
        match FileExt::try_lock_exclusive(&guard) {
            Ok(()) => break,
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    && start.elapsed() < Duration::from_secs(5) =>
            {
                tokio::time::sleep(PAUSE).await
            }
            Err(e) => return Err(e.into()),
        }
    }
    ensure!(
        !busy(&lockfile(&path.join("owner"), false)?)?,
        "launch owner remains live"
    );
    ensure!(
        !path.join("pending").try_exists()?,
        "previous browser exit unverified"
    );
    fs::remove_dir_all(path)?;
    Ok(())
}

pub(crate) async fn recover(root: &Path) -> Result<()> {
    let base = root.canonicalize()?.join(PROFILES);
    if !base.try_exists()? {
        return Ok(());
    }
    private(&base)?;
    for entry in fs::read_dir(&base)? {
        let path = entry?.path();
        ensure!(
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| uuid::Uuid::parse_str(n).is_ok()),
            "invalid launch generation"
        );
        retire(&path).await?;
    }
    Ok(())
}

impl Lease {
    pub(crate) fn path(&self) -> Option<PathBuf> {
        self.0
            .lock()
            .expect("helper lease")
            .as_ref()
            .map(|(p, _)| p.clone())
    }
    pub(crate) async fn begin(&self, root: &Path) -> Result<PathBuf> {
        if let Some(path) = self.path() {
            return Ok(path);
        }
        let base = root.canonicalize()?.join(PROFILES);
        crate::config::private_dir(&base)?;
        let path = base.join(uuid::Uuid::new_v4().to_string());
        fs::DirBuilder::new().mode(0o700).create(&path)?;
        lockfile(&path.join("guard"), true)?;
        let permit = lockfile(&path.join("owner"), true)?;
        FileExt::try_lock_exclusive(&permit)?;
        File::open(&path)?.sync_all()?;
        File::open(&base)?.sync_all()?;
        *self.0.lock().expect("helper lease") = Some((path.clone(), permit));
        Ok(path)
    }
    pub(crate) fn revoke(&self) -> Option<PathBuf> {
        self.0.lock().expect("helper lease").take().map(|(p, _)| p)
    }
    pub(crate) fn configure(&self, cmd: &mut tokio::process::Command) -> Result<()> {
        cmd.env_remove(LAUNCHER).env_remove(GENERATION);
        if let Some(path) = self.path() {
            #[cfg(not(test))]
            let launcher = std::env::current_exe()?;
            #[cfg(test)]
            let launcher = PathBuf::from(
                std::env::var_os("SLINGRING_TEST_EXECUTABLE")
                    .context("set SLINGRING_TEST_EXECUTABLE to the built CLI")?,
            );
            cmd.env(LAUNCHER, launcher).env(GENERATION, path);
        }
        Ok(())
    }
}

/// The fork owns this proxy as its child. Keep the guardian outside that
/// process group so abrupt helper cleanup closes its pipe and leaves it able
/// to reap its own children.
fn proxy(args: &[OsString]) -> Result<()> {
    let parent = getppid().context("missing launch parent")?;
    ensure!(parent.as_raw_nonzero().get() > 1, "launch parent exited");
    let mut child = Command::new(std::env::current_exe()?)
        .arg(GUARD)
        .args(args)
        .stdin(Stdio::piped())
        .spawn()?;
    loop {
        if let Some(status) = child.try_wait()? {
            ensure!(status.success(), "browser guardian failed");
            return Ok(());
        }
        if getppid() != Some(parent) {
            child.stdin.take();
        }
        thread::sleep(PAUSE);
    }
}

fn guard(path: &Path, command: &mut Command) -> Result<()> {
    setsid()?;
    #[cfg(target_os = "linux")]
    rustix::process::set_child_subreaper(Pid::from_raw(1))?;
    private(path)?;
    let lock = lockfile(&path.join("guard"), false)?;
    FileExt::try_lock_exclusive(&lock)?;
    let permit = lockfile(&path.join("owner"), false)?;
    ensure!(busy(&permit)?, "launch revoked");
    ensure!(
        !path.join("browser").try_exists()?,
        "launch generation already consumed"
    );
    let pending = path.join("pending");
    lockfile(&pending, true)?.sync_all()?;
    File::open(path)?.sync_all()?;
    let mut child = group::GroupLease::spawn(command)?;
    let pid = Pid::from_raw(child.id() as i32).context("invalid child")?;
    crate::config::atomic(&path.join("browser"), child.id().to_string().as_bytes())?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = io::stdin().read(&mut [0; 1]);
        let _ = tx.send(());
    });
    while child.observe()?.is_none() && busy(&permit)? {
        if rx.recv_timeout(PAUSE) != Err(mpsc::RecvTimeoutError::Timeout) {
            break;
        }
    }
    child.cleanup(Duration::from_millis(250))?;
    let end = Instant::now() + Duration::from_secs(2);
    loop {
        #[cfg(target_os = "linux")]
        let empty = match rustix::process::waitid(
            rustix::process::WaitId::All,
            rustix::process::WaitIdOptions::EXITED
                | rustix::process::WaitIdOptions::NOHANG
                | rustix::process::WaitIdOptions::from_bits_retain(linux_raw_sys::general::__WALL),
        ) {
            Err(rustix::io::Errno::CHILD) => true,
            Ok(_) | Err(rustix::io::Errno::INTR) => false,
            Err(e) => return Err(e.into()),
        };
        #[cfg(not(target_os = "linux"))]
        let empty = true;
        if empty && test_kill_process_group(pid) == Err(rustix::io::Errno::SRCH) {
            break;
        }
        ensure!(Instant::now() < end, "browser descendants remain");
        thread::sleep(PAUSE);
    }
    fs::remove_file(pending)?;
    File::open(path)?.sync_all()?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    headed: bool,
    profile: Option<PathBuf>,
}

pub(crate) fn policy(path: &Path, headed: bool, profile: Option<PathBuf>) -> Result<()> {
    crate::config::atomic(
        &path.join("policy.json"),
        &serde_json::to_vec(&Policy { headed, profile })?,
    )
}

fn verify_args(path: &Path, argv: &[OsString]) -> Result<()> {
    let policy: Policy = serde_json::from_slice(&crate::config::read_private(
        &path.join("policy.json"),
        4096,
    )?)?;
    let mut profiles = argv
        .iter()
        .filter_map(|s| s.as_encoded_bytes().strip_prefix(b"--user-data-dir="));
    use std::os::unix::ffi::OsStrExt;
    let profile = Path::new(std::ffi::OsStr::from_bytes(
        profiles.next().context("missing launch profile")?,
    ));
    ensure!(
        profiles.next().is_none() && !argv.iter().any(|s| s == "--user-data-dir"),
        "ambiguous launch profile"
    );
    ensure!(
        !fs::symlink_metadata(profile)?.file_type().is_symlink(),
        "invalid launch profile"
    );
    let profile = profile.canonicalize()?;
    ensure!(
        profile.starts_with(std::env::temp_dir().canonicalize()?)
            && profile
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with("agent-browser-profile-")),
        "unexpected launch profile"
    );
    if let Some(expected) = policy.profile {
        ensure!(
            profile == expected.canonicalize()?,
            "different launch profile"
        );
    }
    let headless = argv
        .iter()
        .filter(|s| *s == "--headless" || s.as_encoded_bytes().starts_with(b"--headless="))
        .count();
    ensure!(
        headless == usize::from(!policy.headed),
        "unexpected launch visibility"
    );
    Ok(())
}

pub(crate) fn dispatch() -> Option<Result<()>> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next()?;
    if mode != PROXY && mode != GUARD {
        return None;
    }
    Some((|| {
        let args: Vec<_> = args.collect();
        if mode == PROXY {
            return proxy(&args);
        }
        let (exe, argv) = args.split_first().context("missing browser")?;
        #[cfg(target_os = "linux")]
        let expected = Path::new(crate::browser_linux::CHROME);
        #[cfg(target_os = "macos")]
        let expected = Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        ensure!(Path::new(exe) == expected, "unexpected browser executable");
        let path =
            PathBuf::from(std::env::var_os(GENERATION).context("missing launch generation")?);
        #[cfg(target_os = "linux")]
        crate::browser_linux::preflight()?;
        verify_args(&path, argv)?;
        let mut command = Command::new(expected);
        command
            .args(argv)
            .stdin(Stdio::null())
            .env_remove(GENERATION)
            .env_remove(LAUNCHER);
        guard(&path, &mut command)
    })())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Child;

    #[test]
    #[ignore = "subprocess of the launch permit test"]
    fn guardian_fixture() -> Result<()> {
        let path = PathBuf::from(std::env::var_os("SR_TEST_GUARD").context("fixture only")?);
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg("trap '' TERM; sleep 90 & echo $! > child; wait")
            .current_dir(&path);
        guard(&path, &mut command)
    }

    fn fixture(path: &Path) -> Result<Child> {
        Ok(Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                "helper_guard::tests::guardian_fixture",
                "--ignored",
            ])
            .env("SR_TEST_GUARD", path)
            .stdin(Stdio::piped())
            .spawn()?)
    }

    #[tokio::test]
    async fn owner_loss_before_discovery_reaps_group_and_allows_recovery() -> Result<()> {
        let root = tempfile::tempdir()?;
        for lose_proxy in [false, true] {
            let lease = Lease::default();
            let path = lease.begin(root.path()).await?;
            let mut child = fixture(&path)?;
            for _ in 0..200 {
                if path.join("browser").is_file() && path.join("child").is_file() {
                    break;
                }
                tokio::time::sleep(PAUSE).await;
            }
            let root_pid: i32 = fs::read_to_string(path.join("browser"))?.parse()?;
            let descendant: i32 = fs::read_to_string(path.join("child"))?.trim().parse()?;
            if lose_proxy {
                child.stdin.take();
            } else {
                lease.revoke();
            }
            let status = child.wait()?;
            ensure!(status.success(), "guardian fixture failed");
            for pid in [root_pid, descendant] {
                ensure!(
                    rustix::process::test_kill_process(Pid::from_raw(pid).unwrap())
                        == Err(rustix::io::Errno::SRCH),
                    "fixture process survived"
                );
            }
            drop(lease);
            // A new owner reconciles the old generation; a late launcher
            // cannot acquire authority from its replacement.
            let replacement = Lease::default();
            recover(root.path()).await?;
            let next = replacement.begin(root.path()).await?;
            ensure!(next != path && !path.exists(), "unreconciled generation");
            replacement.revoke();
            retire(&next).await?;
        }
        Ok(())
    }

    #[test]
    #[ignore = "owned process in crash fixture"]
    fn permit_holder_fixture() -> Result<()> {
        let path = PathBuf::from(std::env::var_os("SR_TEST_OWNER").context("fixture only")?);
        let permit = lockfile(&path.join("owner"), true)?;
        FileExt::try_lock_exclusive(&permit)?;
        fs::write(path.join("ready"), [])?;
        thread::sleep(Duration::from_secs(30));
        Ok(())
    }

    #[tokio::test]
    async fn killed_permit_holder_cleans_and_late_launcher_cannot_spawn() -> Result<()> {
        let root = tempfile::tempdir()?;
        let base = root.path().join(PROFILES);
        crate::config::private_dir(&base)?;
        let path = base.join(uuid::Uuid::new_v4().to_string());
        crate::config::private_dir(&path)?;
        lockfile(&path.join("guard"), true)?;
        let mut owner = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                "helper_guard::tests::permit_holder_fixture",
                "--ignored",
            ])
            .env("SR_TEST_OWNER", &path)
            .spawn()?;
        for _ in 0..200 {
            if path.join("ready").exists() {
                break;
            }
            tokio::time::sleep(PAUSE).await;
        }
        let mut child = fixture(&path)?;
        for _ in 0..200 {
            if path.join("child").exists() && path.join("browser").exists() {
                break;
            }
            tokio::time::sleep(PAUSE).await;
        }
        let root_pid: i32 = fs::read_to_string(path.join("browser"))?.parse()?;
        let leaf: i32 = fs::read_to_string(path.join("child"))?.trim().parse()?;
        owner.kill()?;
        owner.wait()?;
        ensure!(child.wait()?.success(), "orphan reaping failed");
        for raw in [root_pid, leaf] {
            ensure!(
                rustix::process::test_kill_process(Pid::from_raw(raw).unwrap())
                    == Err(rustix::io::Errno::SRCH),
                "orphan survived"
            );
        }
        // This process uses the old path after the owner has died.
        ensure!(
            !fixture(&path)?.wait()?.success(),
            "late launch was allowed"
        );
        recover(root.path()).await?;
        ensure!(!path.exists(), "stale receipt");
        Ok(())
    }
}
