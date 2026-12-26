---
title: Installation reference
description: Dependencies, release access, checksums, and updates.
order: 23
category: Reference
---

## Supported setup

The release supports **Apple Silicon macOS** and **x86_64 Linux with glibc 2.39 or newer**, such as Ubuntu 24.04. There are no Intel macOS, Linux ARM64, Windows or Linux menu/tray archives. Google Chrome must be installed and the chosen profile signed into ChatGPT. Linux uses system-owned Google Chrome Stable at `/opt/google/chrome/chrome`, not an automatically downloaded browser fallback. It refuses root, CI and container environments where the helper would disable Chrome's sandbox; it never changes system policy to make a browser start.

On macOS, the installer downloads `Slingring.app` with the CLI inside it, verifies its checksum and Slingring's signing certificate, and invokes the embedded browser installer before replacing a working installation. The macOS helper is pinned to `agent-browser-browse` 0.45.0-1 and verified by release checksum, architecture, signature, reported upstream version, and the owned-launch protocol. Linux installs only the checksummed x86_64 CLI after checking for the separately installed system Chrome Stable. There is no Linux helper archive or fork. Linux uses a dedicated app-owned profile and a private inherited DevTools pipe. The macOS helper remains under `~/.config/slingring/browser`, separate from any global agent-browser installation.

The companion extension is embedded in the Rust binary and loaded on demand. No manual unpacked-extension installation, Homebrew, npm, or separate upstream CLI is required.

## Release access

The installer downloads public GitHub release assets anonymously over HTTPS. You do not need a GitHub account or an authenticated `gh` session.

```bash
curl -fsSL https://slingring.ashray.xyz/install.sh | sh
```

On macOS, `Slingring.app` is installed in `~/Applications` and `~/.local/bin/slingring` links to the CLI inside it. On Linux, the CLI itself is installed in `~/.local/bin`. Set `CLI_INSTALL_DIR` to another absolute directory for the command if required. On macOS, `CLI_NO_LAUNCH=1` keeps the optional menu bar closed; `CLI_LAUNCH_MENU_BAR=0` disables automatic opening unless it was already running. The signature is not Developer ID notarization. No security settings are disabled and quarantine is not stripped.

On macOS, both menu bar and background service login startup are enabled on fresh installs, independently configurable from Configure or `slingring login ...`. `CLI_NO_LAUNCH` affects only the immediate opening during installation, **not** future macOS login startup. A macOS Login Items denial may require explicit approval in System Settings; the installer reports registration errors without removing a verified installation.

Linux installation never registers or starts a service. Optional `slingring service install` registers a systemd user unit for the default state directory. `slingring login service on|off` changes future login startup without stopping active work. `slingring service start|stop` controls the current process. Alternate `SLINGRING_HOME` instances use direct private daemons and never operate the default user unit. No root access, lingering, system service or desktop autostart entry is configured.

## Updates

```bash
slingring upgrade --check
slingring upgrade
```

Linux upgrades require `python3` to verify exact idle status before replacement. They preserve the helper's platform pin and resume a previously running service without changing login preferences. Avoid submitting new work while upgrading. Unknown or busy status refuses replacement; interrupted submissions are never replayed. Linux has no supported automatic update scheduler in this release.

On macOS, automatic updates remain available:

```bash
slingring auto-update on
slingring auto-update status
slingring auto-update off
```

macOS updates refuse to replace an installation while a task is active. They replace the app with the CLI inside it, restart a previously running service, and reopen a previously running menu bar. Automatic updates are opt-in and use a daily OS scheduler, not a polling app.

The installer migrates legacy LaunchAgent presence as the service login preference (a missing old plist is treated as an opt-out), initializes the menu bar login item where possible, and preserves subsequent explicit opt-outs through updates. It never resets those choices during automatic updates.

### Moving from 0.8.1 or earlier

Older versions kept `slingring` and `Slingring.app` side by side in `~/.local/bin`. The first update to 0.8.2 or later moves the app to `~/Applications` and replaces the old command with a link, so scripts, the background service and automatic updates keep working. Settings, login choices and history stay as they are.

### Signing and macOS permissions

Every Mac release is signed with the same Slingring certificate, so macOS treats an update as the same app and keeps its permissions. The installer accepts only that certificate. Updating from 0.8.1 or earlier changes both the signature and the place of the program once, so macOS may ask for permissions one more time, and a Full Disk Access grant for the service has to be given again. This also applies if you signed an older install with a certificate of your own; that option is gone.

The certificate is self-signed. It is not an Apple Developer ID, and the app is not notarized.

## Source builds

```bash
git clone https://github.com/amxv/slingring.git
cd slingring
cargo install --locked --path .
slingring browser install
slingring profile list
slingring profile use "YOUR PROFILE"
```

Source builds use the pinned Rust toolchain. Release workflows use cargo-dist and publish directly to GitHub Releases; there is no npm package or crates.io publication. The maintainer release procedure is in `.agents/skills/release/SKILL.md`.
