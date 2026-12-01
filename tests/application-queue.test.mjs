import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { ApplicationController, applicationCandidates, applicationCommand, applicationIdentity, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { WorkflowController } from "../ui/workflow.mjs";
import { fictionalResumeDraft, fixtureReview, prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";
import { applicationMaterials, postingContentHash } from "../scripts/application-resumes.mjs";
import { ENGLISH, withAgentLanguage } from "../ui/public/language.js";

const testRoot = resolve("runs", `.application-tests-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeApplicationJson(join(testRoot, "run.json"), { kind: "test" });
test.after(() => {
  assert.equal(dirname(testRoot), resolve("runs"));
  rmSync(testRoot, { recursive: true, force: true });
});
let index = 0;
function fixture() {
  const seeded = seedApplicationFixtures(join(testRoot, String(++index)));
  const launches = []; let stops = 0;
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); }, stop: async () => { stops++; } });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  return { ...seeded, controller, launches, selection, stopCount: () => stops };
}
function worker(f) {
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  const command = (name, arg) => applicationCommand(name, dir, arg, env);
  const record = result => { const path = join(dir, item.id, "outcome.json"); writeApplicationJson(path, result); return command("record", path); };
  // The full gate: save the review, approve it as the user would in the page, then the submitting check.
  const submit = () => {
    if (f.controller.active.items.find(row => row.id === item.id)?.status !== "approved") {
      const { reviewSha256 } = prepareFixtureReview(dir, env);
      f.controller.approve(queue.id, item.id, reviewSha256);
    }
    return f.controller.authorizeSubmit(queue.id, env.AUTO_JOB_APPLICATION_TOKEN);
  };
  return { queue, dir, item, env, command, record, submit };
}

test("only complete, genuine second-stage try/priority decisions are candidates", () => {
  const f = fixture();
  assert.deepEqual(applicationCandidates(f.root).map(row => row.key), ["priority", "try"]);
  const results = readApplicationJson(join(f.dir, "results.json"));
  results.find(row => row.key === "cannot").applicationLevel = "priority_apply";
  results.find(row => row.key === "low").screeningStatus = "complete";
  results.find(row => row.key === "low").applicationLevel = "priority_apply";
  results.find(row => row.key === "unavailable").screeningStatus = "complete";
  results.find(row => row.key === "unavailable").applicationLevel = "priority_apply";
  writeApplicationJson(join(f.dir, "results.json"), results);
  assert.deepEqual(applicationCandidates(f.root).map(row => row.key), ["priority", "try"]);
  const state = readApplicationJson(join(f.dir, "screening-state.json"));
  state.status = "in_progress"; writeApplicationJson(join(f.dir, "screening-state.json"), state);
  assert.equal(applicationCandidates(f.root).length, 0);
  state.status = "complete"; state.initialHash = "stale"; writeApplicationJson(join(f.dir, "screening-state.json"), state);
  assert.equal(applicationCandidates(f.root).length, 0);
});
test("candidates carry the second-stage matches and gaps for the job list", () => {
  const f = fixture();
  const rows = applicationCandidates(f.root);
  assert.deepEqual(rows.find(row => row.key === "priority").screeningMatches, ["JavaScript experience", "Relevant projects"]);
  assert.deepEqual(rows.find(row => row.key === "priority").screeningGaps, ["Industry knowledge"]);
  assert.deepEqual(rows.find(row => row.key === "try").screeningMatches, ["Relevant project experience"]);
  assert.deepEqual(rows.find(row => row.key === "try").screeningGaps, ["Reporting experience to verify"]);
});
test("server selection gate rejects excluded, unknown and duplicate jobs", async () => {
  const f = fixture();
  for (const key of ["cannot", "low", "unavailable", "skipped", "missing"]) await assert.rejects(f.controller.start([f.selection(key)], "codex"));
  await assert.rejects(f.controller.start([f.selection("priority"), f.selection("priority")], "codex"), /重复/);
  assert.equal(f.launches.length, 0);
  assert.equal(applicationIdentity("https://www.linkedin.com/jobs/search/?currentJobId=123&trk=foo"), applicationIdentity("https://www.linkedin.com/jobs/view/123/"));
  assert.equal(applicationIdentity("https://example.invalid/job/1?utm_source=test"), applicationIdentity("https://example.invalid/job/1"));
  assert.throws(() => applicationIdentity("javascript:alert(1)"));
});
test("a stale selection or changed resume cannot silently replace what the user approved", async () => {
  const f = fixture();
  await assert.rejects(f.controller.start([{ ...f.selection("priority"), fingerprint: "old" }], "codex"), /变化/);
  await assert.rejects(f.controller.start([f.selection("priority")], "codex", "", { name: "older-resume.pdf", updatedAt: "old" }), /简历/);
  assert.equal(f.launches.length, 0);
});
test("selected jobs run serially in fresh sessions; materials are frozen; success needs evidence", async () => {
  const f = fixture();
  const originalInitial = readFileSync(join(f.dir, "initial-results.json"), "utf8");
  const originalScreen = readFileSync(join(f.dir, "screening.json"), "utf8");
  await f.controller.start([f.selection("priority"), f.selection("try")], "codex", "Test notes");
  assert.equal(f.launches.length, 1);
  let w = worker(f);
  const input = w.command("context");
  assert.equal(input.job.key, "priority");
  assert.equal(input.notes, "Test notes");
  writeFileSync(join(f.root, "resume", "Resume.pdf"), "changed after selection");
  assert.match(readFileSync(input.baseResumePath, "utf8"), /Fictional Candidate/);
  assert.equal(input.resumePath, null);
  assert.throws(() => w.submit(), /专属简历/);
  prepareFixtureResume(w.dir, w.env);
  assert.throws(() => w.record({ outcome: "applied", reason: "clicked submit" }), /确认/);
  w.submit();
  assert.throws(() => w.submit(), /重复提交/);
  assert.throws(() => w.record({ outcome: "failed", reason: "timeout" }), /uncertain/);
  w.record({ outcome: "applied", reason: "Mock success", evidence: { url: "http://127.0.0.1/mock/confirmation", text: "Application submitted (mock)" } });
  const oldToken = w.env.AUTO_JOB_APPLICATION_TOKEN;
  await f.controller.tick();
  assert.equal(f.launches.length, 2);
  w = worker(f);
  assert.equal(w.item.key, "try"); assert.notEqual(w.item.token, oldToken);
  w.record({ outcome: "failed", reason: "Mock required qualification missing before submit" });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "complete");
  assert.deepEqual(f.controller.active.items.map(item => item.status), ["applied", "failed"]);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  await assert.rejects(f.controller.start([f.selection("priority")], "codex"));
  assert.equal(readFileSync(join(f.dir, "initial-results.json"), "utf8"), originalInitial);
  assert.equal(readFileSync(join(f.dir, "screening.json"), "utf8"), originalScreen);
  assert.ok(!JSON.stringify(f.controller.view()).includes(oldToken));
});
test("view() lists only ended queues as finished; a running or paused queue stays out of it", async () => {
  const f = fixture();
  assert.deepEqual(f.controller.view().finished, []);
  await f.controller.start([f.selection("priority")], "codex");
  const first = f.controller.active.id;
  assert.equal(f.controller.view().finished.length, 0);
  await f.controller.pause();
  assert.equal(f.controller.view().current.status, "paused");
  assert.equal(f.controller.view().finished.length, 0);
  // Ending the queue moves it over; `current` still describes the newest queue, and the page tells live from ended by its status.
  await f.controller.pause(true);
  let view = f.controller.view();
  assert.deepEqual(view.finished.map(row => [row.id, row.status]), [[first, "cancelled"]]);
  assert.equal(view.current.id, first);
  // A second queue runs to completion: both are finished then, newest first, and no worker token leaks out.
  await f.controller.start([f.selection("priority")], "codex");
  const second = f.controller.active.id;
  assert.equal(f.controller.view().finished.length, 1);
  const w = worker(f);
  prepareFixtureResume(w.dir, w.env);
  w.submit();
  w.record({ outcome: "applied", reason: "Mock success", evidence: { url: "http://127.0.0.1/mock/confirmation", text: "Application submitted (mock)" } });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "complete");
  view = f.controller.view();
  assert.deepEqual(view.finished.map(row => [row.id, row.status]), [[second, "complete"], [first, "cancelled"]]);
  assert.equal(view.finished[0].items[0].status, "applied");
  assert.ok(!JSON.stringify(view.finished).includes(w.env.AUTO_JOB_APPLICATION_TOKEN));
  // Deleting an ended queue removes it from the list; the other stays.
  f.controller.deleteQueue(first);
  assert.deepEqual(f.controller.view().finished.map(row => row.id), [second]);
});
test("view() keeps every ended queue, so a long history never hides applied jobs from the finished list", async () => {
  const f = fixture();
  await f.controller.start([f.selection("priority")], "codex");
  const w = worker(f);
  prepareFixtureResume(w.dir, w.env);
  w.submit();
  w.record({ outcome: "applied", reason: "Mock success", evidence: { url: "http://127.0.0.1/mock/confirmation", text: "Application submitted (mock)" } });
  await f.controller.tick();
  const template = readApplicationJson(join(w.dir, "application-queue.json"));
  // 120 more ended queues, each with one applied job: 121 in all, more than the page used to keep.
  for (let n = 0; n < 120; n++) {
    const copy = { ...template, id: `copy-${String(n).padStart(3, "0")}`, createdAt: new Date(Date.parse(template.createdAt) - (n + 1) * 60000).toISOString() };
    copy.items = template.items.map(item => ({ ...item, id: randomUUID() }));
    mkdirSync(join(f.root, "runs", copy.id), { recursive: true });
    writeApplicationJson(join(f.root, "runs", copy.id, "application-queue.json"), copy);
  }
  const view = f.controller.view();
  assert.equal(view.finished.length, 121);
  assert.equal(view.finished.reduce((sum, row) => sum + row.items.filter(item => item.status === "applied").length, 0), 121);
});
test("pause revokes a worker; resume rotates its token; cancel never launches the next job", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f);
  await f.controller.pause();
  assert.equal(f.controller.active.items[0].status, "queued");
  assert.throws(() => w.submit(), /暂停/);
  await f.controller.resume("New truthful answer");
  const resumed = worker(f);
  assert.notEqual(resumed.item.token, w.env.AUTO_JOB_APPLICATION_TOKEN);
  assert.equal(resumed.command("context").notes, "New truthful answer");
  await f.controller.pause(true);
  await f.controller.tick();
  assert.equal(f.launches.length, 2);
  assert.equal(f.controller.active.status, "cancelled");
  assert.equal(applicationCandidates(f.root).every(row => row.selectable), true);
});
test("interrupted submission stays uncertain and is never retried on resume", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  await f.controller.pause();
  assert.equal(f.controller.active.items[0].status, "uncertain");
  await f.controller.resume();
  assert.equal(worker(f).item.key, "try");
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  await f.controller.pause(true);
  await assert.rejects(f.controller.start([f.selection("priority")], "codex"));
});
test("an uncertain result is kept for checking by hand and does not stop the jobs behind it", async () => {
  const notes = [];
  const f = fixture();
  f.controller.notify = message => notes.push(message);
  await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  // A site whose last step button ("Complete") sent the application without the review gate: no submitting state was granted.
  let w = worker(f); prepareFixtureResume(w.dir, w.env);
  w.record({ outcome: "uncertain", reason: "网站显示已申请，但没有确认页。", evidence: { url: "http://127.0.0.1/mock/home", text: "Status APPLIED; no confirmation page", screenshot: "browser/status.png" } });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "running");
  assert.equal(f.controller.active.items[0].status, "uncertain");
  assert.equal(f.controller.active.items[0].evidence.screenshot, "browser/status.png");
  assert.equal(f.launches.length, 2);
  assert.equal(worker(f).item.key, "try");
  assert.equal(notes.length, 1); assert.match(notes[0], /待核实/);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  // The same after the final click: the job is never retried, the queue simply moves on.
  w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  w.record({ outcome: "uncertain", reason: "点击提交后页面没有确认。", evidence: { text: "Page stayed on the form." } });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "complete");
  assert.deepEqual(f.controller.active.items.map(row => row.status), ["uncertain", "uncertain"]);
});
test("restart recovers a submitting worker as uncertain and revokes its token", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  const recovered = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} });
  assert.equal(recovered.active.status, "paused");
  assert.equal(recovered.active.items[0].status, "uncertain");
  assert.throws(() => w.submit(), /暂停/);
});
test("verdict changes are checked again immediately before submit and before the next job", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env);
  const decisions = readApplicationJson(join(f.dir, "screening.json"));
  decisions.priority.applicationLevel = "cannot_apply";
  decisions.try.applicationLevel = "cannot_apply";
  writeApplicationJson(join(f.dir, "screening.json"), decisions);
  assert.throws(() => w.submit(), /变化/);
  w.record({ outcome: "skipped", reason: "Screening changed" });
  await f.controller.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.controller.active.status, "complete");
  assert.deepEqual(f.controller.active.items.map(item => item.status), ["skipped", "skipped"]);
});
test("waiting keeps the same worker alive; missing information pauses the queue", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); w.command("waiting", "Mock login needed");
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "waiting"); assert.equal(f.stopCount(), 0);
  w.command("ready"); w.record({ outcome: "needs_user", reason: "Mock start date required" });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "paused"); assert.equal(f.launches.length, 1);
});
test("a verification code after the final click keeps the worker and its browser alive until the job is recorded", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env);
  // Before the final click a code is an ordinary waiting state.
  assert.throws(() => w.command("verification", "too early"), /waiting/);
  w.submit();
  // Once submitting ran, waiting is refused and record would close the browser: verification is the only way to wait.
  assert.throws(() => w.command("waiting", "code needed"), /verification/);
  assert.throws(() => w.command("verification", "   "), /写明/);
  const note = "请在已打开的 Chrome 里输入邮箱收到的验证码并点击提交。";
  assert.equal(w.command("verification", note).status, "submitting");
  await f.controller.tick();
  const [first] = f.controller.active.items;
  assert.equal(first.status, "submitting"); assert.equal(first.verification.message, note); assert.equal(first.reason, note);
  assert.equal(f.stopCount(), 0); assert.equal(f.launches.length, 1);
  assert.equal(f.controller.view().current.items[0].verification.message, note);
  // It is still the one approved submission: no second submit, and no other queue may apply to the same job.
  assert.throws(() => w.submit(), /重复提交/);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  // A wrong code makes the worker ask again; the user then finishes in the browser and the worker records the confirmation.
  assert.equal(w.command("verification", "验证码错误，请重新输入。").status, "submitting");
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].verification.message, "验证码错误，请重新输入。"); assert.equal(f.stopCount(), 0);
  w.record({ outcome: "applied", reason: "Mock success after the code", evidence: { url: "http://127.0.0.1/mock/confirmation", text: "Application submitted (mock)" } });
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "applied"); assert.ok(!("verification" in f.controller.active.items[0]));
  assert.equal(f.stopCount(), 1); assert.equal(f.launches.length, 2);
});
test("only the user's confirmation in the page allows one more click after the code, once per code request", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env);
  const submitAgain = () => f.controller.authorizeSubmit(w.queue.id, w.env.AUTO_JOB_APPLICATION_TOKEN);
  w.submit();
  const messages = []; f.controller.inject = (token, text) => messages.push({ token, text });
  const itemId = w.item.id;
  // No code request yet, or a request nobody confirmed: the approval is spent, so another click is refused.
  assert.throws(() => f.controller.confirmCode(w.queue.id, itemId), /没有在等待验证码/);
  assert.throws(submitAgain, /重复提交/);
  w.command("verification", "Enter the emailed code in Chrome");
  await f.controller.tick();
  assert.throws(submitAgain, /我已输入验证码/);
  // Terminal text, a stale page or another worker's token cannot confirm; only confirmCode on this running item can.
  assert.throws(() => f.controller.confirmCode(w.queue.id, "other-item"), /不是当前投递任务/);
  assert.throws(() => f.controller.confirmCode("other-queue", itemId), /不是当前投递任务/);
  const view = f.controller.confirmCode(w.queue.id, itemId);
  assert.ok(view.items[0].verification.confirmedAt); assert.equal(messages.length, 1);
  assert.equal(messages[0].token, w.env.AUTO_JOB_APPLICATION_TOKEN); assert.match(messages[0].text, /\[界面消息\]/);
  assert.throws(() => f.controller.confirmCode(w.queue.id, itemId), /已经通知/);
  assert.throws(() => f.controller.authorizeSubmit(w.queue.id, "wrong-token"), /未获授权/);
  // The screening verdict must be unchanged, as for the first click.
  const decisions = readApplicationJson(join(f.dir, "screening.json"));
  const level = decisions.priority.applicationLevel;
  decisions.priority.applicationLevel = "cannot_apply"; writeApplicationJson(join(f.dir, "screening.json"), decisions);
  assert.throws(submitAgain, /变化/);
  decisions.priority.applicationLevel = level; writeApplicationJson(join(f.dir, "screening.json"), decisions);
  // One confirmation allows exactly one more click, and the item stays submitting and the browser open.
  assert.deepEqual(submitAgain(), { status: "submitting", afterVerification: true });
  assert.ok(f.controller.active.items[0].verification.submittedAt);
  assert.throws(submitAgain, /我已输入验证码/);
  assert.equal(f.controller.active.items[0].status, "submitting"); assert.equal(f.stopCount(), 0);
  // The wrong code is announced as a new request: the user must confirm again before another click.
  w.command("verification", "Wrong code, enter the new one");
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].verification.confirmedAt, undefined);
  assert.throws(submitAgain, /我已输入验证码/);
  f.controller.confirmCode(w.queue.id, itemId);
  // A newer request voids a confirmation that was not used yet (the page was not ready).
  w.command("verification", "Code field is empty, enter it first");
  await f.controller.tick();
  assert.throws(submitAgain, /我已输入验证码/);
  f.controller.confirmCode(w.queue.id, itemId);
  await f.controller.pause();
  assert.equal(f.controller.active.items[0].status, "uncertain");
  assert.throws(submitAgain, /暂停/);
});
test("a confirmation does not survive a restart and the approval-less click stays refused", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  w.command("verification", "Enter the emailed code in Chrome");
  await f.controller.tick();
  f.controller.confirmCode(w.queue.id, w.item.id);
  const recovered = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} });
  assert.equal(recovered.active.items[0].status, "uncertain");
  assert.throws(() => recovered.authorizeSubmit(w.queue.id, w.env.AUTO_JOB_APPLICATION_TOKEN), /暂停/);
  assert.throws(() => recovered.confirmCode(w.queue.id, w.item.id), /不是当前投递任务/);
});
test("pausing or giving up while a code is awaited leaves the job to be checked by hand; needs_user needs page evidence", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  let w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  w.command("verification", "Enter the emailed code in Chrome");
  await f.controller.tick();
  assert.throws(() => w.record({ outcome: "needs_user", reason: "Code needed" }), /uncertain/);
  w.record({ outcome: "needs_user", reason: "Code needed", evidence: { text: "Submit application is disabled; no confirmation page." } });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "paused");
  assert.equal(f.controller.active.items[0].status, "needs_user"); assert.ok(!("verification" in f.controller.active.items[0]));
  // Pausing while the code is awaited closes the browser and never retries the submission.
  await f.controller.resume();
  w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  w.command("verification", "Enter the emailed code in Chrome");
  await f.controller.tick();
  await f.controller.pause();
  const [paused] = f.controller.active.items;
  assert.equal(paused.status, "uncertain"); assert.ok(!("verification" in paused));
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
});
test("a result whose Chinese was turned into question marks by the shell is refused, not saved", async () => {
  const { assertTextIntact } = await import("../scripts/applications.mjs");
  // What `@'...'@ | node -` in Windows PowerShell saved for "LinkedIn 页面确认申请已提交给 Cobalt。".
  const lost = "LinkedIn ?????????? Cobalt?";
  assert.throws(() => assertTextIntact({ reason: lost }, "结果 JSON"), /question marks/);
  assert.throws(() => assertTextIntact({ steps: [{ fields: [{ value: `ok ${String.fromCharCode(0xFFFD)}` }] }] }, "x"), /question marks/);
  // One or two question marks, and a URL's query string, are ordinary text.
  const fine = { reason: "LinkedIn 页面确认申请已提交给 Cobalt。", evidence: { url: "https://x.example/a?b=1&c=???", text: "Really? Why??" } };
  assert.equal(assertTextIntact(fine, "x"), fine);
  assert.equal(assertTextIntact(null, "x"), null);

  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  const evidence = { url: "http://127.0.0.1/mock/confirmation", text: "Application submitted (mock)" };
  assert.throws(() => w.record({ outcome: "applied", reason: lost, evidence }), /question marks/);
  assert.equal(existsSync(join(w.dir, w.item.id, "result.json")), false);
  assert.equal(f.controller.active.items[0].status, "submitting");
  // Written again with the characters intact, the same result is accepted.
  w.record({ outcome: "applied", reason: "LinkedIn 页面确认申请已提交给 Cobalt。", evidence });
  assert.equal(readApplicationJson(join(w.dir, w.item.id, "result.json")).reason, "LinkedIn 页面确认申请已提交给 Cobalt。");
});
test("a late result cannot advance a cancelled queue", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  const w = worker(f); await f.controller.pause(true);
  writeApplicationJson(join(w.dir, w.item.id, "result.json"), { token: w.env.AUTO_JOB_APPLICATION_TOKEN, itemId: w.item.id, outcome: "applied", reason: "late" });
  await f.controller.tick();
  assert.equal(f.launches.length, 1); assert.equal(f.controller.active.status, "cancelled");
});
test("real server session functions preserve two-stage isolation and launch a fresh tokenized application process per job", async () => {
  const f = fixture();
  const processes = []; const launchOptions = [];
  const source = readFileSync(resolve("ui/server.mjs"), "utf8");
  const section = source.slice(source.indexOf("// ---- Agent session"), source.indexOf("// ---- Runs and files"));
  const context = vm.createContext({
    ROOT: f.root, RUNS_DIR: join(f.root, "runs"), CODE_ROOT: resolve("."), PORT: 4299, randomUUID, BACKLOG_LIMIT: 256 * 1024, ApplicationController, WorkflowController,
    applicationLaunch: undefined, AGENTS: { codex: "Codex" }, join,
    process: { platform: "linux", env: { AUTO_JOB_APPLICATION_TOKEN: "unrelated-old-token" } },
    cleanPrompt: text => text, withAgentLanguage, ENGLISH, uiLocale: "zh-CN",
    buildLaunch: (agent, root, prompt, options) => { launchOptions.push(options); return { file: "fake-agent", args: [prompt] }; },
    pty: { spawn(file, args, options) {
      const proc = { pid: processes.length + 1000, options, args, killed: false, onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; },
        kill() { this.killed = true; this.exit?.({ exitCode: 0 }); } };
      processes.push(proc); return proc;
    } },
    setInterval: () => ({ unref() {} }), setTimeout, clearTimeout, console, HttpError: class extends Error {},
    telegram: { noteInput() {} },
    mailbox: { sendStatus: () => ({ available: false, from: null, reason: "No Gmail in this test." }) },
  });
  vm.runInContext(`${section}\nglobalThis.searchFlow = workflow; globalThis.applicationFlow = applications; globalThis.closeSession = stopSession;`, context);
  await context.searchFlow.start(f.runId, "codex", "FIRST_STAGE_SECRET", ENGLISH);
  const first = processes[0]; first.data("FIRST_TRANSCRIPT_SECRET");
  assert.match(first.args[0], /AutoJob display language: English/);
  assert.equal(first.options.env.AUTO_JOB_LOCALE, ENGLISH);
  assert.equal(first.options.env.AUTO_JOB_APPLICATION_TOKEN, undefined);
  const flow = context.searchFlow.active;
  const state = readApplicationJson(join(f.dir, "screening-state.json"));
  writeApplicationJson(join(f.dir, "screening-handoff.json"), { token: flow.token, phase: "initial", initialHash: state.initialHash });
  await context.searchFlow.tick();
  assert.equal(first.killed, true); assert.equal(processes.length, 2);
  assert.equal(launchOptions[1].browser, false);
  assert.match(processes[1].args[0], /AutoJob display language: English/);
  assert.equal(processes[1].options.env.AUTO_JOB_PHASE, "screening");
  assert.doesNotMatch(vm.runInContext("backlog", context), /FIRST_TRANSCRIPT_SECRET/);
  writeApplicationJson(join(f.dir, "workflow-finished.json"), { token: flow.token, phase: "screening", initialHash: state.initialHash });
  await context.searchFlow.tick(); assert.equal(flow.status, "complete");
  f.controller = context.applicationFlow;
  await f.controller.start([f.selection("priority"), f.selection("try")], "codex", "", null, { locale: ENGLISH });
  assert.equal(processes[1].killed, true); assert.equal(processes.length, 3);
  const applicationProcess = processes[2];
  assert.match(applicationProcess.args[0], /AutoJob display language: English/);
  assert.ok(applicationProcess.options.env.AUTO_JOB_APPLICATION_TOKEN);
  assert.equal(applicationProcess.options.env.AUTO_JOB_PHASE, undefined);
  assert.equal(launchOptions[2].browser, true);
  assert.match(launchOptions[2].outputDir, /runs.*applications.*browser/);
  assert.equal(launchOptions[2].uiPort, 4299);
  assert.equal(launchOptions[2].applicationToken, applicationProcess.options.env.AUTO_JOB_APPLICATION_TOKEN);
  assert.equal(launchOptions[1].applicationToken, undefined);
  assert.equal(applicationProcess.options.env.AUTO_JOB_UI_PORT, "4299");
  assert.equal(processes[1].options.env.AUTO_JOB_UI_PORT, undefined);
  const w = worker(f); prepareFixtureResume(w.dir, w.env); w.submit();
  w.record({ outcome: "applied", reason: "Local fake process success", evidence: { url: "http://127.0.0.1/mock", text: "Mock success" } });
  await f.controller.tick();
  assert.equal(applicationProcess.killed, true); assert.equal(processes.length, 4);
  assert.notEqual(processes[3].options.env.AUTO_JOB_APPLICATION_TOKEN, applicationProcess.options.env.AUTO_JOB_APPLICATION_TOKEN);
  await context.closeSession();
  assert.equal(f.controller.active.status, "paused");
});

test("tailoring freezes the exact named base and root knowledge base, regardless of newer uploads or reference names", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "resume", "newest-unrelated.txt"), "Must never become the application base");
  writeFileSync(join(f.root, "reference", "knowledge-base.md"), "Unrelated screening copy");
  const materials = applicationMaterials(f.root);
  await f.controller.start([f.selection("priority")], "codex", "", materials);
  const w = worker(f); const input = w.command("context");
  assert.equal(input.resumeName, "Resume.pdf");
  assert.match(readFileSync(input.knowledgeBasePath, "utf8"), /Fictional knowledge base/);
  assert.equal(input.resumePath, null);
  assert.ok(input.frozen.skillPaths.every(path => path.startsWith(w.dir)));
  writeFileSync(join(f.root, "knowledge-base.md"), "Changed after start");
  assert.match(readFileSync(input.knowledgeBasePath, "utf8"), /Fictional knowledge base/);
  await f.controller.pause(true);
  await assert.rejects(f.controller.start([f.selection("priority")], "codex", "", materials), /知识库.*变化/);
  unlinkSync(join(f.root, "resume", "Resume.pdf"));
  await assert.rejects(f.controller.start([f.selection("priority")], "codex"), /Resume/);
});

test("each selected job owns an independently rendered and registered resume", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex");
  let w = worker(f);
  const first = prepareFixtureResume(w.dir, w.env);
  const firstResume = w.command("context").tailoredResume;
  assert.equal(first.pageCount, 2);
  assert.equal(first.pageImages.length, 2);
  assert.match(readApplicationJson(first.sourcePath).sections[0].text, /Mock Software Engineer/);
  w.record({ outcome: "skipped", reason: "Local test completed without external application" });
  await f.controller.tick(); w = worker(f);
  assert.equal(w.command("context").resumePath, null);
  const second = prepareFixtureResume(w.dir, w.env);
  assert.notEqual(first.pdfPath, second.pdfPath);
  assert.notEqual(firstResume.files[0].sha256, w.command("context").tailoredResume.files[0].sha256);
  assert.match(readApplicationJson(second.sourcePath).sections[0].text, /Mock Data Analyst/);
  const badReview = join(w.command("context").workDir, "wrong-review.json");
  writeApplicationJson(badReview, fixtureReview(first));
  assert.throws(() => w.command("register-resume", badReview), /当前版本/);
  assert.equal(existsSync(first.pdfPath), true);
});

test("the configured profile overrides default files and supports a one-page resume without publications", async () => {
  const f = fixture();
  const previous = f.controller.view().materials;
  const resumeDir = join(f.root, "resume");
  const knowledgeDir = join(f.root, "local");
  mkdirSync(knowledgeDir);
  writeFileSync(join(resumeDir, "My Resume.pdf"), readFileSync(join(resumeDir, "Resume.pdf")));
  writeFileSync(join(knowledgeDir, "candidate.md"), "# Fictional profile\nFictional Candidate\n");
  const config = join(f.root, "application-materials.json");
  writeApplicationJson(config, { resumeFile: "../outside.pdf", knowledgeBase: "candidate.md" });
  assert.equal(f.controller.view().materials.ready, false);
  writeApplicationJson(config, { resumeFile: "My Resume.pdf", knowledgeBase: "candidate.md" });
  const materials = f.controller.view().materials;
  assert.equal(materials.resume.name, "My Resume.pdf");
  assert.equal(materials.knowledgeBase.location, "local/candidate.md");
  assert.notEqual(materials.fingerprint, previous.fingerprint);
  await assert.rejects(f.controller.start([f.selection("priority")], "codex", "", previous), /已发生变化/);
  await f.controller.start([f.selection("priority")], "codex", "", materials);
  const w = worker(f);
  const input = w.command("context");
  assert.equal(readFileSync(input.knowledgeBasePath, "utf8"), "# Fictional profile\nFictional Candidate\n");
  const posting = join(input.workDir, "posting.json");
  writeApplicationJson(posting, { jobUrl: input.job.url, sourceUrl: input.job.url, title: input.job.title,
    company: input.job.company, description: "Complete fictional JD", complete: true });
  w.command("posting", posting);
  const draft = join(input.workDir, "resume-draft.json");
  writeFileSync(draft, readFileSync(new URL("../examples/resume-draft.example.json", import.meta.url)));
  const artifact = w.command("render", draft);
  assert.equal(artifact.pageCount, 1);
  assert.equal(readApplicationJson(artifact.qaPath).publicationCount, 0);
  const review = join(input.workDir, "resume-review.json");
  writeApplicationJson(review, { ...fixtureReview(artifact), pagesReviewed: [1, 2] });
  assert.throws(() => w.command("register-resume", review), /逐页视觉复核/);
  writeApplicationJson(review, fixtureReview(artifact));
  assert.equal(w.command("register-resume", review).resumePath, artifact.pdfPath);
});

test("review, file integrity, and the current job are mandatory gates; registration history is idempotent", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex");
  const w = worker(f); const input = w.command("context");
  assert.throws(() => w.submit(), /专属简历/);
  const wrong = join(input.workDir, "wrong-posting.json");
  writeApplicationJson(wrong, { jobUrl: input.job.url, sourceUrl: input.job.url, title: "Other role", company: input.job.company, description: "wrong", complete: true });
  assert.throws(() => w.command("posting", wrong), /授权职位/);
  const artifact = prepareFixtureResume(w.dir, w.env);
  const reviewPath = join(input.workDir, "review-draft.json");
  writeApplicationJson(reviewPath, { ...fixtureReview(artifact), visualChecked: false });
  assert.throws(() => w.command("register-resume", reviewPath), /视觉复核/);
  writeApplicationJson(reviewPath, fixtureReview(artifact));
  w.command("register-resume", reviewPath);
  assert.equal(readApplicationJson(join(input.workDir, "tailoring-history.json")).length, 1);
  writeFileSync(artifact.pdfPath, "%PDF-1.4 changed after registration");
  assert.equal(w.command("context").resumePath, null);
  assert.throws(() => w.submit(), /发生变化/);
});

test("failed resume generation cannot fall back to the base; a repeated section blocks rendering", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex");
  const w = worker(f); const input = w.command("context");
  const posting = join(input.workDir, "posting-draft.json");
  writeApplicationJson(posting, { jobUrl: input.job.url, sourceUrl: input.job.url, title: input.job.title, company: input.job.company,
    description: "Complete fictional JD", complete: true });
  w.command("posting", posting);
  const draft = fictionalResumeDraft(); draft.sections.push(draft.sections[0]);
  const source = join(input.workDir, "bad-draft.json"); writeApplicationJson(source, draft);
  assert.throws(() => w.command("render", source), /unique, nonempty heading/);
  w.command("ready");
  assert.equal(w.command("context").resumePath, null);
  assert.throws(() => w.submit(), /专属简历/);
  w.record({ outcome: "needs_user", reason: "Local fixture has a duplicate resume section" });
  await f.controller.tick(); assert.equal(f.controller.active.status, "paused");
});

test("pause and restart preserve reviewed versions; changed notes or JD invalidate them", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex", "original notes");
  let w = worker(f); const artifact = prepareFixtureResume(w.dir, w.env);
  await f.controller.tick(); await f.controller.pause();
  const recovered = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} });
  f.controller = recovered; await recovered.resume("original notes"); w = worker(f);
  assert.equal(w.command("context").resumePath, artifact.pdfPath);
  const input = w.command("context"); const posting = join(input.workDir, "posting-draft.json");
  const fresh = readApplicationJson(posting); fresh.description += " New fictional responsibility.";
  writeApplicationJson(posting, fresh); w.command("posting", posting);
  assert.equal(w.command("context").resumePath, null);
  assert.throws(() => w.submit(), /专属简历/);
  const next = prepareFixtureResume(w.dir, w.env);
  await recovered.tick(); await recovered.pause(); await recovered.resume("Changed candidate fact"); w = worker(f);
  assert.equal(w.command("context").resumePath, null);
  assert.equal(existsSync(next.pdfPath), true);
  assert.throws(() => w.submit(), /专属简历/);
});

const recover = f => { f.controller = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} }); return f.controller; };

test("page-copy noise is not a job change, a real edit is", () => {
  const job = { title: "Mock Role", company: "Fictional Labs", description: "Build things.\n\nRequires 5+ years of JavaScript." };
  const same = postingContentHash(job);
  assert.equal(postingContentHash({ ...job, sourceUrl: "https://example.invalid/a?refId=1", complete: true }), same);
  assert.equal(postingContentHash({ ...job, description: `  Build   things.\n\n\n Requires 5+ years of  JavaScript.\n… more\n` }), same);
  assert.equal(postingContentHash({ ...job, description: `Build things. Requires 5+ years of JavaScript.\nShow more\n...more` }), same);
  assert.notEqual(postingContentHash({ ...job, description: job.description.replace("5+", "7+") }), same);
  assert.notEqual(postingContentHash({ ...job, description: `${job.description} Relocation required.` }), same);
  assert.notEqual(postingContentHash({ ...job, company: "Other Labs" }), same);
});

test("resuming with the same job description copied again keeps the registered resume", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex");
  let w = worker(f); const artifact = prepareFixtureResume(w.dir, w.env);
  const saved = w.command("context").posting;
  const savedText = readFileSync(saved.path, "utf8"); const first = JSON.parse(savedText);
  await f.controller.tick(); await f.controller.pause();
  await recover(f).resume(); w = worker(f);
  let input = w.command("context");
  assert.equal(input.resumeStatus, "registered");
  assert.equal(input.resumePath, artifact.pdfPath);
  assert.match(input.resumeAdvice, /不要重新 render/);
  // A new copy of the same page: different spacing, a "… more" button and a tracked page URL.
  const again = join(input.workDir, "posting-resumed.json");
  writeApplicationJson(again, { ...first, sourceUrl: `${first.sourceUrl}?position=5&refId=abc`, complete: true,
    description: ` ${first.description.replace(/ /g, "  ").replace(": ", ":\n\n\n ")}\n… more` });
  const reply = w.command("posting", again);
  assert.equal(reply.unchanged, true); assert.equal(reply.status, "filling"); assert.equal(reply.resumeVersion, artifact.version);
  assert.equal(readFileSync(saved.path, "utf8"), savedText);
  input = w.command("context");
  assert.equal(input.resumePath, artifact.pdfPath); assert.equal(input.resumeStatus, "registered");
  assert.equal(readdirSync(join(input.workDir, "resume")).length, 1);
  assert.equal(prepareFixtureReview(w.dir, w.env).status, "awaiting_review");
  // A genuinely different job description still needs a new resume.
  writeApplicationJson(again, { ...first, description: `${first.description} Must relocate to a fictional city.` });
  assert.equal(w.command("posting", again).unchanged, false);
  input = w.command("context");
  assert.equal(input.resumePath, null); assert.equal(input.resumeStatus, "none"); assert.equal(input.draftResume, null);
});

test("a rendered but unregistered draft survives an interruption and is registered without rendering again", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex", "original notes");
  let w = worker(f); const input = w.command("context");
  assert.equal(input.resumeStatus, "none");
  const posting = join(input.workDir, "posting-draft.json");
  writeApplicationJson(posting, { jobUrl: input.job.url, sourceUrl: input.job.url, title: input.job.title, company: input.job.company,
    description: "Complete fictional JD", complete: true });
  w.command("posting", posting);
  const source = join(input.workDir, "resume-draft.json"); writeApplicationJson(source, fictionalResumeDraft(input.job.title));
  const draft = w.command("render", source);
  assert.equal(w.command("context").resumeStatus, "draft");
  await f.controller.tick(); await f.controller.pause();
  await recover(f).resume("original notes"); w = worker(f);
  const resumed = w.command("context");
  assert.equal(resumed.resumeStatus, "draft"); assert.equal(resumed.resumePath, null);
  assert.equal(resumed.draftResume.version, draft.version); assert.equal(resumed.draftResume.pdfPath, draft.pdfPath);
  assert.equal(resumed.draftResume.pageImages.length, 2);
  assert.throws(() => w.submit(), /专属简历/);
  const reply = w.command("posting", posting);
  assert.equal(reply.unchanged, true); assert.equal(reply.status, "checking"); assert.equal(reply.resumeVersion, draft.version);
  const review = join(resumed.workDir, "review-draft.json"); writeApplicationJson(review, fixtureReview(draft));
  assert.equal(w.command("register-resume", review).version, draft.version);
  assert.equal(readdirSync(join(resumed.workDir, "resume")).length, 1);
  assert.equal(w.command("context").resumeStatus, "registered");
  assert.equal(readApplicationJson(join(resumed.workDir, "tailoring-history.json")).length, 1);
});

test("changed notes void a draft and a registered resume instead of reusing them", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority"), f.selection("try")], "codex", "original notes");
  let w = worker(f); const registered = prepareFixtureResume(w.dir, w.env);
  w.record({ outcome: "needs_user", reason: "Local fixture waits for a fictional answer" });
  await f.controller.tick(); assert.equal(f.controller.active.status, "paused");
  await recover(f).resume("Changed candidate fact"); w = worker(f);
  const input = w.command("context");
  assert.equal(input.resumeStatus, "none"); assert.equal(input.resumePath, null); assert.equal(input.draftResume, null);
  assert.equal(existsSync(registered.pdfPath), true);
});

/** An ended queue whose job already has a reviewed resume, like one the user cancelled after tailoring. */
async function endedQueueWithResume(f, notes = "original notes") {
  await f.controller.start([f.selection("priority")], "codex", notes);
  const w = worker(f); const artifact = prepareFixtureResume(w.dir, w.env);
  const posting = readApplicationJson(w.command("context").posting.path);
  await f.controller.pause(true);
  return { artifact, posting, batchId: w.queue.id };
}
/** Starts a new queue for the same job and verifies its description, as the worker's first step. */
async function postingInNewQueue(f, { key = "priority", notes = "original notes", posting }) {
  await f.controller.start([f.selection(key)], "codex", notes);
  const w = worker(f); const input = w.command("context");
  const path = join(input.workDir, "posting-new-queue.json");
  writeApplicationJson(path, { ...posting, jobUrl: input.job.url, title: input.job.title, company: input.job.company, complete: true });
  return { w, input, reply: w.command("posting", path), done: () => f.controller.pause(true) };
}

test("a new queue reuses the reviewed resume of an earlier queue when job, materials, notes and description are unchanged", async () => {
  const f = fixture(); const earlier = await endedQueueWithResume(f);
  // The page is copied again: different spacing, a "… more" button and a tracked URL, but the same job text.
  const posting = { ...earlier.posting, sourceUrl: `${earlier.posting.sourceUrl}?refId=abc`, description: ` ${earlier.posting.description.replace(/ /g, "  ")}\n… more` };
  let { w, input, reply } = await postingInNewQueue(f, { posting });
  assert.notEqual(w.queue.id, earlier.batchId);
  assert.equal(input.resumeStatus, "none"); // Nothing is known until the description is verified.
  assert.equal(reply.reused, true); assert.equal(reply.status, "filling"); assert.equal(reply.reusedFrom.batchId, earlier.batchId);
  assert.equal(reply.reusedFrom.version, earlier.artifact.version); assert.notEqual(reply.resumeVersion, earlier.artifact.version);
  input = w.command("context");
  assert.equal(input.resumeStatus, "registered");
  assert.ok(input.resumePath.startsWith(input.workDir) && input.resumePath !== earlier.artifact.pdfPath);
  assert.deepEqual(readFileSync(input.resumePath), readFileSync(earlier.artifact.pdfPath));
  assert.equal(input.tailoredResume.itemId, input.itemId); assert.equal(input.tailoredResume.reusedFrom.itemId, earlier.artifact.itemId);
  assert.equal(existsSync(earlier.artifact.pdfPath), true);
  const history = readApplicationJson(join(input.workDir, "tailoring-history.json"));
  assert.equal(history.length, 1); assert.equal(history[0].outcome, "resume_reused");
  // Reading the same page again neither copies nor renders another version.
  const again = join(input.workDir, "posting-again.json");
  writeApplicationJson(again, { ...posting, jobUrl: input.job.url, title: input.job.title, company: input.job.company, complete: true });
  const second = w.command("posting", again);
  assert.equal(second.unchanged, true); assert.equal(second.reused, false); assert.equal(second.resumeVersion, reply.resumeVersion);
  assert.equal(readdirSync(join(input.workDir, "resume")).length, 1);
  // The copy passes the same gates as a freshly registered resume, all the way to the final submit authorization.
  assert.equal(w.submit().status, "submitting");
  assert.equal(readApplicationJson(join(f.root, "runs", earlier.batchId, "application-queue.json")).items[0].tailoredResume.version, earlier.artifact.version);
});

test("a changed job, description, notes, materials or earlier file means a fresh resume, never a reuse", async () => {
  const f = fixture(); const earlier = await endedQueueWithResume(f);
  const outcome = async options => { const run = await postingInNewQueue(f, options); const input = run.w.command("context"); await run.done(); return { ...run.reply, input }; };
  const fresh = (result, label) => {
    assert.equal(result.reused, false, label); assert.equal(result.status, "tailoring", label);
    assert.equal(result.input.resumeStatus, "none", label); assert.equal(result.input.resumePath, null, label);
  };
  fresh(await outcome({ posting: { ...earlier.posting, description: `${earlier.posting.description} New fictional responsibility.` } }), "changed description");
  fresh(await outcome({ posting: earlier.posting, notes: "Changed candidate fact" }), "changed notes");
  fresh(await outcome({ posting: earlier.posting, key: "try" }), "different job");
  const knowledge = join(f.root, "knowledge-base.md"); const original = readFileSync(knowledge);
  writeFileSync(knowledge, `${original}\nA new fictional fact.\n`);
  fresh(await outcome({ posting: earlier.posting }), "changed materials");
  writeFileSync(knowledge, original);
  const run = await postingInNewQueue(f, { posting: earlier.posting }); // Everything matches again, so the control reuses.
  assert.equal(run.reply.reused, true);
  const copy = run.w.command("context").resumePath; await run.done();
  // The control's own copy is now a registered version too; with both files damaged nothing is left to reuse.
  writeFileSync(copy, "%PDF-1.4 changed after registration");
  writeFileSync(earlier.artifact.pdfPath, "%PDF-1.4 changed after registration");
  fresh(await outcome({ posting: earlier.posting }), "changed earlier file");
});

test("tampered QA images, source, or frozen facts invalidate registration and submission", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex");
  const w = worker(f); const artifact = prepareFixtureResume(w.dir, w.env);
  const original = readFileSync(artifact.pageImages[0]);
  writeFileSync(artifact.pageImages[0], "altered image");
  assert.throws(() => w.submit(), /发生变化/);
  writeFileSync(artifact.pageImages[0], original);
  writeFileSync(artifact.sourcePath, "{}");
  assert.throws(() => w.submit(), /发生变化/);
  const frozenKb = w.command("context").knowledgeBasePath;
  writeFileSync(frozenKb, "changed snapshot");
  assert.throws(() => w.submit(), /快照发生变化/);
});

test("legacy paused queues cannot resume using the untailored base", async () => {
  const f = fixture(); await f.controller.start([f.selection("priority")], "codex");
  await f.controller.pause();
  const queue = f.controller.active; queue.version = 1; delete queue.frozen; f.controller.save(queue);
  await assert.rejects(f.controller.resume(), /旧队列/);
  assert.equal(f.controller.active.status, "paused");
  await f.controller.pause(true);
});

test("command output is ASCII, so a GBK console cannot turn the question bank quote into garbage", async () => {
  const { spawnSync } = await import("node:child_process");
  const { asciiSafe } = await import("../scripts/applications.mjs");
  const quote = "用户在界面手动添加。";
  const json = asciiSafe(JSON.stringify({ quote, section: "§ 1 — 签证", emoji: "😀" }, null, 2));
  assert.match(json, /^[\x00-\x7f]*$/);
  assert.deepEqual(JSON.parse(json), { quote, section: "§ 1 — 签证", emoji: "😀" });
  // What PowerShell on a Chinese Windows does to UTF-8 output: ASCII is untouched.
  assert.equal(new TextDecoder("gbk").decode(Buffer.from(json, "utf8")), json);
  const run = spawnSync(process.execPath, [resolve("scripts/applications.mjs"), "context", "does-not-exist"], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^[\x00-\x7f]+$/);
  assert.ok(run.stderr.includes(String.fromCharCode(92) + "u6295"), run.stderr);
});
