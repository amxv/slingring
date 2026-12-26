#!/bin/sh
# macOS: installs Slingring.app, with the CLI inside it, into ~/Applications and links the command.
# Linux: installs the CLI. Private releases use authenticated gh.
# Mac releases are signed with Slingring's own certificate, so macOS sees every update as the same app
# and keeps its permissions. This is not notarization; never change Keychain trust or quarantine.
set -eu
cli='slingring'
binary='slingring'
app='Slingring.app'
app_exec='slingring-menubar'
app_id='com.amxv.slingring.menubar'
cli_id='com.amxv.slingring.cli'
inner="Contents/Helpers/$cli"
# SHA-1 of the release certificate. scripts/provision-signing.mjs writes it here.
certificate='3054c80f22d03d130c71ab7912052896fb52bf42'
repo='https://github.com/amxv/slingring'
action=${1:-install}
case "$action" in install|upgrade|--check) ;; *) echo "Usage: install.sh [upgrade|--check]" >&2; exit 2 ;; esac
case "$(uname -s):$(uname -m)" in
  Darwin:*)
    # uname -m says x86_64 in a Rosetta terminal, so ask for the chip itself.
    [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || {
      echo 'Slingring supports Apple Silicon Macs only.' >&2; exit 1
    }
    mac=1; arch=arm64 ;;
  Linux:x86_64|Linux:amd64) mac=0; arch=x86_64 ;;
  *) echo 'Slingring supports Apple Silicon macOS and x86_64 Linux only.' >&2; exit 1 ;;
esac
if [ "$mac" = 0 ]; then
  libc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || libc=
  if ! printf '%s\n' "$libc" | awk '
    NF==2 && $1=="glibc" && $2~/^[0-9]+\.[0-9]+$/ {
      split($2, version, ".")
      supported=(version[1]>2 || (version[1]==2 && version[2]>=39))
    }
    END { exit !(NR==1 && supported) }
  '; then
    echo 'Slingring on Linux requires glibc 2.39 or newer (for example, Ubuntu 24.04).' >&2
    exit 1
  fi
fi
install_dir=${CLI_INSTALL_DIR:-"$HOME/.local/bin"}
case "$install_dir" in /*) ;; *) echo 'CLI_INSTALL_DIR must be absolute' >&2; exit 1 ;; esac
target=${CLI_UPGRADE_TARGET:-"$install_dir/$cli"}
case "$target" in /*) ;; *) echo 'CLI_UPGRADE_TARGET must be absolute' >&2; exit 1 ;; esac
is_slingring() {
  [ -d "$1" ] && [ ! -L "$1" ] &&
    [ "$(plutil -extract CFBundleIdentifier raw "$1/Contents/Info.plist" 2>/dev/null)" = "$app_id" ]
}
app_dest="$HOME/Applications/$app"
link=$target
# Releases before 0.8.2 kept the CLI and the app side by side in ~/.local/bin.
legacy_app=''
if [ "$mac" = 1 ]; then
  if [ -L "$target" ]; then target=$(readlink "$target"); fi
  case "$target" in
    */"$app/$inner")
      app_dest=${target%"/$inner"}
      if [ "$link" = "$target" ]; then link="$install_dir/$cli"; fi ;;
    *)
      [ ! -L "$link" ] || { echo "$link links to something else. Remove it first." >&2; exit 1; }
      if [ -e "$target" ]; then
        legacy_app="$(dirname "$target")/$app"
        [ ! -e "$legacy_app" ] || is_slingring "$legacy_app" || {
          echo "$legacy_app is not Slingring; installation unchanged." >&2; exit 1
        }
      fi ;;
  esac
  [ ! -L "$app_dest" ] || { echo "Refusing to replace the symlink $app_dest" >&2; exit 1; }
  [ ! -e "$app_dest" ] || is_slingring "$app_dest" || { echo "$app_dest is another app" >&2; exit 1; }
elif [ -L "$target" ]; then
  echo 'Refusing to replace a symlink installation' >&2; exit 1
fi
install_dir=$(dirname "$target")
if [ "$action" = install ] && { [ -e "$target" ] || { [ "$mac" = 1 ] && [ -e "$app_dest" ]; }; }; then
  echo "$cli is installed. Use '$cli upgrade' rather than reinstalling." >&2; exit 1
fi
if [ "$action" = upgrade ] && [ ! -f "$target" ]; then
  echo "No installed CLI at $target" >&2; exit 1
fi
if [ "$action" = --check ]; then
  printf 'Installed: '
  if [ -x "$target" ]; then "$target" --version; else echo '(not installed)'; fi
  if command -v gh >/dev/null 2>&1 && GH_PROMPT_DISABLED=1 gh auth status >/dev/null 2>&1; then
    gh release view --repo amxv/slingring --json tagName --jq '.tagName'
  else
    curl --proto '=https' --tlsv1.2 -fsSIL --max-time 20 -o /dev/null \
      -w 'Latest release: %{url_effective}\n' "$repo/releases/latest"
  fi
  exit 0
fi

version=${CLI_VERSION:-}
requested=$version
if [ -z "$version" ] && command -v gh >/dev/null 2>&1; then
  version=$(gh api repos/amxv/slingring/releases/latest --jq .tag_name 2>/dev/null || true)
fi
if [ -n "$version" ]; then
  version=${version#v}
  printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo 'Invalid CLI_VERSION' >&2; exit 1; }
  base="$repo/releases/download/v$version"
else
  base="$repo/releases/latest/download"
fi
for tool in curl awk tar; do
  command -v "$tool" >/dev/null 2>&1 || { echo "$tool is required" >&2; exit 1; }
done
umask 077
stage=$(mktemp -d "${TMPDIR:-/tmp}/$cli-install.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT HUP INT TERM
download_asset() {
  name=$1
  destination=$2
  if command -v gh >/dev/null 2>&1 && GH_PROMPT_DISABLED=1 gh auth status >/dev/null 2>&1; then
    if [ -n "$version" ]; then
      GH_PROMPT_DISABLED=1 gh release download "v$version" --repo amxv/slingring --pattern "$name" --output "$destination"
    else
      GH_PROMPT_DISABLED=1 gh release download --repo amxv/slingring --pattern "$name" --output "$destination"
    fi
  else
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "$base/$name" -o "$destination" || {
      echo 'Release download failed. Check network and release availability; private releases also require an authenticated gh CLI with repository access.' >&2
      return 1
    }
  fi
}
if [ "$mac" = 1 ]; then
  asset="${binary}_darwin_${arch}.tar.gz"
else
  archive_prefix="${binary}-x86_64-unknown-linux-gnu"
  asset="$archive_prefix.tar.xz"
fi
if [ "$mac" = 1 ] && [ -z "$certificate" ]; then echo 'There is no Mac release yet' >&2; exit 1; fi
if [ -n "${CLI_DOWNLOAD_BASE:-}" ]; then
  # release-mac.sh installs from a local folder before it publishes.
  download_asset() { curl --proto '=https,file' -fsSL "$CLI_DOWNLOAD_BASE/$1" -o "$2"; }
elif [ "$mac" = 1 ] && [ -z "$requested" ]; then
  # A release can be out for Linux before its Mac download is: use the newest one that has it.
  curl --proto '=https' --tlsv1.2 -fsSL --max-time 30 \
    'https://api.github.com/repos/amxv/slingring/releases?per_page=20' -o "$stage/releases.json"
  version=$(tr ',' '\n' <"$stage/releases.json" | awk -v asset="$asset" -F '"' '
    /"tag_name":/ { tag=$4 }
    /"name":/ && index($0, "\"" asset "\"") { print tag; exit }')
  version=${version#v}
  [ -n "$version" ] || { echo 'There is no Mac release yet' >&2; exit 1; }
  base="$repo/releases/download/v$version"
fi
download_asset "$asset.sha256" "$stage/sums"
download_asset "$asset" "$stage/$asset"
expected=$(awk 'NF { n++; value=$1 } END { if (n == 1) print value }' "$stage/sums")
printf '%s' "$expected" | grep -Eq '^[[:xdigit:]]{64}$' || { echo 'Missing or ambiguous release checksum' >&2; exit 1; }
if command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 "$stage/$asset" | awk '{print $1}')
else
  actual=$(sha256sum "$stage/$asset" | awk '{print $1}')
fi
[ "$actual" = "$expected" ] || { echo 'Checksum mismatch; installation unchanged' >&2; exit 1; }

if [ "$mac" = 0 ]; then
  # Validate every archive entry before extracting only the exact executable.
  # cargo-dist may use its named root directory; reject mixed layouts.
  tar --quoting-style=escape -tJf "$stage/$asset" > "$stage/members"
  member=$(awk -v bare="$cli" -v nested="$archive_prefix/$cli" '
    $0 == bare || $0 == nested { n++; selected=$0 }
    END { if (n==1) print selected }
  ' "$stage/members")
  [ -n "$member" ] || { echo 'Missing or ambiguous Linux CLI archive member.' >&2; exit 1; }
  prefix=${member%"$cli"}
  awk -v prefix="$prefix" -v cli="$cli" '
    {
      if (++seen[$0]>1) bad=1
      if (prefix!="" && $0==prefix) next
      if ($0!=prefix cli && $0!=prefix "LICENSE" && $0!=prefix "README.md") bad=1
    }
    END { exit bad }
  ' "$stage/members" || { echo 'Unsafe Linux CLI archive members.' >&2; exit 1; }
  tar --quoting-style=escape -tvJf "$stage/$asset" > "$stage/types"
  awk -v prefix="$prefix" -v cli="$cli" '
    {
      name=$NF; type=substr($0,1,1)
      if (++seen[name]>1) bad=1
      if (prefix!="" && name==prefix && type=="d") next
      if (type!="-" || (name!=prefix cli && name!=prefix "LICENSE" && name!=prefix "README.md")) bad=1
    }
    END { exit bad || !seen[prefix cli] }
  ' "$stage/types" || { echo 'Unsafe Linux CLI archive entries.' >&2; exit 1; }
  mkdir -p "$install_dir"
  install_lock="$install_dir/.$cli-install.lock"
  mkdir "$install_lock" || { echo 'Another installation is running or was interrupted.' >&2; exit 1; }
  staged=$(mktemp -d "$install_dir/.$cli-stage.XXXXXXXX") || { rmdir "$install_lock"; exit 1; }
  running=0
  committed=0
  cleanup_linux() {
    result=$?
    trap - EXIT HUP INT TERM
    if [ "$committed" = 0 ]; then
      if [ "$action" = upgrade ] && [ -f "$staged/previous" ] && [ ! -e "$staged/$cli" ]; then
        if ! mv -fT -- "$staged/previous" "$target"; then
          printf 'Could not restore previous CLI; backup retained at %s/previous\n' "$staged" >&2
          rm -rf "$stage"
          rmdir "$install_lock"
          exit 1
        fi
      elif [ "$action" = install ] && [ "$target" -ef "$staged/$cli" ]; then
        rm -f -- "$target"
      fi
    fi
    if [ "$running" = 1 ]; then
      "$target" service start >/dev/null || {
        echo 'The service did not restart. Run slingring service start.' >&2
        result=1
      }
    fi
    rm -rf "$stage" "$staged"
    rmdir "$install_lock"
    exit "$result"
  }
  trap cleanup_linux EXIT
  trap 'exit 1' HUP INT TERM
  [ ! -L "$target" ] || { echo 'Refusing to replace a symlink installation.' >&2; exit 1; }
  tar -xOJf "$stage/$asset" -- "$member" > "$staged/$cli"
  [ "$(od -An -t u1 -N 6 "$staged/$cli" | xargs)" = '127 69 76 70 2 1' ] &&
    [ "$(od -An -t u1 -j 18 -N 2 "$staged/$cli" | xargs)" = '62 0' ] || {
    echo 'Release CLI is not x86_64 ELF; installation unchanged.' >&2; exit 1
  }
  chmod 755 "$staged/$cli"
  staged_version=$("$staged/$cli" --version)
  printf '%s\n' "$staged_version" | grep -Eq '^slingring [0-9]+\.[0-9]+\.[0-9]+$' &&
    { [ -z "$version" ] || [ "$staged_version" = "slingring $version" ]; } || {
    echo 'Unexpected staged CLI version; installation unchanged.' >&2; exit 1
  }
  if [ "$action" = upgrade ]; then
    command -v python3 >/dev/null 2>&1 || { echo 'python3 is required to verify upgrade readiness.' >&2; exit 1; }
    # Do not infer idle from missing/unavailable status or from socket absence.
    read_idle() {
      "$target" status --json > "$stage/status.json" || return 1
      python3 - "$stage/status.json" <<'PY_STATUS'
import json
import sys

def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate status field")
        result[key] = value
    return result

try:
    with open(sys.argv[1], "rb") as source:
        data = source.read(65537)
    if len(data) > 65536:
        raise ValueError
    status = json.loads(data, object_pairs_hook=unique)
    if status["status_available"] is not True or status["browser_busy"] is not False:
        raise ValueError
    for key in ("active_tasks", "queued_tasks", "starting_tasks"):
        if type(status[key]) is not int or status[key] != 0:
            raise ValueError
    running = status["running"]
    if running is True:
        pid = status["pid"]
        if type(pid) is not int or not 0 < pid <= 2147483647:
            raise ValueError
        print(pid)
    elif running is False:
        print(0)
    else:
        raise ValueError
except (OSError, ValueError, KeyError, TypeError):
    sys.exit(1)
PY_STATUS
    }
    pid=$(read_idle) || {
      echo 'Service idle state could not be verified; installation unchanged.' >&2; exit 1
    }
    cp -p -- "$target" "$staged/previous"
    if [ "$pid" != 0 ]; then
      [ "/proc/$pid/exe" -ef "$target" ] || {
        echo 'Running daemon does not match this installation; installation unchanged.' >&2; exit 1
      }
      running=1
      "$target" service stop >/dev/null
      attempt=0
      while [ "/proc/$pid/exe" -ef "$target" ]; do
        [ "$attempt" -lt 120 ] || { echo 'Daemon did not exit; installation unchanged.' >&2; exit 1; }
        sleep 0.25
        attempt=$((attempt + 1))
      done
    fi
    [ "$(read_idle)" = 0 ] || { echo 'Service is not stopped; installation unchanged.' >&2; exit 1; }
  fi
  "$staged/$cli" browser install >/dev/null
  if [ "$action" = upgrade ]; then
    mv -fT -- "$staged/$cli" "$target"
  else
    # Refuse to overwrite an installation created while staging the release.
    ln -T -- "$staged/$cli" "$target"
  fi
  [ "$("$target" --version)" = "$staged_version" ] || {
    echo 'Installed CLI failed verification; restoring previous installation.' >&2; exit 1
  }
  committed=1
  printf 'Installed %s at %s\n' "$cli" "$target"
  exit 0
fi

# --- macOS ---
mkdir "$stage/unpacked"
tar -tzf "$stage/$asset" >"$stage/members"
while IFS= read -r entry; do
  case "$entry" in
    /*|../*|*/../*|*/..) echo "Unsafe archive member: $entry" >&2; exit 1 ;;
    "$app"|"$app/"|"$app/"*|LICENSE) ;;
    *) echo "Unexpected archive member: $entry" >&2; exit 1 ;;
  esac
done <"$stage/members"
tar -xzf "$stage/$asset" -C "$stage/unpacked"
[ -z "$(find "$stage/unpacked" -type l -print -quit)" ] || { echo 'Archive symlinks are not allowed' >&2; exit 1; }
fresh="$stage/unpacked/$app"
# The checksum only shows that the download is complete. The certificate shows who built it.
verify() {
  codesign --verify --deep --strict "$1" &&
    codesign --verify --strict -R="identifier \"$app_id\" and certificate leaf = H\"$certificate\"" "$1" &&
    codesign --verify --strict -R="identifier \"$cli_id\" and certificate leaf = H\"$certificate\"" "$1/$inner"
}
verify "$fresh" || { echo "$app is not signed with Slingring's release certificate; installation unchanged" >&2; exit 1; }
if [ -d "$app_dest" ]; then
  # What macOS itself compares before it keeps permissions. Development builds have no fixed identity.
  identity=$(codesign -d -r- "$app_dest" 2>/dev/null | sed -n 's/^designated => //p')
  [ -z "$identity" ] || codesign --verify --strict -R="$identity" "$fresh" || {
    echo "The new $app is signed differently from the installed one; installation unchanged" >&2; exit 1
  }
fi
"$fresh/Contents/MacOS/$app_exec" --check
fresh_version=$("$fresh/$inner" --version)
[ -z "$version" ] || [ "$fresh_version" = "$cli $version" ] || {
  echo "The download contains $fresh_version, not $version" >&2; exit 1
}
# Install the verified browser dependency BEFORE touching the working installation.
"$fresh/$inner" browser install >/dev/null

apps_dir=$(dirname "$app_dest")
link_dir=$(dirname "$link")
mkdir -p "$apps_dir" "$link_dir"
swap=$(mktemp -d "$apps_dir/.$cli-install.XXXXXXXX")
backup=''
[ -z "$legacy_app" ] || backup=$(mktemp -d "$link_dir/.$cli-backup.XXXXXXXX")
cp -R "$fresh" "$swap/$app"

old_app=${legacy_app:-"$app_dest"}
old_cli=$target
app_program="$old_app/Contents/MacOS/$app_exec"
launch() { /usr/bin/open -n -g "$1" --args --after-upgrade; }
app_pids() {
  /bin/ps -axww -o uid= -o pid= -o command= 2>/dev/null |
    /usr/bin/awk -v uid="$(id -u)" -v executable="$app_program" '
      $1 == uid {
        pid=$2; $1=""; $2=""; sub(/^[[:space:]]+/, "")
        if ($0 == executable || $0 == executable " --after-upgrade") print pid
      }'
}
service_pids() {
  # Only this user's *installed* Slingring daemon, started by its real path or through the link. The
  # socket may disappear just before the process fully exits, so wait for the executable to stop.
  /bin/ps -axww -o uid= -o pid= -o command= 2>/dev/null |
    /usr/bin/awk -v uid="$(id -u)" -v executable="$target" -v link="$link" '
      $1 == uid {
        pid=$2; $1=""; $2=""; sub(/^[[:space:]]+/, "")
        for (i=0; i<2; i++) {
          program = i ? link : executable
          if ($0 == program " daemon" || $0 == program " daemon --ephemeral") { print pid; break }
        }
      }'
}
was_running=0
service_running=0
login_item=''
committed=0
restore() {
  # Put back whatever was moved away. Runs on every early exit, also an interruption.
  if [ "$committed" = 0 ]; then
    if [ -d "$swap/previous.app" ]; then rm -rf "$app_dest"; mv "$swap/previous.app" "$app_dest"
    elif [ -e "$swap/placed" ]; then rm -rf "$app_dest"; fi
    if [ -n "$backup" ]; then
      if [ -f "$backup/old-cli" ]; then rm -f "$link"; mv "$backup/old-cli" "$link"; fi
      if [ -d "$backup/old.app" ]; then rm -rf "$legacy_app"; mv "$backup/old.app" "$legacy_app"; fi
      if [ "$login_item" = moved ]; then "$app_program" --login-item-on >/dev/null 2>&1 || true; fi
    fi
    if [ "$was_running" = 1 ] && [ -d "$old_app" ]; then launch "$old_app" >/dev/null 2>&1 || true; fi
    if [ "$service_running" = 1 ]; then "$old_cli" service start >/dev/null 2>&1 || true; fi
  fi
  rm -rf "$stage" "$swap" ${backup:+"$backup"}
}
trap restore EXIT
trap 'exit 1' HUP INT TERM

if [ "$action" = upgrade ]; then
  state=$("$target" status --json)
  if printf '%s' "$state" | grep -Eq '"active_tasks":[1-9][0-9]*'; then
    echo 'A task is active. Let it finish before upgrading; installation unchanged.' >&2; exit 1
  fi
  if printf '%s' "$state" | grep -q '"running":true'; then
    service_running=1
    "$target" service stop >/dev/null
  fi
  attempt=0
  while [ -n "$(service_pids)" ] && [ "$attempt" -lt 120 ]; do
    sleep 0.25
    attempt=$((attempt + 1))
  done
  if [ -n "$(service_pids)" ]; then
    echo 'Slingring daemon did not fully exit; installation unchanged. Try upgrading again when it has stopped.' >&2
    exit 1
  fi
fi
if [ -n "$(app_pids)" ]; then
  was_running=1
  for pid in $(app_pids); do kill -TERM "$pid" 2>/dev/null || true; done
  attempt=0
  while [ -n "$(app_pids)" ] && [ "$attempt" -lt 30 ]; do sleep 0.1; attempt=$((attempt + 1)); done
  [ -z "$(app_pids)" ] || { echo 'Menu bar app did not exit; nothing was replaced' >&2; exit 1; }
fi

if [ -n "$legacy_app" ]; then
  # macOS ties the menu bar's login item to the app's place, so the old copy gives it up and the new
  # one takes it. An item the user turned off or denied stays that way.
  if [ -x "$app_program" ]; then
    item=$("$app_program" --login-item-status 2>/dev/null || true)
    case "$item" in
      *'"state":"enabled"'*) login_item=moved; "$app_program" --login-item-off >/dev/null || true ;;
      *'"state":"requires_approval"'*) login_item=denied ;;
    esac
  fi
  if [ -d "$legacy_app" ]; then mv "$legacy_app" "$backup/old.app"; fi
  mv "$link" "$backup/old-cli"
fi
if [ -d "$app_dest" ]; then mv "$app_dest" "$swap/previous.app"; fi
: >"$swap/placed"
if ! mv "$swap/$app" "$app_dest" || ! verify "$app_dest"; then
  echo 'Install failed; restored the previous version' >&2; exit 1
fi
# The service and the update job start the CLI at this path, so they keep working through the link.
if [ -n "$legacy_app" ] || [ "$action" = install ]; then ln -sfn "$app_dest/$inner" "$link"; fi
target="$app_dest/$inner"
[ "$("$target" --version)" = "$fresh_version" ] || { echo 'Install failed; restored the previous version' >&2; exit 1; }
committed=1
case "$login_item" in
  moved)
    "$app_dest/Contents/MacOS/$app_exec" --login-item-on >/dev/null ||
      echo 'The menu bar no longer opens at login. Turn it on with: slingring login menu-bar on' >&2 ;;
  denied) "$target" login menu-bar off >/dev/null || true ;;
esac
printf 'Installed %s in %s\n' "$fresh_version" "$app_dest"
if [ -n "$legacy_app" ]; then printf 'Moved here from %s; %s is now a link.\n' "$link_dir" "$link"; fi
# New installs default both login settings to on. For upgrades, the CLI
# migrates legacy service-uninstall choices and leaves managed opt-outs alone.
# Registration failures (including macOS approval requirements) are reported
# without rolling back an otherwise verified replacement.
setup=''
if [ "$action" = upgrade ]; then setup=--upgrade; fi
if ! "$target" login setup $setup; then
  echo 'Login settings were not fully configured. Inspect with: slingring login status' >&2
fi
if [ "${CLI_NO_LAUNCH:-0}" != 1 ] && { [ "$was_running" = 1 ] || [ "${CLI_LAUNCH_MENU_BAR:-1}" = 1 ]; }; then
  launch "$app_dest" || echo "Installed successfully, but could not launch $app; open it manually." >&2
fi
if [ "$service_running" = 1 ]; then
  "$target" service start >/dev/null ||
    echo 'Updated successfully, but the service did not restart. Run slingring service start.' >&2
fi

if [ "$action" = install ]; then
  case ":$PATH:" in *":$link_dir:"*) ;; *) printf 'Add %s to your PATH to run %s\n' "$link_dir" "$cli" ;; esac
  printf '\nChoose the Chrome profile signed into ChatGPT:\n'
  printf '  Menu bar → Configure → Chrome Profile\n'
  printf '  Or: %s profile list\n      %s profile use "PROFILE NAME"\n' "$cli" "$cli"
  printf '\nStart a chat:\n  %s new-task "Your prompt"\n' "$cli"
fi
