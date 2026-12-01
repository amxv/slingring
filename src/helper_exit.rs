//! The helper owns Chrome. Its command receipt alone cannot establish exit.
//! These OS observations grant no authority to signal or adopt a process.
use super::{Cdp, Config, agent, config};
use anyhow::{Context, Result, ensure};
use rustix::{
    io::Errno,
    process::{Pid, test_kill_process},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::Mutex;

const RECORD: &str = "helper-processes.json";
const MAX_PROCESSES: usize = 512;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Processes {
    browser: i32,
    observed: BTreeSet<i32>,
}
impl Processes {
    fn from_cdp(info: &Value) -> Result<Self> {
        let entries = info["processInfo"]
            .as_array()
            .context("browser process list missing")?;
        ensure!(
            entries.len() <= MAX_PROCESSES,
            "browser process limit exceeded"
        );
        let mut observed = BTreeSet::new();
        let mut browser = None;
        for entry in entries {
            let pid = entry["id"]
                .as_i64()
                .and_then(|v| i32::try_from(v).ok())
                .filter(|v| *v > 1)
                .context("invalid browser process identity")?;
            observed.insert(pid);
            if entry["type"] == "browser" {
                ensure!(browser.replace(pid).is_none(), "ambiguous browser root");
            }
        }
        Ok(Self {
            browser: browser.context("missing browser root")?,
            observed,
        })
    }
    fn all_exited(&self) -> Result<bool> {
        ensure!(
            self.browser > 1
                && self.observed.contains(&self.browser)
                && self.observed.len() <= MAX_PROCESSES,
            "invalid process receipt"
        );
        for raw in &self.observed {
            ensure!(*raw > 1, "invalid observed PID");
            match test_kill_process(Pid::from_raw(*raw).context("invalid PID")?) {
                Err(Errno::SRCH) => (),
                Ok(()) => return Ok(false),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(true)
    }
}

struct Session {
    root: PathBuf,
    endpoint: Option<String>,
}
static ACTIVE: Mutex<Option<Session>> = Mutex::const_new(None);

fn previous(root: &Path) -> Result<Option<Processes>> {
    let path = root.join(RECORD);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(_) => Ok(Some(serde_json::from_slice(&config::read_private(
            &path, 8192,
        )?)?)),
    }
}

/// Called under the serial queue's owner lock. Only retire stale observations
/// after the kernel reports every sampled process absent.
pub(super) async fn begin(root: &Path, config: &Config) -> Result<()> {
    let mut slot = ACTIVE.lock().await;
    if let Some(session) = slot.as_ref()
        && config.helper_lease.path().is_some()
    {
        ensure!(
            session.root == root.canonicalize()?,
            "different helper owner"
        );
        return Ok(());
    }
    // Older helpers ignore unknown environment variables. Require a positive
    // no-browser capability probe before giving the launcher a live permit.
    crate::dependencies::require_fork(Path::new(&config.browser_binary))?;
    let probe = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::process::Command::new(&config.browser_binary)
            .arg("--owned-launch-protocol")
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    ensure!(
        probe.status.success() && probe.stdout == b"owned-launch-v1\n",
        "browser helper upgrade required"
    );
    crate::helper_guard::recover(root).await?;
    if let Some(prior) = previous(root)? {
        ensure!(prior.all_exited()?, "prior helper browser exit unverified");
        std::fs::remove_file(root.join(RECORD))?;
    }
    let generation = config.helper_lease.begin(root).await?;
    #[cfg(target_os = "linux")]
    let profile = Some(crate::browser_helper::copy_path(root)?);
    #[cfg(not(target_os = "linux"))]
    let profile = None;
    crate::helper_guard::policy(&generation, config.browser_headed, profile)?;
    *slot = Some(Session {
        root: root.canonicalize()?,
        endpoint: None,
    });
    Ok(())
}

fn record(root: &Path, mut snapshot: Processes) -> Result<()> {
    if let Some(prior) = previous(root)? {
        ensure!(prior.browser == snapshot.browser, "helper browser changed");
        snapshot.observed.extend(prior.observed);
    }
    ensure!(
        snapshot.observed.len() <= MAX_PROCESSES,
        "process receipt exceeds bound"
    );
    config::atomic(&root.join(RECORD), &serde_json::to_vec(&snapshot)?)
}

pub(super) async fn observe(
    root: &Path,
    config: &Config,
    info: &Value,
    endpoint: &str,
) -> Result<()> {
    let mut slot = ACTIVE.lock().await;
    let canonical = root.canonicalize()?;
    let session = slot
        .as_mut()
        .filter(|s| s.root == canonical)
        .context("helper launch missing")?;
    let processes = Processes::from_cdp(info)?;
    let generation = config
        .helper_lease
        .path()
        .context("missing helper generation")?;
    ensure!(
        config::read_private(&generation.join("browser"), 16)?
            == processes.browser.to_string().as_bytes()
            && generation.join("pending").try_exists()?,
        "CDP browser is outside the guarded generation"
    );
    record(root, processes)?;
    session.endpoint = Some(endpoint.to_owned());
    Ok(())
}

pub(super) async fn close(root: &Path, config: &Config) -> Result<bool> {
    let mut slot = ACTIVE.lock().await;
    if config.helper_lease.path().is_none() {
        return Ok(false);
    }
    let Some(session) = slot.as_ref() else {
        return Ok(false);
    };
    ensure!(
        session.root == root.canonicalize()?,
        "different helper owner"
    );
    let mut connection = None;
    if let Some(endpoint) = &session.endpoint {
        connection = tokio::time::timeout(Duration::from_secs(1), Cdp::connect(endpoint))
            .await
            .ok()
            .and_then(Result::ok);
    }
    if let Some(cdp) = connection.as_mut() {
        let info = tokio::time::timeout(
            Duration::from_secs(1),
            cdp.call("SystemInfo.getProcessInfo", json!({}), None),
        )
        .await;
        if let Ok(Ok(info)) = info {
            record(root, Processes::from_cdp(&info)?)?;
        } else {
            connection = None;
        }
    }
    let closed = tokio::time::timeout(Duration::from_secs(8), agent(config, &["close"])).await;
    let acknowledged = matches!(closed, Ok(Ok(_)));
    if !acknowledged && let Some(cdp) = connection.as_mut() {
        let _ = tokio::time::timeout(
            Duration::from_secs(1),
            cdp.call("Browser.close", json!({}), None),
        )
        .await;
    }
    let generation = config
        .helper_lease
        .revoke()
        .context("helper lease missing")?;
    crate::helper_guard::retire(&generation).await?;
    if let Some(receipt) = previous(root)? {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !receipt.all_exited()? {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("observed browser processes still present")??;
        std::fs::remove_file(root.join(RECORD))?;
    }
    if !acknowledged {
        crate::diagnostics::event(
            root,
            "browser",
            "browser_close_unacknowledged",
            "recovered",
            "guardian_exit",
            0,
        );
    }
    slot.take();
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn close_receipt_requires_os_exit_and_refuses_ambiguous_roots() {
        let mut child = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let info = json!({"processInfo":[{"type":"browser","id":child.id()}]});
        let snapshot = Processes::from_cdp(&info).unwrap();
        let alive = snapshot.all_exited();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!alive.unwrap());
        assert!(snapshot.all_exited().unwrap());
        assert!(
            Processes::from_cdp(
                &json!({"processInfo":[{"type":"browser","id":5},{"type":"browser","id":6}]})
            )
            .is_err()
        );
    }
}
