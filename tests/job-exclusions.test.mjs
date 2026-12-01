import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ApplicationController, appliedJobs, applicationCandidates, applicationCommand, excludeSkippedItem, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { EXCLUDED_JOBS_FILE, excludeJobs, excludedOrigin, jobIndex, readExcludedJobs, restoreExcludedJobs } from "../scripts/excluded-jobs.mjs";
import { jobKeys } from "../scripts/job-identity.mjs";
import { createApp } from "../ui/server.mjs";
import { seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious jobs in isolated roots; no agent is launched and nothing leaves this machine.
const testRoot = resolve("runs", `.job-exclusion-tests-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeApplicationJson(join(testRoot, "run.json"), { kind: "test" });
test.after(() => {
  assert.equal(dirname(testRoot), resolve("runs"));
  rmSync(testRoot, { recursive: true, force: true });
});
let index = 0;
const newRoot = () => {
  const root = join(testRoot, String(++index));
  mkdirSync(join(root, "runs"), { recursive: true });
  return root;
};
const job = (title, company = "Fictional Labs", location = "Local test", url = `http://127.0.0.1/mock/jobs/${title.toLowerCase().replace(/\W+/g, "-")}`) =>
  ({ title, company, location, url, postedAt: "", board: "localhost", brief: { title, requirements: ["Fictional requirement"] } });
const queueWith = (root, id, items, extra = {}) => {
  mkdirSync(join(root, "runs", id), { recursive: true });
  writeApplicationJson(join(root, "runs", id, "application-queue.json"), { version: 2, id, mode: "apply", status: "complete",
    createdAt: new Date().toISOString(), items: items.map(([row, status]) => ({ id: randomUUID(), status, ...row })), ...extra });
};
const prepare = (runDir) => spawnSync(process.execPath, [resolve("scripts/jobs.mjs"), "prepare", runDir], { cwd: resolve("."), encoding: "utf8" });
const searchRun = (root, id, rows) => {
  const dir = join(root, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeApplicationJson(join(dir, "run.json"), { query: "fictional", board: "localhost", createdAt: new Date().toISOString() });
  writeApplicationJson(join(dir, "jobs.json"), rows);
  return dir;
};
const preparedTitles = (dir) => readApplicationJson(join(dir, "prepared.json")).map((row) => row.title);

test("one posting is recognised by its link, its LinkedIn id, or company, title and place", () => {
  const same = (a, b) => jobKeys(a).some((key) => jobKeys(b).includes(key));
  const linkedin = (url, title = "A") => ({ url, company: "Stripe", title, location: "Seattle" });
  assert.ok(same(linkedin("https://www.linkedin.com/jobs/view/4476984167/"), { url: "https://www.linkedin.com/jobs/search/?currentJobId=4476984167&trk=x", title: "other" }));
  assert.ok(same({ url: "https://www.linkedin.com/jobs/view/mle-radar-at-stripe-4476984167?refId=1&trackingId=2", title: "x" }, { url: "https://www.linkedin.com/jobs/view/4476984167/", title: "y" }));
  assert.ok(same({ url: "http://a.invalid/job/1?utm_source=x", title: "x" }, { url: "http://a.invalid/job/1", title: "y" }));
  // No link in common: the same company, title and place still match; a remote role is one place.
  assert.ok(same({ company: "Acme", title: "ML Engineer", location: "Remote - Ohio" }, { company: " ACME ", title: "ml  engineer", location: "Remote (Texas)" }));
  assert.ok(!same({ company: "Acme", title: "ML Engineer", location: "Boston" }, { company: "Acme", title: "ML Engineer", location: "Denver" }));
  assert.ok(!same({ url: "http://a.invalid/job/1", title: "x" }, { url: "http://a.invalid/job/2", title: "y" }));
  assert.deepEqual(jobKeys({}), []);
});

test("the excluded list adds once, matches by any key, restores, and refuses to overwrite a file it cannot read", () => {
  const root = newRoot();
  assert.deepEqual(readExcludedJobs(root), []);
  const first = { ...job("Mock Engineer"), runId: "r1", key: "mock-engineer" };
  const added = excludeJobs(root, [first, first, { title: "", company: "", location: "", url: "" }], new Date("2026-10-01T00:00:00Z"));
  assert.equal(added.added.length, 1);
  assert.equal(added.existing.length, 1);
  assert.equal(added.refused.length, 1);
  // The same posting under another link but the same company, title and place is already excluded.
  assert.equal(excludeJobs(root, [{ ...first, url: "http://127.0.0.1/mock/other-link" }]).existing.length, 1);
  assert.equal(excludeJobs(root, [{ ...job("Another"), runId: "r1", key: "another" }], new Date("2026-10-02T00:00:00Z")).added.length, 1);
  const listed = readExcludedJobs(root);
  assert.deepEqual(listed.map((row) => row.title), ["Another", "Mock Engineer"]);
  assert.equal(jobIndex(listed).find(job("Mock Engineer"))?.key, "mock-engineer");
  assert.equal(jobIndex(listed).find(job("Unrelated")), undefined);

  assert.deepEqual(restoreExcludedJobs(root, ["nope"]), []);
  assert.equal(restoreExcludedJobs(root, [listed[1].id]).length, 1);
  assert.deepEqual(readExcludedJobs(root).map((row) => row.title), ["Another"]);

  // A hand-damaged file is reported, never read as empty: the next exclusion would otherwise overwrite the user's list.
  const path = join(root, EXCLUDED_JOBS_FILE);
  writeFileSync(path, "{ not json", "utf8");
  assert.throws(() => readExcludedJobs(root), /excluded_jobs\.json/);
  assert.throws(() => excludeJobs(root, [{ ...job("New") }]), /excluded_jobs\.json/);
  assert.equal(readFileSync(path, "utf8"), "{ not json");
});

test("appliedJobs lists only successful submissions of real application queues", () => {
  const root = newRoot();
  queueWith(root, "q1", [[job("Applied One"), "applied"], [job("Failed One"), "failed"], [job("Unsure One"), "uncertain"], [job("Skipped One"), "skipped"]]);
  queueWith(root, "q2", [[job("Preview Only"), "applied"]], { mode: "preview", version: 3 });
  assert.deepEqual(appliedJobs(root).map((row) => row.title), ["Applied One"]);
});

test("prepare leaves out jobs already applied to and jobs excluded by hand, and brings back restored ones", () => {
  const root = newRoot();
  queueWith(root, "q1", [[job("Applied Role", "Done Co", "Boston", "https://www.linkedin.com/jobs/view/1111111111/"), "applied"]]);
  const rows = [
    // Same posting as the applied one, found through another LinkedIn address and with the title in the link.
    job("Applied Role", "Done Co", "Boston", "https://www.linkedin.com/jobs/view/applied-role-at-done-co-1111111111?trackingId=abc"),
    // Shares only the company and place with the applied one, not its title or link: another posting, so it stays.
    job("Same Place Again", "Done Co", "Boston", "http://127.0.0.1/mock/elsewhere"),
    job("Manual Role", "Skip Co", "Denver"),
    job("Keep One"), job("Keep Two"), job("Keep One"),
  ];
  const dir = searchRun(root, "s1", rows);
  excludeJobs(root, [{ ...job("Manual Role", "Skip Co", "Denver"), runId: "s0", key: "manual-role" }]);
  const result = prepare(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(preparedTitles(dir), ["Same Place Again", "Keep One", "Keep Two"]);
  assert.match(result.stdout, /Prepared 3 jobs \(1 duplicates dropped\)/);
  assert.match(result.stdout, /2 more job\(s\) left out/);
  const left = readApplicationJson(join(dir, "history-excluded.json"));
  assert.deepEqual(left.map((row) => [row.title, row.reason]), [["Applied Role", "applied"], ["Manual Role", "manual"]]);
  // A job both applied to and excluded is reported as applied.
  excludeJobs(root, [{ ...job("Applied Role", "Done Co", "Boston"), runId: "s1", key: "applied-role" }]);
  prepare(dir);
  assert.deepEqual(readApplicationJson(join(dir, "history-excluded.json")).map((row) => row.reason), ["applied", "manual"]);

  // Restoring the manual exclusion lets the job back in on the next prepare (a re-judge does exactly this).
  restoreExcludedJobs(root, readExcludedJobs(root).filter((row) => row.title === "Manual Role").map((row) => row.id));
  assert.equal(prepare(dir).status, 0);
  assert.deepEqual(preparedTitles(dir), ["Same Place Again", "Manual Role", "Keep One", "Keep Two"]);
  assert.deepEqual(readApplicationJson(join(dir, "history-excluded.json")).map((row) => row.title), ["Applied Role"]);
});

test("prepare stops with a clear error when the excluded list is unreadable", () => {
  const root = newRoot();
  const dir = searchRun(root, "s1", [job("Keep One")]);
  writeFileSync(join(root, EXCLUDED_JOBS_FILE), "{ not json", "utf8");
  const result = prepare(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /excluded_jobs\.json/);
  assert.equal(existsSync(join(dir, "prepared.json")), false);
});

// ---- Application candidates and queues ------------------------------------------------------------------------------------

function fixture() {
  const seeded = seedApplicationFixtures(newRoot());
  const launches = [];
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); }, stop: async () => {} });
  const selection = (key) => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find((row) => row.key === key)?.fingerprint });
  const exclude = (key) => excludeJobs(seeded.root, [{ ...seeded.jobs.find((row) => row.key === key), runId: seeded.runId }]);
  return { ...seeded, controller, launches, selection, exclude };
}

/** What the current worker's `record` command does: it writes its result file, which the server consumes on its next tick. */
function record(controller, root, result) {
  const queue = controller.active;
  const item = queue.items.find((row) => row.id === queue.currentId);
  const path = join(root, "runs", queue.id, item.id, "outcome.json");
  writeApplicationJson(path, result);
  return applicationCommand("record", join(root, "runs", queue.id), path, { AUTO_JOB_APPLICATION_TOKEN: item.token });
}
const sponsorship = { text: "Please note: At this time, Fictional Labs is unable to provide employment visa sponsorship." };

test("an excluded job is no longer an auto-apply candidate and cannot be started, and restoring brings it back", async () => {
  const f = fixture();
  assert.deepEqual(applicationCandidates(f.root).map((row) => row.key), ["priority", "try"]);
  const fingerprint = f.selection("priority").fingerprint;
  f.exclude("priority");
  assert.deepEqual(applicationCandidates(f.root).map((row) => row.key), ["try"]);
  assert.deepEqual(f.controller.view().candidates.map((row) => row.key), ["try"]);
  await assert.rejects(f.controller.start([{ runId: f.runId, key: "priority", fingerprint }], "codex"), /手动排除/);
  assert.equal(f.launches.length, 0);
  restoreExcludedJobs(f.root, readExcludedJobs(f.root).map((row) => row.id));
  assert.deepEqual(applicationCandidates(f.root).map((row) => row.key), ["priority", "try"]);
});

test("excluding a queued job after the queue started skips it before its browser opens", async () => {
  const f = fixture();
  await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  assert.equal(f.launches.length, 1);
  const queue = f.controller.active;
  const item = queue.items.find((row) => row.id === queue.currentId);
  assert.equal(item.key, "priority");
  f.exclude("try");
  record(f.controller, f.root, { outcome: "skipped", reason: "Local test finished" });
  await f.controller.tick();
  assert.deepEqual(f.controller.active.items.map((row) => [row.key, row.status]), [["priority", "skipped"], ["try", "skipped"]]);
  assert.match(f.controller.active.items[1].reason, /手动排除/);
  assert.equal(f.launches.length, 1);
  assert.equal(f.controller.active.status, "complete");
});

test("a skip flagged as the posting's own hard requirement excludes the job; an unflagged skip does not", async () => {
  const f = fixture();
  await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  // postingBlocked must be a boolean, only for skipped, and must quote the page.
  const reason = "职位明确拒绝提供签证赞助。";
  assert.throws(() => record(f.controller, f.root, { outcome: "skipped", reason, postingBlocked: "yes", evidence: sponsorship }), /postingBlocked/);
  assert.throws(() => record(f.controller, f.root, { outcome: "skipped", reason, postingBlocked: true }), /evidence\.text/);
  assert.throws(() => record(f.controller, f.root, { outcome: "failed", reason, postingBlocked: true, evidence: sponsorship }), /skipped/);
  assert.deepEqual(readExcludedJobs(f.root), []);

  record(f.controller, f.root, { outcome: "skipped", reason, postingBlocked: true, evidence: sponsorship });
  await f.controller.tick();
  const listed = readExcludedJobs(f.root);
  assert.equal(listed.length, 1);
  assert.deepEqual([listed[0].key, listed[0].origin, listed[0].reason, listed[0].queueId], ["priority", "skipped", reason, f.controller.active.id]);
  assert.equal(f.controller.active.items[0].postingBlocked, true);
  assert.deepEqual(applicationCandidates(f.root).map((row) => row.key), ["try"]);
  const shown = f.controller.view().current.items[0];
  assert.deepEqual([shown.excludedOrigin, shown.excludedId], ["skipped", listed[0].id]);

  // The queue goes on with the next job, and a skip without the flag leaves its job selectable.
  assert.equal(f.launches.length, 2);
  record(f.controller, f.root, { outcome: "skipped", reason: "你审核后决定不投递此职位。" });
  await f.controller.tick();
  assert.equal(readExcludedJobs(f.root).length, 1);
  assert.equal(f.controller.active.items[1].postingBlocked, undefined);
  assert.deepEqual(applicationCandidates(f.root).map((row) => row.key), ["try"]);
  assert.equal(f.controller.view().finished[0].items[1].excludedId, null);
});

test("the user can exclude a skipped queue job by hand, and only a skipped one", async () => {
  const f = fixture();
  await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  record(f.controller, f.root, { outcome: "skipped", reason: "页面要求安全许可，但资料里没有。" });
  await f.controller.tick();
  const queue = f.controller.active;
  const [skipped, waiting] = queue.items;
  assert.throws(() => excludeSkippedItem(f.root, queue.id, waiting.id), /已跳过/);
  assert.throws(() => excludeSkippedItem(f.root, queue.id, "nope"), /找不到/);
  assert.equal(excludeSkippedItem(f.root, queue.id, skipped.id).added.length, 1);
  const [saved] = readExcludedJobs(f.root);
  assert.deepEqual([saved.key, saved.origin, saved.reason, saved.queueId], ["priority", "manual", "页面要求安全许可，但资料里没有。", queue.id]);
  assert.equal(excludeSkippedItem(f.root, queue.id, skipped.id).existing.length, 1);
  assert.deepEqual(applicationCandidates(f.root).map((row) => row.key), ["try"]);
});

test("prepare labels a job an application skipped as skipped, apart from manual exclusions", () => {
  const root = newRoot();
  excludeJobs(root, [{ ...job("Blocked Role", "Block Co", "Austin"), origin: "skipped", reason: "No sponsorship." }, job("Hidden Role", "Hide Co", "Austin")]);
  const dir = searchRun(root, "s1", [job("Blocked Role", "Block Co", "Austin"), job("Hidden Role", "Hide Co", "Austin"), job("Keep One")]);
  assert.equal(prepare(dir).status, 0);
  assert.deepEqual(preparedTitles(dir), ["Keep One"]);
  assert.deepEqual(readApplicationJson(join(dir, "history-excluded.json")).map((row) => [row.title, row.reason]), [["Blocked Role", "skipped"], ["Hidden Role", "manual"]]);
  // Records saved before origins existed count as manual.
  assert.deepEqual(readExcludedJobs(root).map((row) => excludedOrigin({ ...row, origin: undefined })), ["manual", "manual"]);
});

// ---- The page's API -----------------------------------------------------------------------------------------------------

test("the API excludes results from a saved search, lists and restores them, and never edits the search's files", async () => {
  const f = fixture();
  const PORT = 4260;
  const base = `http://127.0.0.1:${PORT}`;
  const app = createApp({ root: f.root, port: PORT, applicationLaunch: async () => {} });
  await new Promise((done) => (app.server.listening ? done() : app.server.once("listening", done)));
  try {
    const send = (path, method = "GET", json, origin = base) =>
      fetch(`${base}${path}`, { method, headers: { origin, ...(json ? { "content-type": "application/json" } : {}) }, body: json ? JSON.stringify(json) : undefined });
    const hashed = ["results.json", "initial-results.json", "screening-state.json", "screening.json"].map((name) => [name, readFileSync(join(f.dir, name), "utf8")]);

    assert.equal((await send("/api/excluded", "POST", { runId: f.runId, keys: [] })).status, 400);
    assert.equal((await send("/api/excluded", "POST", { runId: f.runId, keys: ["not-a-job"] })).status, 400);
    assert.equal((await send("/api/excluded", "POST", { runId: "missing-run", keys: ["priority"] })).status, 404);
    assert.equal((await send("/api/excluded", "POST", { runId: f.runId, keys: ["priority"] }, "http://evil.example")).status, 403);
    assert.deepEqual(readExcludedJobs(f.root), []);

    const excluded = await send("/api/excluded", "POST", { runId: f.runId, keys: ["priority", "low"] });
    assert.equal(excluded.status, 200);
    assert.deepEqual(await excluded.json(), { added: 2, existing: 0, refused: 0 });
    assert.deepEqual(await (await send("/api/excluded", "POST", { runId: f.runId, keys: ["priority"] })).json(), { added: 0, existing: 1, refused: 0 });

    const listed = (await (await send("/api/excluded")).json()).jobs;
    assert.deepEqual(listed.map((row) => row.key).sort(), ["low", "priority"]);
    assert.ok(listed.every((row) => row.runId === f.runId && row.url.startsWith("http://127.0.0.1")));

    const detail = await (await send(`/api/runs/${f.runId}`)).json();
    assert.deepEqual(detail.results.filter((row) => row.excludedId).map((row) => row.key).sort(), ["low", "priority"]);
    assert.equal(detail.results.length, 6);
    assert.deepEqual((await (await send("/api/applications")).json()).candidates.map((row) => row.key), ["try"]);
    for (const [name, text] of hashed) assert.equal(readFileSync(join(f.dir, name), "utf8"), text, `${name} must stay as it was`);

    assert.equal((await send("/api/excluded/restore", "POST", { ids: [] })).status, 400);
    const restored = await send("/api/excluded/restore", "POST", { ids: [listed.find((row) => row.key === "priority").id] });
    assert.deepEqual(await restored.json(), { restored: 1 });
    assert.deepEqual((await (await send("/api/applications")).json()).candidates.map((row) => row.key), ["priority", "try"]);
    assert.deepEqual((await (await send("/api/excluded")).json()).jobs.map((row) => row.key), ["low"]);

    // 排除此职位 under a skipped queue job: the job is read from the saved queue, and only a skipped one is accepted.
    await app.applications.start([{ runId: f.runId, key: "try", fingerprint: applicationCandidates(f.root).find((row) => row.key === "try").fingerprint }], "codex");
    const queue = app.applications.active;
    const item = queue.items[0];
    assert.equal((await send("/api/excluded/queue-item", "POST", { batchId: queue.id, itemId: item.id })).status, 409);
    record(app.applications, f.root, { outcome: "skipped", reason: "职位已关闭。" });
    await app.applications.tick();
    assert.equal((await send("/api/excluded/queue-item", "POST", { batchId: queue.id, itemId: "nope" })).status, 409);
    assert.equal((await send("/api/excluded/queue-item", "POST", { batchId: queue.id, itemId: item.id }, "http://evil.example")).status, 403);
    assert.deepEqual(await (await send("/api/excluded/queue-item", "POST", { batchId: queue.id, itemId: item.id })).json(), { added: 1, existing: 0 });
    const listing = await (await send("/api/applications")).json();
    assert.deepEqual(listing.finished[0].items.map((row) => [row.status, row.excludedOrigin]), [["skipped", "manual"]]);
    assert.deepEqual((await (await send("/api/excluded")).json()).jobs.map((row) => [row.key, row.origin, row.reason]).sort(), [["low", "manual", ""], ["try", "manual", "职位已关闭。"]]);

    // A list that cannot be read is an error the page shows, not an empty list.
    writeFileSync(join(f.root, EXCLUDED_JOBS_FILE), "{ not json", "utf8");
    assert.equal((await send("/api/excluded")).status, 409);
    assert.equal((await send(`/api/runs/${f.runId}`)).status, 200);
  } finally {
    await app.close();
  }
});
