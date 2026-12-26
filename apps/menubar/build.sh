#!/usr/bin/env bash
# Builds and signs the menu bar app for Apple silicon, with the CLI inside it.
#   apps/menubar/build.sh OUTPUT.app X.Y.Z CLI_BINARY
# With MACOS_SIGNING_KEY (a PEM file) it signs with the project's release certificate, so macOS sees
# every release as the same app and keeps its permissions. Without it, the build is ad-hoc signed and
# is for local development only.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
source_dir="$root/apps/menubar"
[[ $# -eq 3 ]] || { sed -n '3p' "$0" >&2; exit 2; }
output="$1"
version="$2"
cli="$3"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Expected X.Y.Z release version" >&2; exit 2; }
[[ "$output" = /*.app ]] || { echo "App output must be an absolute .app path" >&2; exit 2; }
[[ "$(lipo -archs "$cli")" == arm64 ]] || { echo "$cli is not built for Apple silicon" >&2; exit 1; }

rm -rf "$output"
mkdir -p "$output/Contents/MacOS" "$output/Contents/Helpers"
cp "$source_dir/Info.plist" "$output/Contents/Info.plist"
for key in CFBundleShortVersionString CFBundleVersion AppReleaseVersion; do
  /usr/libexec/PlistBuddy -c "Set :$key $version" "$output/Contents/Info.plist"
done
/usr/bin/swiftc -swift-version 6 -O -target arm64-apple-macos13.0 \
  "$source_dir/Sources/main.swift" \
  "$source_dir/Sources/SubscriptionPresentation.swift" \
  "$source_dir/Sources/TaskPresentation.swift" \
  "$source_dir/Sources/LoginRegistration.swift" \
  "$source_dir/Sources/LoginPresentation.swift" \
  -o "$output/Contents/MacOS/slingring-menubar"
strip -S -x "$output/Contents/MacOS/slingring-menubar"
install -m 755 "$cli" "$output/Contents/Helpers/slingring"

app_id=com.amxv.slingring.menubar
cli_id=com.amxv.slingring.cli
if [[ -n "${MACOS_SIGNING_KEY:-}" ]]; then
  # rcodesign signs with a key file, so no keychain or Apple account is involved.
  tool=0.29.0
  tool_sha256=d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d
  tools="$HOME/Library/Caches/apple-codesign-$tool"
  rcodesign="$tools/apple-codesign-$tool-macos-universal/rcodesign"
  if [[ ! -x "$rcodesign" ]]; then
    download="$(mktemp -d)"
    trap 'rm -rf "$download"' EXIT
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$download/tool.tar.gz" \
      "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F$tool/apple-codesign-$tool-macos-universal.tar.gz"
    echo "$tool_sha256  $download/tool.tar.gz" | shasum -a 256 -c - >/dev/null
    mkdir -p "$tools"
    tar -xzf "$download/tool.tar.gz" -C "$tools"
  fi
  certificate="$source_dir/signing/release.pem"
  "$rcodesign" sign --pem-file "$MACOS_SIGNING_KEY" --pem-file "$certificate" \
    --binary-identifier "Contents/Helpers/slingring:$cli_id" "$output" >/dev/null 2>&1 ||
    { echo "rcodesign could not sign $output" >&2; exit 1; }
  leaf="$(/usr/bin/openssl x509 -in "$certificate" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr 'A-F' 'a-f')"
  codesign --verify --strict -R="identifier \"$app_id\" and certificate leaf = H\"$leaf\"" "$output"
  codesign --verify --strict -R="identifier \"$cli_id\" and certificate leaf = H\"$leaf\"" "$output/Contents/Helpers/slingring"
  signed="release certificate"
else
  codesign --force --sign - --identifier "$cli_id" "$output/Contents/Helpers/slingring"
  codesign --force --sign - "$output"
  signed="ad-hoc, for development only"
fi
codesign --verify --deep --strict "$output"
printf 'Built %s (v%s, %s)\n' "$output" "$version" "$signed"
