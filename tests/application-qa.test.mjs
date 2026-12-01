import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { applicationQaInfo, lookupApplicationQa, readApplicationQa, rebindApplicationQa, sectionReport, validateApplicationQa } from "../scripts/application-qa.mjs";
import { ApplicationController, applicationCandidates, applicationCommand, writeApplicationJson } from "../scripts/applications.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { fictionalQuestionBank, seedApplicationFixtures } from "./application-fixtures.mjs";

// No real candidate facts, real postings or web services are used in this suite.
const root = resolve("runs", `.qa-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
const knowledge = "# Fictional knowledge base\nFictional Candidate; invented research and seven invented publications.\n";
const freshBank = () => fictionalQuestionBank(knowledge);
let counter = 0;
function fixture() {
  const seeded = seedApplicationFixtures(join(root, String(++counter)));
  const launches = [];
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); }, stop: async () => {} });
  const candidate = applicationCandidates(seeded.root)[0];
  const selection = [{ runId: candidate.runId, key: candidate.key, fingerprint: candidate.fingerprint }];
  return { ...seeded, controller, launches, selection };
}
function worker(f) {
  const queue = f.controller.active; const item = queue.items.find(row => row.id === queue.currentId);
  const batchDir = join(f.root, "runs", queue.id);
  const command = (name, arg) => applicationCommand(name, batchDir, arg, { AUTO_JOB_APPLICATION_TOKEN: item.token });
  const input = command("context");
  const queryPath = join(input.workDir, "question.json");
  const answer = query => { writeApplicationJson(queryPath, query); return command("answer", queryPath); };
  return { queue, item, command, input, queryPath, answer };
}

test("the bank validates source quotes and rejects duplicate aliases and unsupported ready answers", () => {
  assert.equal(validateApplicationQa(freshBank(), knowledge).entries.length, 3);
  const duplicate = freshBank(); duplicate.entries[1].questions.push("Full name?");
  assert.throws(() => validateApplicationQa(duplicate, knowledge), /问题别名重复/);
  const unsupported = freshBank(); unsupported.entries[0].sources = [{ section: "# Fictional knowledge base", quote: "Unsupported candidate fact" }];
  assert.throws(() => validateApplicationQa(unsupported, knowledge), /证据/);
  const noAnswer = freshBank(); noAnswer.entries[0].shortAnswer = null;
  assert.throws(() => validateApplicationQa(noAnswer, knowledge), /长短答案/);
  const guessed = freshBank(); guessed.entries[2].value = "2027-01-01";
  assert.throws(() => validateApplicationQa(guessed, knowledge), /待确认/);
});

test("exact aliases return standard answers; adapted, pending, related and unknown questions never auto-fill", () => {
  const bank = freshBank();
  const exact = lookupApplicationQa(bank, { question: " What is your FULL NAME? " });
  assert.equal(exact.match, "exact"); assert.equal(exact.canUseDirectly, true);
  assert.equal(exact.candidates[0].shortAnswer, "Fictional Candidate");
  const adapted = lookupApplicationQa(bank, { question: "Describe your research project." });
  assert.equal(adapted.canUseDirectly, false); assert.equal(adapted.candidates[0].status, "adapt");
  const pending = lookupApplicationQa(bank, { question: "When can you start?" });
  assert.equal(pending.canUseDirectly, false); assert.equal(pending.candidates[0].shortAnswer, null);
  const related = lookupApplicationQa(bank, { question: "Please explain a research project relevant to this role." });
  assert.equal(related.match, "related"); assert.equal(related.canUseDirectly, false);
  assert.equal(lookupApplicationQa(bank, { question: "Favorite mathematical constant?" }).match, "none");
});

test("country and current-versus-future meaning remain distinct even when words overlap", () => {
  const bank = freshBank();
  bank.entries[0] = { ...bank.entries[0], id: "future", questions: ["Will you require sponsorship in the future?"],
    countries: ["US"], shortAnswer: "Yes", longAnswer: "Yes, future sponsorship is needed.", value: true };
  bank.entries[2] = { ...bank.entries[2], id: "current", questions: ["Are you currently authorized to work?"], confirmationQuestion: "Confirm current authorization." };
  assert.equal(lookupApplicationQa(bank, { question: "Will you require sponsorship in the future?", country: "US" }).canUseDirectly, true);
  assert.equal(lookupApplicationQa(bank, { question: "Will you require sponsorship in the future?", country: "CA" }).canUseDirectly, false);
  assert.equal(lookupApplicationQa(bank, { question: "Will you require sponsorship in the future?" }).canUseDirectly, false);
  const current = lookupApplicationQa(bank, { question: "Are you currently authorized to work?", country: "US" });
  assert.equal(current.candidates[0].status, "needs_confirmation"); assert.equal(current.candidates[0].value, null);
});

test("review dates stop stale answers and suppress their values without changing the shared bank", () => {
  const bank = freshBank(); bank.entries[0].reviewOn = "2026-10-16"; bank.entries[0].value = "Fictional Candidate";
  assert.equal(lookupApplicationQa(bank, { question: "Full name" }, "2026-10-15").canUseDirectly, true);
  const expired = lookupApplicationQa(bank, { question: "Full name" }, "2026-10-16");
  assert.equal(expired.canUseDirectly, false); assert.equal(expired.candidates[0].shortAnswer, null);
  assert.equal(expired.candidates[0].longAnswer, null); assert.equal(expired.candidates[0].value, null);
  assert.equal(bank.entries[0].status, "ready");
});

test("authentication prompts are excluded from lookups and stored entries", () => {
  const bank = freshBank();
  const result = lookupApplicationQa(bank, { question: "Please enter your one-time verification code." });
  assert.equal(result.match, "excluded"); assert.deepEqual(result.candidates, []);
  bank.entries[0].questions = ["Account password"];
  assert.throws(() => validateApplicationQa(bank, knowledge), /认证信息/);
});

// Three fictional sections, so a change to one can be told apart from the others.
const sectioned = "# Fictional knowledge base\nTEST DATA ONLY\n\n## Contact\nFictional Candidate\n\n## Research\nInvented research and seven invented publications.\n";
function sectionedFiles(bank = sectionedBank()) {
  const dir = join(root, `sections-${++counter}`); mkdirSync(dir, { recursive: true });
  const paths = { dir, bank: join(dir, "application_qa.json"), kb: join(dir, "knowledge-base.md") };
  writeFileSync(paths.kb, sectioned); writeApplicationJson(paths.bank, bank);
  const edit = (from, to) => writeFileSync(paths.kb, readFileSync(paths.kb, "utf8").replace(from, to));
  return { ...paths, edit, read: () => readApplicationQa(paths.bank, paths.kb), entry: id => readApplicationQa(paths.bank, paths.kb).entries.find(row => row.id === id) };
}
function sectionedBank() {
  const bank = fictionalQuestionBank(sectioned);
  bank.entries[0].sources = [{ section: "## Contact", quote: "Fictional Candidate" }];
  bank.entries[1].sources = [{ section: "## Research", quote: "Invented research" }];
  bank.entries[2].sources = [{ section: "## Contact", quote: "Fictional Candidate" }];
  return bank;
}

test("a changed section stops only the entries citing it; whitespace edits and uncited sections change nothing", () => {
  const f = sectionedFiles();
  assert.equal(f.read().entries.filter(entry => entry.staleSections).length, 0);
  f.edit("seven invented", "eight invented");
  const project = f.entry("project");
  assert.equal(project.status, "needs_confirmation"); assert.equal(project.staleFrom, "adapt");
  assert.deepEqual(project.staleSections, ["## Research"]); assert.equal(project.shortAnswer, undefined); assert.equal(project.longAnswer, undefined);
  assert.equal(f.entry("name").status, "ready"); // the top-level section changed too, but nothing cites it
  const bank = f.read();
  assert.equal(lookupApplicationQa(bank, { question: "Full name" }).canUseDirectly, true);
  const stale = lookupApplicationQa(bank, { question: "Describe your research project." });
  assert.equal(stale.canUseDirectly, false); assert.equal(stale.candidates[0].shortAnswer, null); assert.match(stale.reason, /staleSections/);
  const info = applicationQaInfo(f.dir, f.kb);
  assert.equal(info.usable, true); assert.equal(info.stale, 1); assert.deepEqual(info.staleSections, ["## Research"]);
  assert.equal(info.counts.needs_confirmation, 2);
  f.edit("## Contact\nFictional Candidate\n", "## Contact\n\n  Fictional   Candidate  \n");
  assert.equal(f.entry("name").status, "ready");
  f.edit("## Research\n", "## Research work\n");
  assert.deepEqual(sectionReport(JSON.parse(readFileSync(f.bank, "utf8")), readFileSync(f.kb, "utf8")).changed.find(row => row.section === "## Research"),
    { section: "## Research", missing: true, entries: ["project"] });
  assert.equal(f.entry("project").status, "needs_confirmation"); assert.equal(f.entry("name").status, "ready");
});

test("a version 2 bank needs a recorded hash for every cited section and each quote inside its own section", () => {
  assert.equal(validateApplicationQa(sectionedBank(), sectioned).entries.length, 3);
  const elsewhere = sectionedBank(); elsewhere.entries[0].sources = [{ section: "## Research", quote: "Fictional Candidate" }];
  assert.throws(() => validateApplicationQa(elsewhere, sectioned), /证据/);
  const unbound = sectionedBank(); delete unbound.source.sections["## Contact"];
  assert.throws(() => validateApplicationQa(unbound, sectioned), /没有登记哈希/);
  const noMap = sectionedBank(); delete noMap.source.sections;
  assert.throws(() => validateApplicationQa(noMap, sectioned), /schemaVersion/);
  const badHash = sectionedBank(); badHash.source.sections["## Contact"] = "not a hash";
  assert.throws(() => validateApplicationQa(badHash, sectioned), /schemaVersion/);
});

test("rebind records a checked section again, refuses quotes that left it, and upgrades a matching version 1 bank", () => {
  const f = sectionedFiles();
  f.edit("Invented research", "Imagined research");
  const before = readFileSync(f.bank);
  assert.throws(() => rebindApplicationQa(f.bank, f.kb, ["## Research"]), /证据/);
  assert.deepEqual(readFileSync(f.bank), before);
  assert.throws(() => rebindApplicationQa(f.bank, f.kb, ["# Fictional knowledge base"]), /无需指定/);
  f.edit("Imagined research and seven", "Invented research and eight");
  const untouched = rebindApplicationQa(f.bank, f.kb); // uncited sections only
  assert.deepEqual(untouched.changed.map(row => row.section), ["## Research"]);
  assert.equal(f.entry("project").status, "needs_confirmation");
  const rebound = rebindApplicationQa(f.bank, f.kb, ["## Research"]);
  assert.deepEqual(rebound.changed, []); assert.deepEqual(rebound.unbound, []);
  assert.equal(f.entry("project").status, "adapt"); assert.equal(f.entry("project").staleSections, undefined);

  const old = sectionedFiles(fictionalQuestionBank(sectioned, 1));
  const upgraded = rebindApplicationQa(old.bank, old.kb);
  assert.equal(upgraded.schemaVersion, 2); assert.deepEqual(upgraded.changed, []);
  const saved = JSON.parse(readFileSync(old.bank, "utf8"));
  assert.equal(saved.source.sha256, undefined); assert.deepEqual(Object.keys(saved.source.sections), ["# Fictional knowledge base", "## Contact", "## Research"]);
  const mismatched = sectionedFiles(fictionalQuestionBank(sectioned, 1)); mismatched.edit("seven", "eight");
  assert.throws(() => rebindApplicationQa(mismatched.bank, mismatched.kb), /1 版/);
});

test("a cited section changing before a queue starts leaves the bank usable but stops those answers for the worker", async () => {
  const f = fixture(); const kb = join(f.root, "knowledge-base.md");
  writeFileSync(kb, `${readFileSync(kb, "utf8")}New fictional fact.\n`);
  const info = applicationQaInfo(f.root, kb);
  assert.equal(info.usable, true); assert.equal(info.stale, 3);
  await f.controller.start(f.selection, "codex");
  const w = worker(f); assert.equal(w.input.questionBank.usable, true);
  const result = w.answer({ question: "Full name" });
  assert.equal(result.match, "exact"); assert.equal(result.canUseDirectly, false);
  assert.equal(result.candidates[0].status, "needs_confirmation"); assert.equal(result.candidates[0].shortAnswer, null);
  assert.deepEqual(result.candidates[0].staleSections, ["# Fictional knowledge base"]);
});

test("a version 1 bank still binds the whole file: any source change disables cached answers, with the knowledge-base fallback", async () => {
  const f = fixture(); const kb = join(f.root, "knowledge-base.md");
  writeApplicationJson(join(f.root, "application_qa.json"), fictionalQuestionBank(readFileSync(kb, "utf8"), 1));
  assert.equal(applicationQaInfo(f.root, kb).usable, true);
  writeFileSync(kb, `${readFileSync(kb, "utf8")}New fictional fact.\n`);
  assert.throws(() => readApplicationQa(join(f.root, "application_qa.json"), kb), /版本已变化/);
  assert.equal(applicationQaInfo(f.root, kb).usable, false);
  assert.equal(applicationMaterials(f.root).ready, true);
  await f.controller.start(f.selection, "codex");
  const w = worker(f); assert.equal(w.input.questionBank.usable, false);
  const result = w.answer({ question: "Full name" });
  assert.equal(result.match, "unavailable"); assert.deepEqual(result.candidates, []);
});

test("authorized workers search their frozen bank, reject path tricks and stop after pause", async () => {
  const f = fixture(); const before = applicationMaterials(f.root);
  await f.controller.start(f.selection, "codex", "", before);
  const w = worker(f);
  assert.ok(w.input.applicationQaPath.startsWith(w.input.batchDir));
  assert.equal(w.answer({ question: "Full name" }).candidates[0].shortAnswer, "Fictional Candidate");
  const sharedPath = join(f.root, "application_qa.json");
  const bank = JSON.parse(readFileSync(sharedPath, "utf8")); bank.entries[0].longAnswer = "Updated local fixture draft.";
  writeApplicationJson(sharedPath, bank);
  assert.equal(w.answer({ question: "Full name" }).candidates[0].longAnswer, "Fictional Candidate.");
  assert.throws(() => w.command("answer", sharedPath), /当前任务目录/);
  await f.controller.pause();
  assert.throws(() => w.answer({ question: "Full name" }), /暂停/);
  await f.controller.pause(true);
  await assert.rejects(f.controller.start(f.selection, "codex", "", before), /问答库.*变化/);
});

test("missing or malformed banks degrade to current supplied facts, never cached answers", async () => {
  const f = fixture(); unlinkSync(join(f.root, "application_qa.json"));
  assert.equal(applicationMaterials(f.root).questionBank.available, false);
  await f.controller.start(f.selection, "codex");
  let w = worker(f); assert.equal(w.input.applicationQaPath, null);
  assert.equal(w.answer({ question: "Full name" }).match, "unavailable");
  await f.controller.pause(true);
  writeFileSync(join(f.root, "application_qa.json"), "not JSON");
  assert.equal(applicationMaterials(f.root).questionBank.usable, false);
  await f.controller.start(f.selection, "codex");
  w = worker(f); assert.equal(w.answer({ question: "Full name" }).match, "unavailable");
});

test("tampering with a bank snapshot is detected by the same material guard used before submission", async () => {
  const f = fixture(); await f.controller.start(f.selection, "codex");
  const w = worker(f); writeFileSync(w.input.applicationQaPath, "{}");
  assert.throws(() => w.answer({ question: "Full name" }), /快照发生变化/);
});
