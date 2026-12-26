#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2];
if (!root) {
  throw new Error("usage: patch-dsh.mjs <dsh-package-directory>");
}

async function replaceOnce(relativePath, before, after, label) {
  const filename = join(root, relativePath);
  const source = await readFile(filename, "utf8");
  const matches = source.split(before).length - 1;
  if (matches !== 1) {
    throw new Error(`${label}: expected exactly one match in ${relativePath}, found ${matches}`);
  }
  await writeFile(filename, source.replace(before, after));
  console.log(`patched: ${label}`);
}

const koffiPath = "node_modules/koffi/lib/native/base/base.cc";
const koffiFilename = join(root, koffiPath);
const koffiSource = await readFile(koffiFilename, "utf8");
const koffiVariants = [
  [
    "#if defined(__linux__)\n    const char *pathname = filename;",
    "#if defined(__linux__) && !defined(__ANDROID__)\n    const char *pathname = filename;",
  ],
  [
    "#if defined(__linux__) && defined(STATX_TYPE) && !defined(CORE_NO_STATX)\n    const char *pathname = filename;",
    "#if defined(__linux__) && !defined(__ANDROID__) && defined(STATX_TYPE) && !defined(CORE_NO_STATX)\n    const char *pathname = filename;",
  ],
  [
    "#if defined(__linux__) && defined(STATX_TYPE)\n    {\n        const char *pathname = filename;",
    "#if defined(__linux__) && !defined(__ANDROID__) && defined(STATX_TYPE)\n    {\n        const char *pathname = filename;",
  ],
];
const koffiMatches = koffiVariants.filter(([before]) => koffiSource.split(before).length - 1 === 1);
if (koffiMatches.length !== 1) {
  throw new Error(`koffi: expected exactly one known statx condition in ${koffiPath}, found ${koffiMatches.length}`);
}
await writeFile(koffiFilename, koffiSource.replace(...koffiMatches[0]));
console.log("patched: koffi: use fstatat fallback on Android");

await replaceOnce(
  koffiPath,
  `bool ExecuteCommandLine(const char *cmd_line, const ExecuteInfo &info,
                        FunctionRef<Span<const uint8_t>()> in_func,
                        FunctionRef<void(Span<uint8_t> buf)> out_func, int *out_code)
{
    BlockAllocator temp_alloc;`,
  `bool ExecuteCommandLine(const char *cmd_line, const ExecuteInfo &info,
                        FunctionRef<Span<const uint8_t>()> in_func,
                        FunctionRef<void(Span<uint8_t> buf)> out_func, int *out_code)
{
#if defined(__ANDROID__) && __ANDROID_API__ < 28
    errno = ENOSYS;
    return false;
#else
    BlockAllocator temp_alloc;`,
  "koffi: disable command execution below Android API 28",
);

await replaceOnce(
  koffiPath,
  `    return true;
}

#endif

bool ExecuteCommandLine(const char *cmd_line, const ExecuteInfo &info,`,
  `    return true;
#endif
}

#endif

bool ExecuteCommandLine(const char *cmd_line, const ExecuteInfo &info,`,
  "koffi: close Android command execution guard",
);

await replaceOnce(
  "node_modules/koffi/src/koffi/CMakeLists.txt",
  "    target_link_options(koffi PRIVATE -Wl,--gc-sections)",
  `    target_link_options(koffi PRIVATE -Wl,--gc-sections)
    if(ANDROID)
        target_link_options(koffi PRIVATE -Wl,--unresolved-symbols=ignore-all)
    endif()`,
  "koffi: resolve Node-API symbols at module load time on Android",
);

const { readdir } = await import("node:fs/promises");
const profileBootMatches = [];
for (const name of await readdir(join(root, "lib"))) {
  if (!/^profile-boot-.*\.js$/.test(name)) continue;
  const source = await readFile(join(root, "lib", name), "utf8");
  if (source.includes("watchUserPatches(ctx")) profileBootMatches.push(join("lib", name));
}
if (profileBootMatches.length > 1) {
  throw new Error(`dsh HMR patch: expected one implementation chunk, found ${profileBootMatches.length}`);
}
if (profileBootMatches.length === 1) {
  const [profileBoot] = profileBootMatches;
  await replaceOnce(
    profileBoot,
    `\t\tif (ctx.get("hmr") === void 0) {
\t\t\tif (ctx.get("timer") === void 0) await ctx.loader.create({ name: "@deepseek-ai/cordis-plugin-timer" });
\t\t\tawait ctx.loader.create({
\t\t\t\tname: "@deepseek-ai/cordis-plugin-hmr",
\t\t\t\tconfig: { root: [] }
\t\t\t});
\t\t}
		await watchUserPatches(ctx, {
			binName: NAME,
			filename: composed.profile.patchPath,
			compose: composeLive
		});
		await watchUserPatches(ctx, {
			binName: NAME,
			filename: homePatchPath(),
			compose: composeLive
		});`,
    `\t\tif (ctx.get("hmr") === void 0 && process.execArgv.includes("--expose-internals")) {
\t\t\tif (ctx.get("timer") === void 0) await ctx.loader.create({ name: "@deepseek-ai/cordis-plugin-timer" });
\t\t\tawait ctx.loader.create({
\t\t\t\tname: "@deepseek-ai/cordis-plugin-hmr",
\t\t\t\tconfig: { root: [] }
\t\t\t});
\t\t}
		if (ctx.get("hmr") !== void 0) {
			await watchUserPatches(ctx, {
				binName: NAME,
				filename: composed.profile.patchPath,
				compose: composeLive
			});
			await watchUserPatches(ctx, {
				binName: NAME,
				filename: homePatchPath(),
				compose: composeLive
			});
		}`,
    "dsh: skip patch-file HMR without --expose-internals",
  );
} else {
  console.log("skipped: dsh HMR patch: upstream launcher has no patch-file watcher");
}

const sessionPersistencePath = "node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js";
const sessionPersistenceFilename = join(root, sessionPersistencePath);
const sessionPersistenceSource = await readFile(sessionPersistenceFilename, "utf8");
const sessionImportVariants = [
  [
    "import { link, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, truncate } from \"node:fs/promises\";",
    "import { link, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, truncate } from \"node:fs/promises\";",
  ],
  [
    "import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, truncate } from \"node:fs/promises\";",
    "import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, truncate } from \"node:fs/promises\";",
  ],
];
const sessionImportMatches = sessionImportVariants.filter(([before]) => sessionPersistenceSource.split(before).length - 1 === 1);
if (sessionImportMatches.length !== 1) {
  throw new Error(`session persistence: expected exactly one known import in ${sessionPersistencePath}, found ${sessionImportMatches.length}`);
}
await writeFile(sessionPersistenceFilename, sessionPersistenceSource.replace(...sessionImportMatches[0]));
console.log("patched: session persistence: import rename");

await replaceOnce(
  sessionPersistencePath,
  "\t\t\tawait link(tmp, finalPath);",
  "\t\t\tif (process.platform === \"android\") await rename(tmp, finalPath);\n\t\t\telse await link(tmp, finalPath);",
  "session persistence: publish with rename on Android",
);

const attachmentLocalPath = "node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js";
await replaceOnce(
  attachmentLocalPath,
  `async function syncDirectory(path) {
	/* v8 ignore next -- Windows cannot open directory handles; NTFS metadata journaling owns entry durability there. */
	if (process.platform === "win32") return;
	/* v8 ignore start -- Windows cannot exercise directory fsync; POSIX behavior tests enforce this peer. */
	const handle = await open(path, constants.O_RDONLY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
	/* v8 ignore stop */
}`,
  `async function syncDirectory(path) {
	/* v8 ignore next -- Windows cannot open directory handles; NTFS metadata journaling owns entry durability there. */
	if (process.platform === "win32") return;
	/* v8 ignore start -- Windows cannot exercise directory fsync; POSIX behavior tests enforce this peer. */
	let handle;
	try {
		handle = await open(path, constants.O_RDONLY);
	} catch (error) {
		// dsh-termux-android-durable-walk: Android app UIDs cannot open execute-only
		// ancestors such as /data/data, /data or /; treat an unreadable ancestor as
		// the durability boundary instead of failing attachment publication.
		const code = error instanceof Error && "code" in error ? error.code : void 0;
		if (code === "EACCES" || code === "EPERM") return;
		throw error;
	}
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
	/* v8 ignore stop */
}`,
  "attachment-local: treat unreadable ancestors as durability boundary",
);

await replaceOnce(
  attachmentLocalPath,
  `async function publishStagedObject(root, target, staged) {
	const parent = dirname(target);
	try {
		await ensureDurableDirectory(parent, staged.boundary);
		try {
			await link(staged.path, target);
		} catch (error) {
			/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			if (await digestFile(target) !== staged.sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");
		}
		await unlink(staged.path);
		await chmod(target, 256);`,
  `async function publishStagedObject(root, target, staged) {
	const parent = dirname(target);
	try {
		await ensureDurableDirectory(parent, staged.boundary);
		let renamed = false;
		try {
			await link(staged.path, target);
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : void 0;
			// dsh-termux-android-link-fallback: Android SELinux denies link(2) in app
			// storage (EACCES); publish the staged object with same-directory rename.
			if (code === "EACCES" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
				await rename(staged.path, target);
				renamed = true;
			} else {
				/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */
				if (code !== "EEXIST") throw error;
				if (await digestFile(target) !== staged.sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");
			}
		}
		if (!renamed) await unlink(staged.path);
		await chmod(target, 256);`,
  "attachment-local: rename fallback when link is denied",
);

await replaceOnce(
  attachmentLocalPath,
  `async function publishImmutableAlias(root, source, target, sha256) {
	const parent = dirname(target);
	try {
		await ensureDurableDirectory(parent, await ensureDurableHome(dirname(dirname(resolve(root)))));
		try {
			await link(source, target);
		} catch (error) {
			/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			if (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");
		}
		await chmod(target, 256);`,
  `async function publishImmutableAlias(root, source, target, sha256) {
	const parent = dirname(target);
	try {
		await ensureDurableDirectory(parent, await ensureDurableHome(dirname(dirname(resolve(root)))));
		try {
			await link(source, target);
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : void 0;
			// dsh-termux-android-link-fallback: Android denies link(2) in app storage;
			// copy the immutable object into a new exclusive alias file instead.
			if (code === "EACCES" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
				try {
					await writeFile(target, await readFile(source), { flag: "wx" });
				} catch (writeError) {
					const writeCode = writeError instanceof Error && "code" in writeError ? writeError.code : void 0;
					if (writeCode !== "EEXIST") throw writeError;
					if (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");
				}
			} else {
				/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */
				if (code !== "EEXIST") throw error;
				if (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");
			}
		}
		await chmod(target, 256);`,
  "attachment-local: exclusive copy fallback for alias when link is denied",
);

const sameSiteCookieFiles = [
  ["node_modules/@deepseek-ai/dsh-host-authentication-token/lib/index.js", "host authentication token"],
  ["node_modules/@deepseek-ai/dsh-client-remote-connection/lib/index.js", "remote connection"],
];
for (const [relativePath, label] of sameSiteCookieFiles) {
  const filename = join(root, relativePath);
  let source;
  try {
    source = await readFile(filename, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") continue;
    throw error;
  }
  const strictMarker = "HttpOnly; SameSite=Strict";
  const laxMarker = "HttpOnly; SameSite=Lax";
  const strictCount = source.split(strictMarker).length - 1;
  if (strictCount === 1) {
    await writeFile(filename, source.replace(strictMarker, laxMarker));
    console.log(`patched: ${label}: use SameSite=Lax for Android intent logins`);
  } else if (strictCount === 0 && source.includes(laxMarker)) {
    console.log(`skipped: ${label}: cookie is already SameSite=Lax`);
  } else {
    throw new Error(`${label}: expected one SameSite=Strict cookie attribute in ${relativePath}, found ${strictCount}`);
  }
}

await replaceOnce(
  "node_modules/@deepseek-ai/node-addon-system/lib/flock.js",
  "if (platform !== 'linux' && platform !== 'darwin') {",
  "if (platform !== 'linux' && platform !== 'darwin' && platform !== 'android') {",
  "system addon: allow flock on Android",
);

const requireBuiltinManifestPath = "node_modules/node-addon-require-builtin/package.json";
const requireBuiltinManifestFilename = join(root, requireBuiltinManifestPath);
const requireBuiltinManifest = JSON.parse(await readFile(requireBuiltinManifestFilename, "utf8"));
const requireBuiltinFiles = Array.isArray(requireBuiltinManifest.files) ? requireBuiltinManifest.files : [];
if (!requireBuiltinFiles.includes("build/")) {
  requireBuiltinManifest.files = [...requireBuiltinFiles, "build/"];
  await writeFile(requireBuiltinManifestFilename, `${JSON.stringify(requireBuiltinManifest, null, 2)}\n`);
  console.log("patched: require-builtin: include local Android build in package");
}
