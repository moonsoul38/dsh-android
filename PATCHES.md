# Termux compatibility patches

The release package is generated from the published `@deepseek-ai/dsh` npm package. The build applies these Android-specific changes before packing:

1. **koffi `statx` fallback**
   Android defines `__linux__`, but its Bionic `statx` declarations conflict with koffi's Linux code path. Android is excluded from that branch so koffi uses its existing `fstatat`/`fstat` implementation.
2. **koffi process helper on API 24**
   Bionic only exposes `posix_spawn` file actions from API 28, while the package targets API 24. Koffi's internal command helper is disabled with `ENOSYS` below API 28; dsh's FFI path does not call this helper.
3. **koffi native build**
   The npm package has no Android ARM64 prebuild. It is compiled with Android NDK, API 24, ARM64 and the shared C++ runtime. Node-API symbols remain unresolved in the shared object so Android's dynamic loader can bind them from the Node process when the addon is loaded.
4. **node-pty native build**
   The npm package has no `prebuilds/android-arm64/pty.node`. It is cross-compiled with node-gyp and the NDK, then copied into that npm-whitelisted prebuild directory so the final tarball retains it. The Linux-only `-lutil` link is disabled because Android provides the PTY APIs through Bionic.
5. **sharp WASM runtime**
   Sharp has no Android native package. `@img/sharp-wasm32` is included and sharp automatically falls back to it.
6. **esbuild Android binary**
   `@esbuild/android-arm64` is included explicitly because optional dependency resolution on a Linux Actions host would otherwise select the host binary.
7. **HMR startup guard**
   Older upstream launchers include a Cordis HMR path that requires Node's `--expose-internals`, which cannot be passed through `NODE_OPTIONS`. The patch guards that optional watcher when it is present; newer upstream launchers that no longer ship the patch-file watcher are accepted without this compatibility patch.
8. **session publication without hard links**
   Android application sandboxes reject `link(2)` with `EACCES`. Initial JSONL session publication uses same-directory `rename(2)` on Android and retains hard-link publication on other POSIX platforms.
9. **Node-API require-builtin addon**
   `node-addon-require-builtin` publishes prebuilds for darwin, linux-gnu/musl and win32, but not android-arm64. The build compiles its Node-API backend from the pinned `dsh-node-addon-require-builtin` source (`a58d3599a2e551d7d706d1ff796c9fd4bbaff63c`, N-API 9, `NARB_PRODUCT=require-builtin`) with the Android NDK and installs it at `node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`. The package manifest is widened so the local build survives bundling.
10. **Android flock binding**
   `@deepseek-ai/node-addon-system` only enables its `flock` module on Linux and Darwin. The build compiles its bundled `src/flock.c` for Android arm64 into `node_modules/@deepseek-ai/node-addon-system-android-arm64/bin/system.node` with a matching `package.json`, and `lib/flock.js` is patched to accept `android`. This fixes session locking reporting `flock is not supported on android-arm64`.
11. **Complete peer-dependency tree**
   npm may omit required peer dependencies depending on its version/flags, making boot fail with `Cannot find package` for packages such as `@deepseek-ai/dsh-llm-deepseek`, `@deepseek-ai/dsh-bash-local` and `@deepseek-ai/dsh-session-query`. The build scans for missing non-optional peers and installs them; the verifier refuses a package with any missing peer.
12. **Offline package verification**
   `verify-package.mjs` checks the required native addon files and that they are AArch64 ELF objects, checks the flock/Android patch marker, checks the peer tree is complete, and the build asserts that every native addon is present in the final tarball. The tarball is packed directly with `tar` (without node-pty build leftovers) because `npm pack` dropped auto-installed peer dependencies; the build rejects hard links because Android app storage cannot extract them.
13. **Browser login cookie for Android intent launches**
   `dsh web` prints a tokenized launch URL, and `open` hands it to Android's browser through an intent. Chromium classifies that navigation as cross-site, so a session cookie carrying `SameSite=Strict` is withheld on the 303 redirect after the token exchange and the auto-opened tab lands on 403/401. The build changes the browser-session cookie in `dsh-host-authentication-token` and `dsh-client-remote-connection` to `SameSite=Lax`, which still blocks cross-site fetch/XHR/form POST while allowing the top-level GET redirect. This is the same workaround the old glibc package carried.
14. **Attachment storage durability and hard-link fallback**
   Android app UIDs cannot open execute-only ancestors such as `/data/data`, `/data` or `/` for `fsync`, and SELinux denies `link(2)` in app storage (`EACCES`). `dsh-attachment-local` now treats an unreadable ancestor directory in `syncDirectory` as the durability boundary instead of failing, publishes staged objects with `rename` when `link` is denied, and copies immutable objects into an exclusive alias file (`writeFile(..., { flag: "wx" })`) for aliases. Without this, reading any image via `read_image` or uploading attachments failed with `EACCES: permission denied, open '/data/data'` or a link error.
15. **Global Termux environment prompt for every preset**
   `dsh-system-prompt` registers a built-in global section `termux:environment` (order halfway between `PLAN_POLICY` and `TOOL_BASH`, `interpolate: false`) so every agent preset — standard, cordis, web, headless, TUI — receives the Termux environment contract without an extra preset/plugin bundle. The section text is read from `$DSH_HOME/termux-environment.md` (default `~/.dsh/termux-environment.md`) on each assembly; when the file is missing the harness creates it with the generic default content from `scripts/termux-environment.default.md` (embedded into the patched module). Users can edit the Markdown file freely; an empty file disables the section.
16. **Legacy Termux preset compatibility**
   `dsh-agent-preset-registry` maps the retired local preset ids `termux` → `standard` and `termux-cordis` → `cordis` when folding headers/selection events, reading cached projections, resolving requested/default/selected ids and reading preset documents. This keeps existing conversations working after the old local preset bundle is removed and before/while their logs are migrated.

Every source replacement is guarded by an exact one-match assertion. An upstream refactor therefore fails the workflow for review instead of silently producing an unpatched release.
