import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ApplicationController, appliedJobs, applicationCandidates, applicationCommand, applicationItemFiles, readApplicationJson,
  requestSubmit, writeApplicationJson } from "../scripts/applications.mjs";
import { createApp } from "../ui/server.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { fixtureReviewDraft, prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious jobs and local mock data only; nothing here opens a real posting or starts a real agent.
const root = resolve("runs", `.application-manual-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let index = 0;
function fixture() {
  const seeded = seedApplicationFixtures(join(root, String(++index)));
  const launches = []; const interrupts = []; const notes = []; let stops = 0;
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); },
    stop: async () => { stops++; }, notify: text => notes.push(text),
    interrupt: (token, text) => { interrupts.push({ token, text }); return true; } });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  return { ...seeded, controller, launches, interrupts, notes, selection, stopCount: () => stops };
}
async function filled(f, keys = ["priority"]) {
  await f.controller.start(keys.map(f.selection), "codex", "");
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  prepareFixtureResume(dir, env);
  const draft = () => {
    const input = applicationCommand("context", dir, null, env);
    const path = join(input.workDir, `draft-${randomUUID()}.json`);
    writeApplicationJson(path, fixtureReviewDraft(input)); return path;
  };
  return { queue, dir, item, env, draft, review: () => prepareFixtureReview(dir, env),
    authorize: () => f.controller.authorizeSubmit(queue.id, env.AUTO_JOB_APPLICATION_TOKEN) };
}

test("taking a job over stops the agent without closing its browser, voids its token and holds the queue", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  const token = w.item.token;
  await assert.rejects(f.controller.finishManual(w.queue.id, w.item.id, "submitted"), /不在手动填写状态/);
  assert.throws(() => f.controller.manual("not-the-queue", w.item.id), /已不是当前投递任务/);
  const queued = f.controller.active.items[1];
  assert.throws(() => f.controller.manual(w.queue.id, queued.id), /已不是当前投递任务/);
  const summary = f.controller.manual(w.queue.id, w.item.id);
  assert.equal(summary.items[0].status, "manual");
  assert.equal(summary.items[0].token, undefined);
  const item = f.controller.active.items[0];
  assert.equal(item.status, "manual");
  assert.equal(item.token, null);
  assert.ok(item.manual.startedAt);
  assert.match(item.reason, /浏览器没有关闭/);
  // The session is interrupted, never stopped: stopping it would close the browser the user is filling in.
  assert.equal(f.stopCount(), 0);
  assert.equal(f.interrupts.length, 1);
  assert.equal(f.interrupts[0].token, token);
  assert.match(f.interrupts[0].text, /^\[界面消息\].*手动填写.*不要再使用任何浏览器工具/);
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).items[0].status, "manual");
  // Nothing the agent still runs is accepted, and nothing it wrote counts.
  assert.throws(() => applicationCommand("context", w.dir, null, w.env), /未获授权/);
  assert.throws(() => applicationCommand("review", w.dir, w.draft(), w.env), /未获授权/);
  assert.throws(() => w.authorize(), /未获授权/);
  const late = join(w.dir, w.item.id, "late.json");
  writeApplicationJson(late, { outcome: "applied", reason: "Too late", evidence: { url: "http://127.0.0.1/mock/done", text: "Submitted (mock)" } });
  assert.throws(() => applicationCommand("record", w.dir, late, w.env), /未获授权/);
  await f.controller.exited({ batchId: w.queue.id, itemId: w.item.id, token });
  await f.controller.tick();
  // The queue waits for the user: the next job is not opened (one browser, one job at a time) and the job cannot be picked twice.
  assert.equal(f.controller.active.items[0].status, "manual");
  assert.equal(f.controller.active.status, "running");
  assert.equal(f.launches.length, 1);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  assert.equal(f.controller.usesRun(w.item.runId), true);
  // A job in this state is neither skipped nor set aside nor taken over twice.
  await assert.rejects(f.controller.skip(w.queue.id, w.item.id), /正在手动填写/);
  await assert.rejects(f.controller.defer(w.queue.id, w.item.id), /稍后处理/);
  assert.throws(() => f.controller.manual(w.queue.id, w.item.id), /已经在手动填写/);
  assert.equal(f.stopCount(), 0);
});

test("a hand-submitted job is recorded as applied on the user's word, with no evidence, and the queue goes on", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  w.review();
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "awaiting_review");
  f.controller.manual(w.queue.id, w.item.id);
  await assert.rejects(f.controller.finishManual(w.queue.id, w.item.id, "maybe"), /无效/);
  await assert.rejects(f.controller.finishManual(w.queue.id, w.item.id, "toString"), /无效/);
  assert.equal(f.controller.active.items[0].status, "manual");
  assert.equal(f.stopCount(), 0);
  const done = await f.controller.finishManual(w.queue.id, w.item.id, "submitted");
  const [first, second] = f.controller.active.items;
  assert.equal(first.status, "applied");
  assert.equal(done.items[0].status, "applied");
  assert.equal(first.manual.outcome, "submitted");
  assert.ok(first.manual.finishedAt);
  assert.equal(first.evidence, null);
  assert.equal(first.token, null);
  assert.ok(first.finishedAt);
  assert.match(first.reason, /手动填写并提交.*确认提交成功/);
  // The session (and its browser) closes, and the next job opens.
  assert.equal(f.stopCount(), 1);
  assert.equal(second.status, "tailoring");
  assert.equal(f.launches.length, 2);
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).items[0].status, "applied");
  // It is a successful application like any other: later searches and queues leave it out.
  assert.deepEqual(appliedJobs(f.root).map(row => row.title), ["Mock Software Engineer"]);
  const candidate = applicationCandidates(f.root).find(row => row.key === "priority");
  assert.equal(candidate.selectable, false);
  assert.equal(candidate.applicationStatus, "applied");
  // The review the agent had saved is not what the user submitted, so it is never archived as the submitted review.
  assert.equal(first.submittedReview, undefined);
  const restarted = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} });
  assert.equal(restarted.active.items[0].status, "applied");
  assert.equal(restarted.active.items[0].submittedReview, undefined);
  assert.equal(restarted.active.items[0].manual.outcome, "submitted");
  assert.equal(applicationItemFiles(f.root, w.queue.id, w.item.id).submittedReview, null);
  await assert.rejects(f.controller.finishManual(w.queue.id, w.item.id, "submitted"), /不是当前投递任务/);
});

test("after filling by hand the user can say it was not submitted, or that they are not sure", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  f.controller.manual(w.queue.id, w.item.id);
  await f.controller.finishManual(w.queue.id, w.item.id, "not_submitted");
  const [first, second] = f.controller.active.items;
  assert.equal(first.status, "failed");
  assert.equal(first.manual.outcome, "not_submitted");
  assert.match(first.reason, /没有提交成功/);
  assert.equal(second.status, "tailoring");
  assert.deepEqual(appliedJobs(f.root), []);
  // A failed hand attempt is not an application: the job can be chosen again later.
  await f.controller.pause(true);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, true);

  const g = fixture(); const v = await filled(g, ["priority", "try"]);
  g.controller.manual(v.queue.id, v.item.id);
  await g.controller.finishManual(v.queue.id, v.item.id, "unsure");
  assert.equal(g.controller.active.items[0].status, "uncertain");
  assert.equal(g.controller.active.items[0].manual.outcome, "unsure");
  assert.match(g.notes.at(-1), /待核实/);
  assert.deepEqual(appliedJobs(g.root), []);
  // Nobody knows whether it went through: it is not offered again.
  await g.controller.pause(true);
  assert.equal(applicationCandidates(g.root).find(row => row.key === "priority").selectable, false);
  assert.equal(g.controller.active.items[0].status, "uncertain");
});

test("a job that was approved or is waiting for the user can be taken over, and so can one that started submitting", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  await f.controller.tick();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  assert.equal(f.controller.active.items[0].status, "approved");
  f.controller.manual(w.queue.id, w.item.id);
  assert.equal(f.controller.active.items[0].status, "manual");
  // The approval died with the takeover: the agent cannot submit it.
  assert.throws(() => w.authorize(), /未获授权/);
  // With nothing behind it, finishing ends the queue.
  await f.controller.finishManual(w.queue.id, w.item.id, "submitted");
  assert.equal(f.controller.active.status, "complete");
  assert.equal(f.launches.length, 1);

  const g = fixture(); const v = await filled(g, ["priority", "try"]);
  applicationCommand("waiting", v.dir, "Please solve the mock CAPTCHA.", v.env);
  await g.controller.tick();
  assert.equal(g.controller.active.items[0].status, "waiting");
  g.controller.manual(v.queue.id, v.item.id);
  assert.equal(g.controller.active.items[0].status, "manual");

  const h = fixture(); const u = await filled(h, ["priority", "try"]);
  const { reviewSha256: sha } = u.review();
  h.controller.approve(u.queue.id, u.item.id, sha);
  assert.equal(u.authorize().status, "submitting");
  assert.equal(h.controller.active.items[0].status, "submitting");
  // After the click the user can take over too (a CAPTCHA, a code, a page nobody expected); the spent click is not repeated.
  h.controller.manual(u.queue.id, u.item.id);
  assert.equal(h.controller.active.items[0].status, "manual");
  assert.equal(h.controller.active.items[0].attention, undefined);
  assert.equal(h.interrupts.length, 1);
  assert.throws(() => u.authorize(), /未获授权/);
  assert.equal(h.stopCount(), 0);
  await h.controller.finishManual(u.queue.id, u.item.id, "submitted");
  assert.equal(h.controller.active.items[0].status, "applied");

  // A result the agent has just recorded is not discarded by a takeover either.
  const k = fixture(); const t = await filled(k, ["priority", "try"]);
  const outcome = join(t.dir, t.item.id, "outcome.json");
  writeApplicationJson(outcome, { outcome: "failed", reason: "Fictional failure recorded in a test." });
  applicationCommand("record", t.dir, outcome, t.env);
  assert.throws(() => k.controller.manual(t.queue.id, t.item.id), /刚刚已经记录/);
  assert.equal(k.interrupts.length, 0);
  await k.controller.tick();
  assert.equal(k.controller.active.items[0].status, "failed");
});

test("pausing, ending or restarting while the user fills by hand closes the browser and leaves the job to be verified", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  f.controller.manual(w.queue.id, w.item.id);
  await f.controller.pause();
  const [first, second] = f.controller.active.items;
  assert.equal(f.controller.active.status, "paused");
  assert.equal(first.status, "uncertain");
  assert.equal(first.manual.outcome, "interrupted");
  assert.match(first.reason, /手动填写.*无法确认/);
  assert.equal(second.status, "queued");
  assert.equal(f.stopCount(), 1);
  // It is not retried by a resume and cannot be chosen again.
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  await f.controller.resume();
  assert.equal(first.status, "uncertain");
  assert.equal(second.status, "tailoring");

  const g = fixture(); const v = await filled(g, ["priority", "try"]);
  g.controller.manual(v.queue.id, v.item.id);
  const restarted = new ApplicationController({ root: g.root, launch: async () => {}, stop: async () => {} });
  assert.equal(restarted.active.status, "paused");
  assert.equal(restarted.active.items[0].status, "uncertain");
  assert.equal(restarted.active.items[0].manual.outcome, "interrupted");
  assert.equal(restarted.active.items[0].token, null);
  assert.deepEqual(appliedJobs(g.root), []);

  const h = fixture(); const u = await filled(h, ["priority", "try"]);
  h.controller.manual(u.queue.id, u.item.id);
  await h.controller.pause(true);
  assert.deepEqual(h.controller.active.items.map(row => row.status), ["uncertain", "cancelled"]);
});

test("HTTP: taking a job over and saying how it went are page actions", async () => {
  const f = fixture(); const launches = [];
  const app = createApp({ root: f.root, port: 4233, applicationLaunch: async (...args) => launches.push(args) });
  if (!app.server.listening) await once(app.server, "listening");
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    const start = { selections: ["priority", "try"].map(f.selection), agent: "codex", materials: applicationMaterials(f.root) };
    assert.equal((await post("/api/applications/start", start)).status, 200);
    const queue = app.applications.active; const item = queue.items[0];
    const dir = join(f.root, "runs", queue.id);
    const env = { AUTO_JOB_APPLICATION_TOKEN: item.token, AUTO_JOB_UI_PORT: String(app.server.address().port) };
    prepareFixtureResume(dir, env);
    const body = { batchId: queue.id, itemId: item.id };
    assert.equal((await post("/api/applications/manual", body, {})).status, 403);
    assert.equal((await post("/api/applications/manual", body, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/applications/manual", { ...body, itemId: "other" })).status, 409);
    const taken = await post("/api/applications/manual", body);
    assert.equal(taken.status, 200);
    const shown = (await taken.json()).queue.items[0];
    assert.equal(shown.status, "manual");
    assert.equal(shown.token, undefined);
    assert.equal(launches.length, 1);
    // The agent's worker commands are refused now, including the gate that allows a final click.
    await assert.rejects(requestSubmit(dir, env), /未获授权/);
    assert.equal((await post("/api/applications/manual", body)).status, 409);
    assert.equal((await post("/api/applications/manual-result", body, {})).status, 403);
    assert.equal((await post("/api/applications/manual-result", { ...body, outcome: "done" })).status, 409);
    assert.equal((await post("/api/applications/manual-result", { ...body, itemId: "other", outcome: "submitted" })).status, 409);
    const done = await post("/api/applications/manual-result", { ...body, outcome: "submitted" });
    assert.equal(done.status, 200);
    assert.deepEqual((await done.json()).queue.items.map(row => row.status), ["applied", "tailoring"]);
    assert.equal(launches.length, 2);
    assert.deepEqual(appliedJobs(f.root).map(row => row.title), ["Mock Software Engineer"]);
    assert.equal((await post("/api/applications/manual-result", { ...body, outcome: "submitted" })).status, 409);
  } finally { await app.close(); }
});
