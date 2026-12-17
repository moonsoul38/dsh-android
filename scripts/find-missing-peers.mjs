#!/usr/bin/env node

import { findMissingPeers } from "./peer-deps.mjs";

const root = process.argv[2];
if (!root) throw new Error("usage: find-missing-peers.mjs <package-root>");

for (const requirement of await findMissingPeers(root)) {
  console.log(requirement);
}
