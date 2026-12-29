#!/usr/bin/env bash
# CloseCode (see FORK.md): builds the macOS app (.dmg) or the Linux packages (.AppImage, .deb, .rpm) for this machine.
#
#   bash script/fork/build-unix.sh [--version 0.1.0] [--out dist/fork] [--skip-web] [--skip-server] [--skip-engines]
#
# The counterpart of build-windows.ps1, with the same identity and the same folders apart from an OpenCode's:
# 1. the page a phone opens (packages/desktop/apps/web), embedded in the server; --skip-web embeds the one in target/web;
# 2. the server (packages/cli), which the app runs rather than OpenCode's published CLI;
# 3. the built-in browser and Office engines, which no server publishes for CloseCode; --skip-engines builds without them;
# 4. the app, through OpenCode's own packaging scripts (packages/desktop/apps/desktop/scripts).
#
# Requires Bun, jq, CMake, Ninja, Rust (toolchain from packages/desktop/rust-toolchain.toml) and, for the web page, PowerShell 7
# and wasm-bindgen; on macOS the Xcode command line tools, on Linux the packages .github/workflows/fork-build.yml installs.
# The macOS app is signed ad hoc, without an Apple certificate: macOS asks the user to allow it the first time.
set -euo pipefail

version=0.1.0
out=dist/fork
web=1
server=1
engines=1
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --skip-web) web=0; shift ;;
    --skip-server) server=0; shift ;;
    --skip-engines) engines=0; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

root=$(cd "$(dirname "$0")/../.." && pwd)
desktop=$root/packages/desktop
cd "$root"
mkdir -p "$out"
out=$(cd "$out" && pwd)
case "$(uname -s)" in
  Darwin) os=macos ;;
  Linux) os=linux ;;
  *) echo "build-unix.sh runs on macOS or Linux; on Windows use build-windows.ps1" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  *) arch=x64 ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

sha256() {
  if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# Zig as the C compiler and linker, so the programs start on glibc 2.31 and later. The setup script hands its variables to
# later steps of a workflow through a file; this script reads them at once.
use_zig() {
  [ "$os" = linux ] || return 0
  GITHUB_ENV=$work/zig.env RUNNER_TEMP="${RUNNER_TEMP:-$work}" bash "$desktop/scripts/setup-linux-zig-cc.sh" --mode "$1"
  while IFS='=' read -r name value; do export "$name=$value"; done < "$work/zig.env"
  rm "$work/zig.env"
}

# OpenCode's script leaves the macOS browser engine unsigned, for its own certificate. Signed ad hoc here, inside out.
macos_browser_engine() {
  local dir=$1 app="$work/browser/OpenCode Browser Engine.app" cef revision name part
  bash "$desktop/apps/browser-engine/scripts/package-release.sh" --arch "$arch" --assemble-only "$work/browser.zip"
  ditto -x -k "$work/browser.zip" "$work/browser"
  codesign --force --deep --sign - "$app/Contents/Frameworks/Chromium Embedded Framework.framework"
  for part in "$app"/Contents/Frameworks/*.app; do codesign --force --sign - "$part"; done
  codesign --force --sign - "$app"
  codesign --verify --deep --strict "$app"
  cef=$(grep -A1 '^name = "cef-dll-sys"$' "$desktop/apps/browser-engine/Cargo.lock" | sed -n 's/^version = ".*+\(.*\)"$/\1/p')
  revision=$(sed -n 's/^pub const ENGINE_REVISION: u32 = \([0-9]*\);$/\1/p' "$desktop/crates/browser-pane/src/installer.rs")
  name=OpenCode-Browser-Engine-$cef.$revision-macos-$arch.zip
  ditto -c -k --norsrc --keepParent "$app" "$dir/$name"
  jq -n --arg version "$cef-$revision" --arg target "macos-$arch" --arg name "$name" \
    --arg sha "$(sha256 "$dir/$name")" --argjson size "$(stat -f %z "$dir/$name")" \
    '{schema:1,artifact:"browser-engine",release:{version:$version,targets:{($target):{url:$name,size:$size,sha256:$sha}}}}' > "$dir/index.json"
}

if [ "$web" = 1 ]; then
  echo "== Building the web page ($(date +%H:%M))"
  # The fork's plugins and languages put the module a little over OpenCode's own size budget.
  (cd "$desktop" && WASM_BUDGET_RAW_MB=${WASM_BUDGET_RAW_MB:-36} pwsh -NoProfile -File scripts/web.ps1 -NoServe)
fi

export OPENCODE_VERSION=$version
# Otherwise the branch's name: another registration file and database than the app reads.
export OPENCODE_CHANNEL=local
if [ "$server" = 1 ]; then
  echo "== Building the server ($(date +%H:%M))"
  (cd packages/cli && bun run script/build.ts --single --baseline)
fi
cli=$(ls -t packages/cli/dist/*/bin/opencode 2> /dev/null | head -n 1 || true)
[ -n "$cli" ] || { echo "no opencode under packages/cli/dist" >&2; exit 1; }
export OPENCODE_RUNE_CLI_BIN=$root/$cli
"$OPENCODE_RUNE_CLI_BIN" --version

if [ "$engines" = 1 ]; then
  for engine in browser office; do
    echo "== Building the $engine engine ($(date +%H:%M))"
    dir=$desktop/apps/$engine-engine/target/package
    rm -rf "$dir"
    mkdir -p "$dir"
    if [ "$engine-$os" = browser-macos ]; then
      macos_browser_engine "$dir"
    else
      # In a shell of its own: the app links with other Zig settings.
      (use_zig standalone && bash "$desktop/apps/$engine-engine/scripts/package-$os.sh" --arch "$arch" "$dir")
    fi
    # Read beside the executable: Contents/MacOS in the macOS app, usr/bin in the Linux packages.
    folder=../Resources/engines
    [ "$os" = macos ] || folder=../share/closecode/engines
    name=$(echo "$engine" | tr '[:lower:]' '[:upper:]')
    export "OPENCODE_${name}_ENGINE_SOURCE=app:$folder/$engine/index.json"
    export "OPENCODE_${name}_ENGINE_TRUST=sha256:$(jq -er ".release.targets[\"$os-$arch\"].sha256" "$dir/index.json")"
    CLOSECODE_ENGINES="${CLOSECODE_ENGINES:+$CLOSECODE_ENGINES;}$engine=$dir"
  done
  export CLOSECODE_ENGINES
fi

echo "== Packaging the desktop app ($(date +%H:%M))"
export OPENCODE_RUNE_VERSION=$version
# A channel other than stable, beta or dev: no OpenCode release feed, no official defaults.
export OPENCODE_RUNE_BUILD_CHANNEL=local
export OPENCODE_RUNE_WINDOW_TITLE=CloseCode OPENCODE_RUNE_APP_NAME=CloseCode OPENCODE_RUNE_PRODUCT_NAME=CloseCode
export OPENCODE_RUNE_PUBLISHER=CloseCode OPENCODE_RUNE_EXECUTABLE=CloseCode OPENCODE_RUNE_SLUG=closecode
export OPENCODE_RUNE_BUNDLE_ID=dev.closecode.desktop OPENCODE_RUNE_URL_SCHEME=closecode
export OPENCODE_RUNE_SERVICE_FILE=service-local.json
export OPENCODE_RUNE_HOMEPAGE=https://github.com/misere256/closecode
export OPENCODE_RUNE_MAINTAINER="misere256 <misere256@users.noreply.github.com>"
# Thin LTO, as build-windows.ps1 -Fast: the full one needs more memory than a GitHub machine has.
export OPENCODE_RUNE_PROFILE=release-thin

if [ "$os" = macos ]; then
  OPENCODE_RUNE_PGO_USE=0 OPENCODE_RUNE_ICON="$desktop/apps/desktop/assets/icon.icns" OPENCODE_RUNE_SYMBOLS="$work" \
    bash "$desktop/apps/desktop/scripts/build-app.sh" "$work/dmg"
  codesign --verify --deep --strict "$work/dmg/CloseCode.app"
  "$work/dmg/CloseCode.app/Contents/MacOS/CloseCode" --version
  ln -s /Applications "$work/dmg/Applications"
  dmg=$out/CloseCode-$version-macos-$arch.dmg
  # hdiutil fails now and then on a busy machine ("Resource busy").
  for attempt in 1 2 3; do
    hdiutil create -volname CloseCode -srcfolder "$work/dmg" -ov -format UDZO "$dmg" && break
    [ "$attempt" != 3 ] || exit 1
    sleep 10
  done
else
  use_zig desktop
  (cd "$desktop" && cargo build --profile "$OPENCODE_RUNE_PROFILE" --locked -p opencode-desktop --no-default-features --features embed-plugins,knobs,office,perf-monitor)
  bash "$desktop/apps/desktop/scripts/package-linux.sh" "${CARGO_TARGET_DIR:-$desktop/target}/$OPENCODE_RUNE_PROFILE/opencode-desktop" "$work/linux"
  for file in "$work/linux/OpenCode-Rune-$version-"*; do
    mv "$file" "$out/$(basename "$file" | sed 's/^OpenCode-Rune-/CloseCode-/')"
  done
fi
echo "== Done ($(date +%H:%M)): $out"
