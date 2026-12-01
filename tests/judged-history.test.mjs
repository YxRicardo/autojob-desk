import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { excludeJobs } from "../scripts/excluded-jobs.mjs";
import { JUDGED_WITH_FILE, judgedHistory, resumeFingerprint, stampJudgedWith } from "../scripts/judged-history.mjs";

// Fictitious jobs in isolated roots; no agent is launched and nothing leaves this machine.
const testRoot = resolve("runs", `.judged-history-tests-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeApplicationJson(join(testRoot, "run.json"), { kind: "test" });
test.after(() => {
  assert.equal(dirname(testRoot), resolve("runs"));
  rmSync(testRoot, { recursive: true, force: true });
});

const QUERY = "Fictional ML Engineer";
const QUOTE = "This fictional position does not offer visa sponsorship.";
let index = 0;
const newRoot = (resumeText = "fictional resume one") => {
  const root = join(testRoot, String(++index));
  mkdirSync(join(root, "runs"), { recursive: true });
  mkdirSync(join(root, "resume"), { recursive: true });
  writeFileSync(join(root, "resume", "resume.txt"), resumeText, "utf8");
  return root;
};
const job = (title, company = "Fictional Labs", location = "Local test") =>
  ({ title, company, location, url: `http://127.0.0.1/mock/jobs/${title.toLowerCase().replace(/\W+/g, "-")}`, postedAt: "", board: "localhost" });
const judged = (title, priority, extra = {}) => ({
  key: title.toLowerCase().replace(/\W+/g, "-"), priority, ...job(title), matchReason: "虚构", skipReason: "", strongMatches: [], gaps: [],
  brief: { requirements: ["Fictional requirement"], ...(priority === "unavailable" ? { visaSponsorship: "not_provided", visaSponsorshipEvidence: QUOTE } : {}) },
  ...extra,
});
/** An earlier search with these first-stage verdicts, stamped as `initial` stamps it. */
function earlierSearch(root, id, results, { query = QUERY, at = new Date(), stamp = true } = {}) {
  const dir = join(root, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeApplicationJson(join(dir, "run.json"), { query, board: "localhost", createdAt: at.toISOString() });
  writeApplicationJson(join(dir, "initial-results.json"), results);
  if (stamp) stampJudgedWith(dir, root, at);
  return dir;
}
function newSearch(root, id, rows, meta = {}) {
  const dir = join(root, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeApplicationJson(join(dir, "run.json"), { query: QUERY, board: "localhost", createdAt: new Date().toISOString(), ...meta });
  writeApplicationJson(join(dir, "jobs.json"), rows.map((row) => ({ ...row, brief: { title: row.title, requirements: ["Fictional requirement"] } })));
  return dir;
}
const jobs = (cwd, command, dir) => spawnSync(process.execPath, [resolve("scripts/jobs.mjs"), command, dir], { cwd: resolve("."), encoding: "utf8" });
const prepare = (dir) => jobs(resolve("."), "prepare", dir);
const preparedTitles = (dir) => readApplicationJson(join(dir, "prepared.json")).map((row) => row.title);
const leftOut = (dir) => readApplicationJson(join(dir, "history-excluded.json"));
const allRows = () => ["Unavailable Role", "Low Role", "Medium Role", "High Role", "Skipped Role", "Brand New Role"].map((title) => job(title));
const earlierResults = () => [
  judged("Unavailable Role", "unavailable"), judged("Low Role", "low"), judged("Medium Role", "medium"),
  judged("High Role", "high"), judged("Skipped Role", "low", { skipReason: "Expired mock posting" }),
];

test("prepare skips jobs an earlier search judged unavailable, or low for the same resume and query, and judges the rest again", () => {
  const root = newRoot();
  earlierSearch(root, "s0", earlierResults());
  const dir = newSearch(root, "s1", allRows());
  const result = prepare(dir);
  assert.equal(result.status, 0, result.stderr);
  // medium, high, a skipped job (never judged) and a new job all go through judging again.
  assert.deepEqual(preparedTitles(dir), ["Medium Role", "High Role", "Skipped Role", "Brand New Role"]);
  assert.match(result.stdout, /2 more job\(s\) left out/);
  const left = leftOut(dir);
  assert.deepEqual(left.map((row) => [row.title, row.reason]), [["Unavailable Role", "judged_unavailable"], ["Low Role", "judged_low"]]);
  assert.equal(left[0].judged.runId, "s0");
  assert.equal(left[0].judged.priority, "unavailable");
});

test("a low verdict is not reused for another resume, another query or after 30 days; unavailable still is", () => {
  const rows = [job("Unavailable Role"), job("Low Role")];
  const reasons = (dir) => leftOut(dir).map((row) => row.reason);

  const otherResume = newRoot();
  earlierSearch(otherResume, "s0", earlierResults());
  writeFileSync(join(otherResume, "resume", "resume.txt"), "an updated fictional resume", "utf8");
  const a = newSearch(otherResume, "s1", rows);
  assert.equal(prepare(a).status, 0);
  assert.deepEqual(preparedTitles(a), ["Low Role"]);
  assert.deepEqual(reasons(a), ["judged_unavailable"]);

  const otherQuery = newRoot();
  earlierSearch(otherQuery, "s0", earlierResults(), { query: "Another Fictional Search" });
  const b = newSearch(otherQuery, "s1", rows);
  prepare(b);
  assert.deepEqual(preparedTitles(b), ["Low Role"]);

  // Spacing and case do not make a different query.
  const sameQuery = newRoot();
  earlierSearch(sameQuery, "s0", earlierResults(), { query: "  fictional   ml ENGINEER " });
  const c = newSearch(sameQuery, "s1", rows);
  prepare(c);
  assert.deepEqual(preparedTitles(c), []);

  const old = newRoot();
  earlierSearch(old, "s0", earlierResults(), { at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) });
  const d = newSearch(old, "s1", rows);
  prepare(d);
  assert.deepEqual(preparedTitles(d), ["Low Role"]);
  assert.deepEqual(reasons(d), ["judged_unavailable"]);

  // A search saved before judged-with.json existed: its unavailable verdicts count, its low ones cannot be tied to a resume.
  const legacy = newRoot();
  earlierSearch(legacy, "s0", earlierResults(), { stamp: false });
  const e = newSearch(legacy, "s1", rows);
  prepare(e);
  assert.deepEqual(preparedTitles(e), ["Low Role"]);
});

test("unavailable is reused only when the earlier verdict carries the no-sponsorship quote", () => {
  const root = newRoot();
  earlierSearch(root, "s0", [judged("Unavailable Role", "unavailable", { brief: { requirements: ["x"] } })]);
  const dir = newSearch(root, "s1", [job("Unavailable Role")]);
  prepare(dir);
  assert.deepEqual(preparedTitles(dir), ["Unavailable Role"]);
});

test("the newest verdict decides, and a job is recognised by company, title and place under another link", () => {
  const root = newRoot();
  earlierSearch(root, "s0", [judged("Low Role", "low")], { at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) });
  earlierSearch(root, "s1", [judged("Low Role", "medium")], { at: new Date(Date.now() - 24 * 60 * 60 * 1000) });
  const dir = newSearch(root, "s2", [job("Low Role")]);
  prepare(dir);
  assert.deepEqual(preparedTitles(dir), ["Low Role"]);

  const other = newRoot();
  earlierSearch(other, "s0", [judged("Low Role", "low")]);
  const moved = newSearch(other, "s1", [{ ...job("Low Role"), url: "http://127.0.0.1/mock/another-address" }]);
  prepare(moved);
  assert.deepEqual(preparedTitles(moved), []);
});

test("reevaluate and a re-judge judge everything again; the run's own earlier verdicts never count", () => {
  const root = newRoot();
  earlierSearch(root, "s0", earlierResults());
  const reevaluate = newSearch(root, "s1", allRows(), { reevaluate: true });
  prepare(reevaluate);
  assert.equal(preparedTitles(reevaluate).length, 6);
  assert.deepEqual(leftOut(reevaluate), []);

  // A run whose first stage is saved is a re-judge: its own verdicts and everyone else's are ignored.
  const rejudge = newSearch(root, "s2", allRows());
  writeApplicationJson(join(rejudge, "initial-results.json"), earlierResults());
  prepare(rejudge);
  assert.equal(preparedTitles(rejudge).length, 6);
  assert.deepEqual(leftOut(rejudge), []);

  // The first run, prepared before its own initial-results.json exists, does not skip itself.
  const solo = newRoot();
  const own = newSearch(solo, "s0", allRows());
  prepare(own);
  assert.equal(preparedTitles(own).length, 6);
});

test("applied and excluded jobs still win over a judged verdict", () => {
  const root = newRoot();
  earlierSearch(root, "s0", earlierResults());
  excludeJobs(root, [{ ...job("Low Role"), runId: "s0", key: "low-role" }]);
  const dir = newSearch(root, "s1", [job("Low Role"), job("Unavailable Role")]);
  prepare(dir);
  assert.deepEqual(leftOut(dir).map((row) => [row.title, row.reason]), [["Low Role", "manual"], ["Unavailable Role", "judged_unavailable"]]);
});

test("known lists the rows to read and to skip, and prepare records the skipped rows that never reached jobs.json", () => {
  const root = newRoot();
  earlierSearch(root, "s0", earlierResults());
  const dir = join(root, "runs", "s1");
  mkdirSync(dir, { recursive: true });
  writeApplicationJson(join(dir, "run.json"), { query: QUERY, board: "localhost", createdAt: new Date().toISOString() });
  writeApplicationJson(join(dir, "rows.json"), allRows());
  const result = jobs(resolve("."), "known", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /6 row\(s\): 4 to read, 2 skipped/);
  assert.match(result.stdout, /judged unavailable by an earlier search.*Unavailable Role/);
  assert.match(result.stdout, /Read these/);
  assert.deepEqual(readApplicationJson(join(dir, "known-skipped.json")).map((row) => row.reason), ["judged_unavailable", "judged_low"]);

  // The agent opens only the rows to read, so jobs.json has just those.
  writeApplicationJson(join(dir, "jobs.json"), ["Medium Role", "High Role"].map((title) => ({ ...job(title), brief: { requirements: ["Fictional requirement"] } })));
  assert.equal(prepare(dir).status, 0);
  assert.deepEqual(preparedTitles(dir), ["Medium Role", "High Role"]);
  assert.deepEqual(leftOut(dir).map((row) => row.title), ["Unavailable Role", "Low Role"]);
  // Running prepare again gives the same list (known-skipped.json is merged, never doubled).
  prepare(dir);
  assert.equal(leftOut(dir).length, 2);
});

test("known refuses rows that lost their text and a missing rows.json", () => {
  const root = newRoot();
  const dir = join(root, "runs", "s1");
  mkdirSync(dir, { recursive: true });
  assert.notEqual(jobs(resolve("."), "known", dir).status, 0);
  writeApplicationJson(join(dir, "rows.json"), [{ ...job("Role ??? Broken"), title: "Voice ??? AI" }]);
  const result = jobs(resolve("."), "known", dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /lost text/);
  assert.ok(!existsSync(join(dir, "known-skipped.json")));
});

test("judgedHistory ignores application queues, hidden folders and the run being prepared", () => {
  const root = newRoot();
  const fingerprint = resumeFingerprint(root);
  assert.match(fingerprint, /^[0-9a-f]{16}$/);
  const self = earlierSearch(root, "self", [judged("Low Role", "low")]);
  const find = (options = {}) => judgedHistory(root, { resume: fingerprint, query: QUERY, ...options }).find(job("Low Role"));
  assert.equal(find()?.reason, "judged_low");
  assert.equal(find({ skipRunDir: self }), null);
  assert.equal(stampJudgedWith(self, root).resume, fingerprint);
  assert.ok(existsSync(join(self, JUDGED_WITH_FILE)));

  const other = newRoot();
  earlierSearch(other, ".hidden", [judged("Low Role", "low")]);
  const queue = earlierSearch(other, "q", [judged("Low Role", "low")]);
  writeApplicationJson(join(queue, "run.json"), { kind: "applications" });
  assert.equal(judgedHistory(other, { resume: resumeFingerprint(other), query: QUERY }).find(job("Low Role")), null);
  // Without a resume nothing can match a low verdict.
  assert.equal(resumeFingerprint(join(testRoot, "nowhere")), null);
});
