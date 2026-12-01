// Used by the launchers before starting the UI: are the dependencies in package.json installed, at least at the
// versions package-lock.json names? A missing or older package (after an update of this folder brought a new one)
// makes the launcher run npm install first. A newer one is left alone: 更新 CLI installs the latest Codex, and npm
// install would only put the older one back. Usage: node ui/deps.mjs [folder]; exit code 0 when nothing is missing.
// Only node: modules here, since it runs exactly when node_modules may be incomplete.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); }
  catch { return null; }
}

/** Orders versions such as 1.2.0, 1.2.0-beta.15 and 0.163.0 the way semver does: a release follows its prereleases. */
export function compareVersions(a, b) {
  const [coreA, preA] = String(a).split(/-(.*)/s);
  const [coreB, preB] = String(b).split(/-(.*)/s);
  const parts = (text) => text.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const compareParts = (left, right) => {
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if (left[i] === undefined) return -1;
      if (right[i] === undefined) return 1;
      if (left[i] === right[i]) continue;
      if (typeof left[i] === typeof right[i]) return left[i] < right[i] ? -1 : 1;
      return typeof left[i] === "number" ? -1 : 1;
    }
    return 0;
  };
  return compareParts(parts(coreA), parts(coreB))
    || (preA === preB ? 0 : preA === undefined ? 1 : preB === undefined ? -1 : compareParts(parts(preA), parts(preB)));
}

/** Dependencies that are missing from node_modules, or installed at an older version than the lock file names. */
export function missingDependencies(root) {
  const wanted = readJson(join(root, "package.json"))?.dependencies ?? {};
  const locked = readJson(join(root, "package-lock.json"))?.packages ?? {};
  return Object.keys(wanted).filter((name) => {
    const installed = readJson(join(root, "node_modules", ...name.split("/"), "package.json"))?.version;
    const version = locked[`node_modules/${name}`]?.version;
    return !installed || (version !== undefined && compareVersions(installed, version) < 0);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const missing = missingDependencies(root);
  if (missing.length) console.log(`Dependencies to install: ${missing.join(", ")}`);
  process.exitCode = missing.length ? 1 : 0;
}
