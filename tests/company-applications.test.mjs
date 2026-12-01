import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { appliedJobs, readApplicationJson as read, writeApplicationJson as write } from "../scripts/applications.mjs";
import { companyApplicationPolicy, parseCompanyApplicationLimit } from "../scripts/company-applications.mjs";

// Fictitious postings and isolated application queues only. Never start an agent or contact a job board.
const testRoot = resolve("runs", `.company-application-tests-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
write(join(testRoot, "run.json"), { kind: "test" });
test.after(() => {
  assert.equal(dirname(testRoot), resolve("runs"));
  rmSync(testRoot, { recursive: true, force: true });
});
let sequence = 0;
const newRoot = () => {
  const root = join(testRoot, String(++sequence));
  mkdirSync(join(root, "runs"), { recursive: true });
  return root;
};
const job = (title, company = "Fictional Labs") => ({
  title, company, location: "Local test", url: `http://127.0.0.1/mock/${encodeURIComponent(title)}`,
  board: "localhost", brief: { requirements: ["Fictional Python requirement"], visaSponsorship: "unstated" },
});
const queue = (root, id, items, extra = {}) => {
  const dir = join(root, "runs", id);
  mkdirSync(dir, { recursive: true });
  write(join(dir, "application-queue.json"), { version: 2, id, mode: "apply", status: "complete",
    createdAt: new Date().toISOString(), items: items.map((item) => ({ id: randomUUID(), ...item })), ...extra });
};
function search(root, rows, meta = {}) {
  const dir = join(root, "runs", `search-${++sequence}`);
  mkdirSync(dir, { recursive: true });
  write(join(dir, "run.json"), { query: "fictional Python", board: "localhost", ...meta });
  write(join(dir, "rows.json"), rows.map(({ brief, ...row }) => row));
  write(join(dir, "jobs.json"), rows);
  return dir;
}
function cli(command, dir) {
  const result = spawnSync(process.execPath, [resolve("scripts/jobs.mjs"), command, dir], {
    cwd: resolve("."), encoding: "utf8", env: { ...process.env, AUTO_JOB_WORKFLOW_ID: "", AUTO_JOB_PHASE: "" },
  });
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return result;
}
function initial(dir) {
  const prepared = read(join(dir, "prepared.json"));
  write(join(dir, "review.json"), Object.fromEntries(prepared.map((row) => [row.key, { priority: "high", matchReason: "虚构职位匹配。" }])));
  cli("initial", dir);
}

test("company limit accepts nonnegative safe integers and rejects invalid settings", () => {
  for (const [value, expected] of [[undefined, 0], [0, 0], ["", 0], ["2", 2], [1, 1], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
    assert.equal(parseCompanyApplicationLimit(value), expected);
  }
  for (const value of [-1, 1.5, "no", Infinity, NaN, null, true, [], {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseCompanyApplicationLimit(value), /非负整数/);
  }
});

test("known and prepare exclude at >= n across queues; only successful real submissions count", () => {
  const root = newRoot();
  queue(root, "q1", [{ ...job("Submitted One"), status: "applied" }, { ...job("Failed"), status: "failed" }]);
  queue(root, "q2", [{ ...job("Submitted Two", "  FICTIONAL   LABS  "), status: "applied", manual: { outcome: "submitted" } },
    { ...job("Uncertain"), status: "uncertain" }, { ...job("Skipped"), status: "skipped" }]);
  queue(root, "preview", [{ ...job("Preview"), status: "applied" }], { version: 3, mode: "preview" });
  queue(root, "other", [{ ...job("Other submitted", "Other Co"), status: "applied" }]);
  const rows = [job("New Role", "Ｆｉｃｔｉｏｎａｌ Labs"), job("Below Limit", "Other Co"), job("Unrelated", "Fictional Labs Europe"), job("No Company", "")];
  const dir = search(root, rows, { companyApplicationLimit: 2, reevaluate: true });
  assert.match(cli("known", dir).stdout, /company reached the successful application limit/);
  const skipped = read(join(dir, "known-skipped.json"));
  assert.deepEqual(skipped.map((row) => [row.title, row.reason, row.companyApplications, row.companyApplicationLimit]),
    [["New Role", "company_application_limit", 2, 2]]);
  // Mimic collection: skipped rows never reach jobs.json, but must remain visible in the exclusion history.
  write(join(dir, "jobs.json"), rows.slice(1));
  cli("prepare", dir);
  assert.deepEqual(read(join(dir, "prepared.json")).map((row) => row.title), ["Below Limit", "Unrelated", "No Company"]);
  assert.deepEqual(read(join(dir, "history-excluded.json")), skipped);
  cli("prepare", dir);
  assert.equal(read(join(dir, "history-excluded.json")).length, 1);
  initial(dir);
  assert.deepEqual(read(join(dir, "screening-input.json")).map((row) => row.title), ["Below Limit", "Unrelated", "No Company"]);

  // A lower n still excludes the company; an n above its actual success count leaves it eligible.
  for (const [limit, expected] of [[1, []], [2, []], [3, ["New Role"]], [0, ["New Role"]], [undefined, ["New Role"]]]) {
    const next = search(root, [job("New Role")], { companyApplicationLimit: limit });
    cli("prepare", next);
    assert.deepEqual(read(join(next, "prepared.json")).map((row) => row.title), expected, `n=${limit}`);
  }
});

test("prepare filters company rows without known and keeps exact applied-job exclusions first", () => {
  const root = newRoot();
  queue(root, "q", [{ ...job("Already Submitted"), status: "applied" }]);
  const dir = search(root, [job("Already Submitted"), job("Different Role")], { companyApplicationLimit: 1 });
  cli("prepare", dir);
  assert.deepEqual(read(join(dir, "prepared.json")), []);
  assert.deepEqual(read(join(dir, "history-excluded.json")).map((row) => row.reason), ["applied", "company_application_limit"]);
  initial(dir);
  assert.deepEqual(read(join(dir, "screening-input.json")), []);
  assert.equal(read(join(dir, "screening-state.json")).eligibleCount, 0);
});

test("initial rechecks successful counts and excludes a stale high verdict before reference screening", () => {
  const root = newRoot();
  const dir = search(root, [job("New Role"), job("Other Role", "Other Co")], { companyApplicationLimit: 1 });
  cli("prepare", dir);
  assert.equal(read(join(dir, "prepared.json")).length, 2);
  queue(root, "newly-submitted", [{ ...job("Just Submitted"), status: "applied" }]);
  initial(dir);
  assert.deepEqual(read(join(dir, "initial-results.json")).map((row) => row.title), ["Other Role"]);
  assert.deepEqual(read(join(dir, "screening-input.json")).map((row) => row.title), ["Other Role"]);
  const history = read(join(dir, "history-excluded.json"));
  assert.equal(history[0].companyApplications, 1);
  initial(dir);
  assert.deepEqual(read(join(dir, "history-excluded.json")), history);
});

test("company matching never groups missing names or guesses corporate aliases", () => {
  const verdict = companyApplicationPolicy([job("A"), job("B", ""), job("C", "")], 1);
  assert.equal(verdict(job("D", "")), null);
  assert.equal(verdict(job("E", "Fictional Labs Inc.")), null);
  assert.equal(verdict(job("F", "Fictional Labs Europe")), null);
  assert.equal(verdict(job("G", " fictional\tLABS ")).companyApplications, 1);
  assert.equal(companyApplicationPolicy(appliedJobs(newRoot()), 1)(job("H")), null);
});

test("creating a search persists its company limit and defaults old callers to unlimited", () => {
  const root = newRoot();
  const source = readFileSync(resolve("ui/server.mjs"), "utf8");
  const section = source.slice(source.indexOf("function createRun("), source.indexOf("/** Re-run resume-only"));
  const context = vm.createContext({ RUNS_DIR: join(root, "runs"), join, mkdirSync,
    writeFileSync: (path, contents) => write(path, JSON.parse(contents)), localTimestamp: () => String(++sequence) });
  vm.runInContext(section, context);
  const limited = context.createRun({ query: "fictional", board: "localhost", maxJobs: 5, companyApplicationLimit: 2, agent: "codex" });
  assert.equal(read(join(root, "runs", limited, "run.json")).companyApplicationLimit, 2);
  const unlimited = context.createRun({ query: "fictional", board: "localhost", maxJobs: 5, agent: "codex" });
  assert.equal(read(join(root, "runs", unlimited, "run.json")).companyApplicationLimit, 0);
});
