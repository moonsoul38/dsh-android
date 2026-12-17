#!/usr/bin/env bash
set -euo pipefail

UPSTREAM_VERSION="${UPSTREAM_VERSION:-$(npm view @deepseek-ai/dsh version)}"
TERMUX_REVISION="${TERMUX_REVISION:-1}"
NODE_TARGET_VERSION="${NODE_TARGET_VERSION:-24.22.3}"
ANDROID_API="${ANDROID_API:-24}"
ANDROID_ABI="${ANDROID_ABI:-arm64-v8a}"
BUILD_ROOT="${BUILD_ROOT:-$PWD/build}"
PACKAGE_DIR="$BUILD_ROOT/package"
OUTPUT_DIR="$PWD/dist"
TERMUX_VERSION="${UPSTREAM_VERSION}-termux.${TERMUX_REVISION}"
NARB_COMMIT="${NARB_COMMIT:-a58d3599a2e551d7d706d1ff796c9fd4bbaff63c}"

: "${ANDROID_NDK_HOME:?ANDROID_NDK_HOME must point to an installed Android NDK}"

rm -rf "$BUILD_ROOT" "$OUTPUT_DIR"
mkdir -p "$BUILD_ROOT" "$PACKAGE_DIR" "$OUTPUT_DIR"

cat > "$BUILD_ROOT/package.json" <<JSON
{
  "name": "dsh-termux-build",
  "private": true,
  "dependencies": {
    "@deepseek-ai/dsh": "$UPSTREAM_VERSION"
  }
}
JSON

find_lock_version() {
  local package_name="$1"
  local ranges=()
  mapfile -t ranges < <(node -e '
    const lock = require(process.argv[1]);
    const packageName = process.argv[2];
    const versions = Object.entries(lock.packages)
      .filter(([path]) => path === `node_modules/${packageName}` || path.endsWith(`/node_modules/${packageName}`))
      .map(([, metadata]) => metadata.version);
    process.stdout.write([...new Set(versions)].sort().join("\n"));
  ' "$BUILD_ROOT/package-lock.json" "$package_name")
  if (( ${#ranges[@]} != 1 )); then
    echo "expected one locked $package_name version, found: ${ranges[*]}" >&2
    return 1
  fi
  printf '%s\n' "${ranges[0]}"
}

(cd "$BUILD_ROOT" && npm install --ignore-scripts --include=optional --os=android --cpu=arm64)
mapfile -t missing_peers < <(node scripts/find-missing-peers.mjs "$BUILD_ROOT")
if (( ${#missing_peers[@]} > 0 )); then
  echo "installing missing peer dependencies: ${missing_peers[*]}"
  (cd "$BUILD_ROOT" && npm install --ignore-scripts --include=optional --os=android --cpu=arm64 "${missing_peers[@]}")
fi
ESBUILD_VERSION="$(npm view @esbuild/android-arm64 version)"
SHARP_VERSION="$(find_lock_version sharp)"
mkdir -p "$BUILD_ROOT/tools"
npm install --prefix "$BUILD_ROOT/tools" --ignore-scripts "node-gyp@12.4.0" "node-addon-api@8.9.0"
test -f "$BUILD_ROOT/tools/node_modules/node-addon-api/napi.h"
(cd "$BUILD_ROOT" && npm install --ignore-scripts --no-save --force --os=android --cpu=arm64 \
  "esbuild@$ESBUILD_VERSION" \
  "sharp@$SHARP_VERSION" \
  "@esbuild/android-arm64@$ESBUILD_VERSION" \
  "@img/sharp-wasm32@$SHARP_VERSION")
node - <<NODE
const esbuildPlatform = require("$BUILD_ROOT/node_modules/@esbuild/android-arm64/package.json");
const sharpPlatform = require("$BUILD_ROOT/node_modules/@img/sharp-wasm32/package.json");
if (esbuildPlatform.version !== "$ESBUILD_VERSION") throw new Error("esbuild Android package version mismatch");
if (sharpPlatform.version !== "$SHARP_VERSION") throw new Error("sharp WASM package version mismatch");
NODE

cp -a "$BUILD_ROOT/node_modules/@deepseek-ai/dsh/." "$PACKAGE_DIR/"
mkdir -p "$PACKAGE_DIR/node_modules"
cp -a "$BUILD_ROOT/node_modules/." "$PACKAGE_DIR/node_modules/"
rm -rf "$PACKAGE_DIR/node_modules/@deepseek-ai/dsh"

node scripts/patch-dsh.mjs "$PACKAGE_DIR"

KOFFI="$PACKAGE_DIR/node_modules/koffi"
REAL_CMAKE="$(command -v cmake)"
mkdir -p "$BUILD_ROOT/cmake-wrapper"
cat > "$BUILD_ROOT/cmake-wrapper/cmake" <<WRAPPER
#!/usr/bin/env bash
set -e
if [[ "\${1:-}" == "--version" || "\${1:-}" == "--build" ]]; then
  exec "$REAL_CMAKE" "\$@"
fi
exec "$REAL_CMAKE" "\$@" \\
  -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \\
  -DANDROID_ABI="$ANDROID_ABI" \\
  -DANDROID_PLATFORM="android-$ANDROID_API" \\
  -DANDROID_STL=c++_shared
WRAPPER
chmod +x "$BUILD_ROOT/cmake-wrapper/cmake"
PATH="$BUILD_ROOT/cmake-wrapper:$PATH" node "$KOFFI/cnoke.cjs" \
  -P "$KOFFI" -D "$KOFFI/src/koffi" -t android_arm64 \
  --runtime "$NODE_TARGET_VERSION" --release

NODE_PTY="$PACKAGE_DIR/node_modules/node-pty"
NODE_HEADERS="$BUILD_ROOT/node-headers"
curl -fsSL "https://nodejs.org/download/release/v${NODE_TARGET_VERSION}/node-v${NODE_TARGET_VERSION}-headers.tar.gz" \
  | tar -xz -C "$BUILD_ROOT"
mv "$BUILD_ROOT/node-v${NODE_TARGET_VERSION}" "$NODE_HEADERS"

TOOLCHAIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
export CC="$TOOLCHAIN/aarch64-linux-android${ANDROID_API}-clang"
export CXX="$TOOLCHAIN/aarch64-linux-android${ANDROID_API}-clang++"
export AR="$TOOLCHAIN/llvm-ar"
export LD="$TOOLCHAIN/ld.lld"
export RANLIB="$TOOLCHAIN/llvm-ranlib"
export npm_config_arch=arm64
export npm_config_target_arch=arm64
export npm_config_nodedir="$NODE_HEADERS"
export GYP_DEFINES="OS=android target_arch=arm64 host_os=linux host_arch=x64 android_ndk_path=$ANDROID_NDK_HOME"

mkdir -p "$BUILD_ROOT/narb-src"
curl -fsSL "https://github.com/deepseek-ai/dsh-node-addon-require-builtin/archive/${NARB_COMMIT}.tar.gz" \
  | tar -xz -C "$BUILD_ROOT/narb-src" --strip-components=1
NARB_SRC="$BUILD_ROOT/narb-src/packages/native/src"
NARB_OUT="$PACKAGE_DIR/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64"
mkdir -p "$NARB_OUT"
NARB_SOURCES=(
  node_api_addon.cc
  debug_trace.cc
  native_types.cc
  runtime_symbol.cc
  require_builtin_probe.cc
  runtime_context/helper.cc
  runtime_context/platform.cc
  runtime_context/darwin_arm64.cc
  runtime_context/darwin_x64.cc
  runtime_context/linux_arm64.cc
  runtime_context/linux_x64.cc
  runtime_context/win32_arm64.cc
  runtime_context/win32_x64.cc
  runtime_context/win32_ia32.cc
  runtime_probe/helper.cc
  runtime_probe/platform.cc
  runtime_probe/getter_decoder.cc
  runtime_probe/posix.cc
  runtime_probe/win32_common.cc
  runtime_probe/darwin_arm64.cc
  runtime_probe/darwin_x64.cc
  runtime_probe/linux_arm64.cc
  runtime_probe/linux_x64.cc
  runtime_probe/win32_arm64.cc
  runtime_probe/win32_x64.cc
  runtime_probe/win32_ia32.cc
  runtime_context/embedder_data.cc
  runtime_context/runtime_profile.cc
  runtime_context/runtime_profile_napi.cc
  runtime_compat_napi.cc
)
NARB_SOURCE_PATHS=()
for source in "${NARB_SOURCES[@]}"; do
  NARB_SOURCE_PATHS+=("$NARB_SRC/$source")
done
"$CXX" \
  -shared -fPIC -pthread \
  -std=c++17 -Wall -Wextra -Wno-unused-parameter \
  -fno-exceptions -fvisibility=hidden \
  -DNAPI_VERSION=9 -DNARB_BACKEND=1 -DNARB_PRODUCT=1 \
  -DNAPI_DISABLE_CPP_EXCEPTIONS -DNODE_ADDON_API_DISABLE_CPP_EXCEPTIONS \
  -DNODE_GYP_MODULE_NAME=require_builtin \
  -I "$NODE_HEADERS/include/node" \
  -I "$BUILD_ROOT/tools/node_modules/node-addon-api" \
  -Wl,--unresolved-symbols=ignore-all \
  -Wl,-z,max-page-size=16384 \
  "${NARB_SOURCE_PATHS[@]}" \
  -o "$NARB_OUT/require_builtin.node"

SYSTEM_ADDON="$PACKAGE_DIR/node_modules/@deepseek-ai/node-addon-system"
SYSTEM_PKG="$PACKAGE_DIR/node_modules/@deepseek-ai/node-addon-system-android-arm64"
SYSTEM_VERSION="$(node -p "require('$SYSTEM_ADDON/package.json').version")"
mkdir -p "$SYSTEM_PKG/bin"
"$CC" \
  -shared -fPIC -O2 -std=c11 \
  -I "$NODE_HEADERS/include/node" \
  -Wl,--unresolved-symbols=ignore-all \
  -Wl,-z,max-page-size=16384 \
  -o "$SYSTEM_PKG/bin/system.node" \
  "$SYSTEM_ADDON/src/flock.c"
cat > "$SYSTEM_PKG/package.json" <<JSON
{
  "name": "@deepseek-ai/node-addon-system-android-arm64",
  "version": "$SYSTEM_VERSION",
  "description": "Android arm64 prebuilt system.node (POSIX flock) for @deepseek-ai/node-addon-system",
  "type": "commonjs",
  "main": "bin/system.node",
  "files": ["bin/system.node"],
  "license": "BSD-3-Clause"
}
JSON

cp "$NODE_PTY/binding.gyp" "$NODE_PTY/binding.gyp.upstream"
node scripts/patch-node-pty-gyp.mjs "$NODE_PTY/binding.gyp"
(cd "$NODE_PTY" && node "$BUILD_ROOT/tools/node_modules/node-gyp/bin/node-gyp.js" rebuild \
  --arch=arm64 --nodedir="$NODE_HEADERS")
mv "$NODE_PTY/binding.gyp.upstream" "$NODE_PTY/binding.gyp"
mkdir -p "$NODE_PTY/prebuilds/android-arm64"
cp "$NODE_PTY/build/Release/pty.node" "$NODE_PTY/prebuilds/android-arm64/pty.node"
rm -rf "$NODE_PTY/build"


node scripts/prepare-package.mjs "$PACKAGE_DIR" "$TERMUX_VERSION"
node scripts/verify-package.mjs "$PACKAGE_DIR" "$TERMUX_VERSION"

file "$NODE_PTY/prebuilds/android-arm64/pty.node" | grep -F "ARM aarch64"
file "$KOFFI/build/koffi/android_arm64/koffi.node" | grep -F "ARM aarch64"
file "$NARB_OUT/require_builtin.node" | grep -F "ARM aarch64"
file "$SYSTEM_PKG/bin/system.node" | grep -F "ARM aarch64"

# npm pack drops some auto-installed peer dependencies when bundling this tree.
# Pack the prepared directory directly so every dependency in the manifest is
# present in the tarball.
(cd "$BUILD_ROOT" && tar --sort=name --mtime='UTC 2020-01-01' --owner=0 --group=0 --numeric-owner \
  --hard-dereference --exclude='*/.bin' --exclude='*/.package-lock.json' \
  -czf "$OUTPUT_DIR/dsh-termux-${TERMUX_VERSION}.tgz" package)
tar -tzf "$OUTPUT_DIR/dsh-termux-${TERMUX_VERSION}.tgz" > "$BUILD_ROOT/tarball-files.txt"
if tar -tvzf "$OUTPUT_DIR/dsh-termux-${TERMUX_VERSION}.tgz" | grep -q ' link to '; then
  echo "tarball contains hard links, which Android app storage cannot extract" >&2
  exit 1
fi
node - "$PACKAGE_DIR/package.json" "$BUILD_ROOT/tarball-files.txt" <<'NODE'
const fs = require("node:fs");
const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const files = new Set(fs.readFileSync(process.argv[3], "utf8").split("\n"));
const missing = Object.keys(manifest.dependencies).filter(
  (name) => !files.has(`package/node_modules/${name}/package.json`),
);
if (missing.length > 0) {
  console.error(`tarball is missing bundled dependencies: ${missing.join(", ")}`);
  process.exit(1);
}
NODE
for expected in \
  "package/node_modules/node-pty/prebuilds/android-arm64/pty.node" \
  "package/node_modules/koffi/build/koffi/android_arm64/koffi.node" \
  "package/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node" \
  "package/node_modules/@deepseek-ai/node-addon-system-android-arm64/bin/system.node"; do
  grep -Fx "$expected" "$BUILD_ROOT/tarball-files.txt" >/dev/null \
    || { echo "missing $expected in tarball" >&2; exit 1; }
done
(cd "$OUTPUT_DIR" && sha256sum "dsh-termux-${TERMUX_VERSION}.tgz" > "dsh-termux-${TERMUX_VERSION}.tgz.sha256")
cp "$OUTPUT_DIR/dsh-termux-${TERMUX_VERSION}.tgz" "$OUTPUT_DIR/dsh-termux.tgz"
printf '%s\n' "$UPSTREAM_VERSION" > "$OUTPUT_DIR/upstream-version.txt"
printf '%s\n' "$TERMUX_VERSION" > "$OUTPUT_DIR/termux-version.txt"
