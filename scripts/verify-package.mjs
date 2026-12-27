#!/usr/bin/env node

import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { findMissingPeers } from "./peer-deps.mjs";

const [root, expectedVersion] = process.argv.slice(2);
if (!root || !expectedVersion) {
  throw new Error("usage: verify-package.mjs <package-directory> <expected-version>");
}

const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (manifest.name !== "dsh-termux" || manifest.version !== expectedVersion) {
  throw new Error(`unexpected package identity ${manifest.name}@${manifest.version}`);
}

const missingDependencies = [];
for (const dependency of Object.keys(manifest.dependencies ?? {})) {
  try {
    await access(join(root, "node_modules", dependency, "package.json"));
  } catch {
    missingDependencies.push(dependency);
  }
}
if (missingDependencies.length > 0) {
  throw new Error(`offline package is missing bundled dependencies: ${missingDependencies.join(", ")}`);
}

const required = [
  "lib/bin.js",
  "node_modules/node-pty/prebuilds/android-arm64/pty.node",
  "node_modules/koffi/build/koffi/android_arm64/koffi.node",
  "node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node",
  "node_modules/@deepseek-ai/node-addon-system-android-arm64/bin/system.node",
  "node_modules/@deepseek-ai/node-addon-system-android-arm64/package.json",
  "node_modules/@esbuild/android-arm64/bin/esbuild",
  "node_modules/@img/sharp-wasm32/lib",
];
for (const relativePath of required) {
  await access(join(root, relativePath));
}

async function assertElfArm64(relativePath) {
  const data = await readFile(join(root, relativePath));
  if (
    data.length < 64 ||
    data.readUInt32BE(0) !== 0x7f454c46 ||
    data[4] !== 2 ||
    data[5] !== 1
  ) {
    throw new Error(`${relativePath} is not a 64-bit little-endian ELF file`);
  }
  const machine = data.readUInt16LE(18);
  if (machine !== 183) {
    throw new Error(`${relativePath} is not an AArch64 ELF file (machine ${machine})`);
  }
}

for (const relativePath of [
  "node_modules/node-pty/prebuilds/android-arm64/pty.node",
  "node_modules/koffi/build/koffi/android_arm64/koffi.node",
  "node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node",
  "node_modules/@deepseek-ai/node-addon-system-android-arm64/bin/system.node",
]) {
  await assertElfArm64(relativePath);
}

const profileFiles = [];
for (const name of await (await import("node:fs/promises")).readdir(join(root, "lib"))) {
  if (!/^profile-boot-.*\.js$/.test(name)) continue;
  profileFiles.push(name);
}
if (profileFiles.length !== 1) throw new Error(`expected one profile-boot implementation, found ${profileFiles.length}`);

const profileSource = await readFile(join(root, "lib", profileFiles[0]), "utf8");

const checks = [
  [join("node_modules", "koffi", "lib", "native", "base", "base.cc"), "defined(__ANDROID__)"],
  [join("node_modules", "koffi", "lib", "native", "base", "base.cc"), "__ANDROID_API__ < 28"],
  [join("node_modules", "koffi", "src", "koffi", "CMakeLists.txt"), "--unresolved-symbols=ignore-all"],
  [join("node_modules", "@deepseek-ai", "dsh-session-persistence-jsonl", "lib", "index.js"), "process.platform === \"android\""],
  [join("node_modules", "@deepseek-ai", "node-addon-system", "lib", "flock.js"), "platform !== 'android'"],
  [join("node_modules", "@deepseek-ai", "dsh-host-authentication-token", "lib", "index.js"), "HttpOnly; SameSite=Lax"],
  [join("node_modules", "@deepseek-ai", "dsh-client-remote-connection", "lib", "index.js"), "HttpOnly; SameSite=Lax"],
  [join("node_modules", "@deepseek-ai", "dsh-attachment-local", "lib", "index.js"), "dsh-termux-android-durable-walk"],
  [join("node_modules", "@deepseek-ai", "dsh-attachment-local", "lib", "index.js"), "dsh-termux-android-link-fallback"],
  [join("node_modules", "@deepseek-ai", "dsh-system-prompt", "lib", "index.js"), "termux:environment"],
  [join("node_modules", "@deepseek-ai", "dsh-system-prompt", "lib", "index.js"), "termux-environment.md"],
  [join("node_modules", "@deepseek-ai", "dsh-system-prompt", "lib", "index.js"), "loadTermuxEnvironment"],
  [join("node_modules", "@deepseek-ai", "dsh-agent-preset-registry", "lib", "index.js"), "normalizeAgentPresetId"],
  [join("node_modules", "@deepseek-ai", "dsh-agent-preset-registry", "lib", "index.js"), "LEGACY_AGENT_PRESET_IDS"],
];
for (const [relativePath, needle] of checks) {
  const source = await readFile(join(root, relativePath), "utf8");
  if (!source.includes(needle)) throw new Error(`missing patch marker in ${relativePath}`);
  if (
    (relativePath.includes("host-authentication-token") || relativePath.includes("client-remote-connection")) &&
    source.includes("HttpOnly; SameSite=Strict")
  ) {
    throw new Error(`stale SameSite=Strict cookie attribute in ${relativePath}`);
  }
}
if (profileSource.includes("watchUserPatches(ctx") && !profileSource.includes("process.execArgv.includes(\"--expose-internals\")")) {
  throw new Error(`missing HMR startup guard in lib/${profileFiles[0]}`);
}

const missingPeers = await findMissingPeers(root);
if (missingPeers.length > 0) {
  throw new Error(`offline package is missing required peer dependencies: ${missingPeers.join(", ")}`);
}

console.log(`verified ${manifest.name}@${manifest.version}`);
