#!/usr/bin/env python3
"""Opt-in OS crash test. Run with the Slingring binary on a regular desktop."""
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def wait_for(predicate, seconds):
    deadline = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() >= deadline:
            raise TimeoutError("fixture observation timed out")
        time.sleep(0.025)


def main(binary):
    chrome = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
                  if sys.platform == "darwin" else "/opt/google/chrome/chrome")
    with tempfile.TemporaryDirectory(prefix="slingring-guardian-test-") as test:
        generation = Path(test).resolve()
        profile = generation / "agent-browser-profile-fixture"
        profile.mkdir(mode=0o700)
        (generation / "owner").touch(mode=0o600)
        (generation / "guard").touch(mode=0o600)
        (generation / "policy.json").write_text(json.dumps({"headed": False, "profile": str(profile)}))
        owner = subprocess.Popen(
            [sys.executable, __file__, "--hold", str(generation / "owner")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        proxy = None
        try:
            assert owner.stdout.read(1) == b"1"
            proxy = subprocess.Popen(
                [str(binary), "--private-slingring-launch-proxy", str(chrome),
                 "--headless=new", "--disable-features=MediaRouter,MacAppCodeSignClone",
                 "--disable-default-apps", "--disable-updater-scheduler",
                 "--no-default-browser-check", "--no-first-run",
                 f"--user-data-dir={profile}", "about:blank"],
                env={**os.environ, "SLINGRING_HELPER_GENERATION": str(generation)},
                stderr=subprocess.DEVNULL,
            )
            wait_for(lambda: (generation / "browser").is_file() or proxy.poll() is not None, 15)
            pid = int((generation / "browser").read_text())
            assert proxy.poll() is None and (generation / "pending").is_file()
            os.kill(pid, 0)
            owner.send_signal(signal.SIGKILL)
            owner.wait(timeout=5)
            assert proxy.wait(timeout=10) == 0
            assert not (generation / "pending").exists()
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                print("Verified system Chrome exited after owner SIGKILL before CDP discovery")
            else:
                raise AssertionError("observed browser PID still present")
        finally:
            if owner.poll() is None:
                owner.kill()
            owner.wait(timeout=5)
            if proxy is not None:
                proxy.wait(timeout=10)


if __name__ == "__main__":
    if sys.argv[1] == "--hold":
        with open(sys.argv[2], "r+b") as permit:
            fcntl.flock(permit, fcntl.LOCK_EX)
            os.write(1, b"1")
            os.read(0, 1)
    else:
        main(Path(sys.argv[1]).resolve())
