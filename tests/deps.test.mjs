import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { compareVersions, missingDependencies } from "../ui/deps.mjs";

// An invented package folder: the check only reads package files, and nothing is installed.
const root = resolve("runs", `.deps-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
const write = (path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), JSON.stringify(value), "utf8"); };
write("run.json", { kind: "test" });
test.after(() => {
  assert.equal(dirname(root), resolve("runs"));
  rmSync(root, { recursive: true, force: true });
});
const installed = (name, version) => write(`node_modules/${name}/package.json`, { name, version });
const check = () => spawnSync(process.execPath, [resolve("ui/deps.mjs"), root], { encoding: "utf8" });

test("versions are ordered like semver: a release follows its prereleases", () => {
  assert.ok(compareVersions("0.163.0", "0.162.1") > 0);
  assert.ok(compareVersions("0.0.83", "0.0.9") > 0);
  assert.ok(compareVersions("1.2.0-beta.14", "1.2.0-beta.15") < 0);
  assert.ok(compareVersions("1.2.0", "1.2.0-beta.15") > 0);
  assert.equal(compareVersions("8.22.0", "8.22.0"), 0);
});

test("the launcher installs a missing or older package, and leaves a newer one (from 更新 CLI) alone", () => {
  write("package.json", { dependencies: { "fixture-a": "1.0.0", "@fixture/b": "2.0.0-beta.2", "fixture-c": "3.0.0" } });
  write("package-lock.json", { packages: { "node_modules/fixture-a": { version: "1.0.0" }, "node_modules/@fixture/b": { version: "2.0.0-beta.2" },
    "node_modules/fixture-c": { version: "3.0.0" } } });
  installed("fixture-a", "1.0.0");
  installed("@fixture/b", "2.0.0-beta.1");
  assert.deepEqual(missingDependencies(root), ["@fixture/b", "fixture-c"]);
  const before = check();
  assert.equal(before.status, 1);
  assert.match(before.stdout, /@fixture\/b, fixture-c/);

  installed("@fixture/b", "2.0.0");
  installed("fixture-c", "3.1.0");
  assert.deepEqual(missingDependencies(root), []);
  const after = check();
  assert.equal(after.status, 0, after.stdout);
  assert.equal(after.stdout, "");
});
