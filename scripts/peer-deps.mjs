import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

async function packageDirectories(nodeModules) {
  const result = [];
  for (const entry of await readdir(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".bin") continue;
    if (!entry.name.startsWith("@")) {
      result.push(join(nodeModules, entry.name));
      continue;
    }
    for (const scoped of await readdir(join(nodeModules, entry.name), { withFileTypes: true })) {
      if (scoped.isDirectory()) result.push(join(nodeModules, entry.name, scoped.name));
    }
  }
  return result;
}

function isResolvable(startDirectory, root, packageName) {
  let directory = startDirectory;
  while (true) {
    if (existsSync(join(directory, "node_modules", packageName, "package.json"))) return true;
    if (directory === root) return false;
    const parent = dirname(directory);
    if (parent === directory || !parent.startsWith(root)) return false;
    directory = parent;
  }
}

/**
 * Return `name@range` requirements for every non-optional peer dependency that
 * is not installed anywhere above its declaring package. npm versions differ
 * in whether they auto-install peers (especially with --prefix / --os), so the
 * build normalizes the tree explicitly before packaging.
 */
export async function findMissingPeers(packageRoot) {
  const root = resolve(packageRoot);
  const missing = new Set();
  for (const directory of await packageDirectories(join(root, "node_modules"))) {
    const manifestPath = join(directory, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
      if (manifest.peerDependenciesMeta?.[peer]?.optional) continue;
      if (!isResolvable(directory, root, peer)) missing.add(`${peer}@${range}`);
    }
  }
  return [...missing].sort();
}
