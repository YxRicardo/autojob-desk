import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { FileCache, folderFiles } from "../scripts/file-cache.mjs";
import { ApplicationController, applicationCandidates, writeApplicationJson } from "../scripts/applications.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { qaOverview } from "../scripts/application-qa-confirm.mjs";
import { seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious local fixtures only: no agent is launched and nothing leaves this folder.
const root = resolve("runs", `.poll-cache-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });

/** Moves every file under dir a minute into the past, as files look when nothing has written them for a while. */
function age(dir) {
  const when = new Date(Date.now() - 60_000);
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) utimesSync(join(entry.parentPath, entry.name), when, when);
  }
}

test("the poll cache reuses a result only while its files are unchanged, and never one read from a file written just now", () => {
  const dir = join(root, "unit");
  mkdirSync(dir);
  const file = join(dir, "a.txt");
  const later = join(dir, "later.txt");
  writeFileSync(file, "one");
  const cache = new FileCache();
  let computed = 0;
  const read = () => cache.get("a", [file, later], () => { computed++; return readFileSync(file, "utf8"); });
  // A file this fresh could be written again within the same clock tick, so its result is not kept.
  assert.equal(read(), "one");
  assert.equal(read(), "one");
  assert.equal(computed, 2);
  age(dir);
  assert.equal(read(), "one");
  assert.equal(read(), "one");
  assert.equal(computed, 3);
  // The same size written again, and a missing file appearing, are both seen at once.
  writeFileSync(file, "two");
  assert.equal(read(), "two");
  age(dir);
  assert.equal(read(), "two");
  writeFileSync(later, "");
  assert.equal(read(), "two");
  assert.equal(computed, 6);
  // A folder is listed by its files only, so a new file changes what a search folder's result depends on.
  mkdirSync(join(dir, "sub"));
  assert.deepEqual(folderFiles(dir), [file, later]);
  assert.deepEqual(folderFiles(join(dir, "gone")), []);
});

test("the applications page poll serves unchanged searches, materials and question bank from the cache and sees each change at once", () => {
  const f = seedApplicationFixtures(join(root, "app"));
  const controller = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {}, recover: false });
  age(f.root);
  const first = controller.view();
  // `history` repeated `finished`, and the page never read it.
  assert.deepEqual(Object.keys(first).sort(), ["candidates", "current", "finished", "materials"]);
  assert.deepEqual(first.materials, applicationMaterials(f.root));
  assert.deepEqual(first.candidates, applicationCandidates(f.root));
  assert.equal(first.candidates.length, 2);
  const keys = [...controller.cache.entries.keys()];
  assert.ok(keys.some(key => key.startsWith("materials:")) && keys.includes(`run:${f.dir}`));
  assert.deepEqual(controller.view(), first);

  // A changed knowledge base changes the materials the page offers to start with.
  writeFileSync(join(f.root, "knowledge-base.md"), "# Fictional knowledge base\nTEST DATA ONLY\nAnother invented line.\n");
  const edited = controller.view().materials;
  assert.notEqual(edited.fingerprint, first.materials.fingerprint);
  assert.deepEqual(edited, applicationMaterials(f.root));
  // A search that runs again offers nothing until it finishes, whether its state file is new or rewritten.
  writeApplicationJson(join(f.dir, "workflow.json"), { runId: f.runId, status: "running" });
  assert.deepEqual(controller.view().candidates, []);
  writeApplicationJson(join(f.dir, "workflow.json"), { runId: f.runId, status: "complete" });
  assert.equal(controller.view().candidates.length, 2);

  age(f.root);
  const bank = qaOverview(f.root, controller.cache);
  assert.equal(bank.usable, true);
  assert.deepEqual(qaOverview(f.root, controller.cache), bank);
  assert.deepEqual(bank, qaOverview(f.root));
  writeFileSync(join(f.root, "application_qa.json"), "{}");
  assert.equal(qaOverview(f.root, controller.cache).usable, false);
});
