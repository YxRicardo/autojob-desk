import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { ApplicationController, applicationCandidates, applicationCommand, applicationItemFiles, applicationReviewShot, asciiSafe, readApplicationJson,
  requestSubmit, unescapeText, writeApplicationJson } from "../scripts/applications.mjs";
import { agentArgs, browserArgs } from "../ui/agent.mjs";
import { createApp } from "../ui/server.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { FIXTURE_PNG, fictionalResumeDraft, fixtureReview, fixtureReviewDraft, prepareFixtureResume, prepareFixtureReview,
  seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious jobs and local mock data only; nothing here opens a real posting or starts a real agent.
const root = resolve("runs", `.application-review-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let index = 0;
/** A white 64x64 PNG: what the screenshot tool saves when its current tab is about:blank. */
function blankPng() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(64, 0); header.writeUInt32BE(64, 4); header[8] = 8; header[9] = 2;
  const chunk = (type, body) => { const size = Buffer.alloc(4); size.writeUInt32BE(body.length); return Buffer.concat([size, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]); };
  const rows = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, 255)])));
  return Buffer.concat([FIXTURE_PNG.subarray(0, 8), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
function fixture() {
  const seeded = seedApplicationFixtures(join(root, String(++index)));
  const launches = []; const injected = []; const notes = []; let stops = 0;
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); },
    stop: async () => { stops++; }, inject: (token, text) => injected.push({ token, text }), notify: text => notes.push(text) });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  return { ...seeded, controller, launches, injected, notes, selection, stopCount: () => stops };
}
async function filled(f, keys = ["priority"], options) {
  await f.controller.start(keys.map(f.selection), "codex", "", null, options);
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  prepareFixtureResume(dir, env);
  const draft = overrides => {
    const input = applicationCommand("context", dir, null, env);
    const path = join(input.workDir, `draft-${randomUUID()}.json`);
    writeApplicationJson(path, fixtureReviewDraft(input, overrides)); return path;
  };
  return { queue, dir, item, env, draft, review: overrides => prepareFixtureReview(dir, env, overrides),
    authorize: () => f.controller.authorizeSubmit(queue.id, env.AUTO_JOB_APPLICATION_TOKEN) };
}

test("a review must match the authorized job, its registered resume, required fields and local screenshots", async () => {
  const f = fixture(); const w = await filled(f);
  const input = applicationCommand("context", w.dir, null, w.env);
  const step = fixtureReviewDraft(input).steps[0];
  const cases = [
    [{ employer: "Another Company" }, /雇主和职位/],
    [{ resumeVersion: input.tailoredResume.version + 1 }, /resumeVersion/],
    [{ steps: [{ ...step, fields: [{ question: "Email", type: "email", required: true, value: null, origin: "left_blank" }] }] }, /必填字段不能留空/],
    [{ steps: [{ ...step, fields: [{ question: "Resume", type: "file", required: true, value: "Resume.pdf", origin: "resume_file", evidence: "base" }] }] }, /已登记/],
    [{ steps: [{ ...step, fields: [{ question: "Why us?", type: "textarea", required: true, value: "Because.", origin: "guessed", evidence: "x" }] }] }, /origin/],
    [{ steps: [{ ...step, fields: [{ question: "Why us?", type: "textarea", required: true, value: "Because.", origin: "generated" }] }] }, /evidence/],
    [{ steps: [{ ...step, screenshot: "../application-queue.json" }] }, /当前任务目录/],
    [{ steps: [{ ...step, screenshot: "browser/missing.png" }] }, /截图不存在/],
    [{ steps: [] }, /steps/],
  ];
  for (const [overrides, error] of cases) assert.throws(() => applicationCommand("review", w.dir, w.draft(overrides), w.env), error);
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).items[0].status, "filling");
  // A screenshot of a blank tab is a fresh, valid PNG: only its content shows that it is no screenshot of the form.
  writeFileSync(join(input.workDir, "browser", "blank.png"), blankPng());
  const blank = { ...step, screenshot: "browser/blank.png" };
  assert.throws(() => applicationCommand("review", w.dir, w.draft({ steps: [blank] }), w.env), /空白图.*browser_tabs/);
  const progress = join(input.workDir, "blank-progress.json");
  writeApplicationJson(progress, { step: blank });
  assert.throws(() => applicationCommand("progress", w.dir, progress, w.env), /空白图/);
  const saved = w.review();
  assert.equal(saved.status, "awaiting_review");
  await f.controller.tick();
  assert.equal(f.controller.view().current.items[0].reviewData.steps[0].fields.length, 3);
  assert.match(f.notes.at(-1), /审核/);
});

test("nothing but the user's in-memory approval of the exact review lets the worker submit", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  assert.throws(() => w.authorize(), /批准/);
  // A worker writing "approved" into the queue file does not create an approval.
  const disk = readApplicationJson(join(w.dir, "application-queue.json"));
  disk.items[0].status = "approved"; writeApplicationJson(join(w.dir, "application-queue.json"), disk);
  assert.throws(() => w.authorize(), /批准/);
  assert.equal(f.controller.active.items[0].status, "awaiting_review");
  assert.throws(() => f.controller.approve(w.queue.id, w.item.id, "0".repeat(64)), /审核稿已更新/);
  assert.throws(() => applicationCommand("submitting", w.dir, null, w.env), /界面服务/);
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  assert.equal(f.injected.length, 1);
  assert.equal(f.injected[0].token, w.env.AUTO_JOB_APPLICATION_TOKEN);
  assert.match(f.injected[0].text, /批准提交/);
  // A new review after the approval (the page changed) voids it.
  const second = w.review();
  assert.notEqual(second.reviewSha256, reviewSha256);
  assert.throws(() => w.authorize(), /批准/);
  f.controller.approve(w.queue.id, w.item.id, second.reviewSha256);
  assert.throws(() => f.controller.authorizeSubmit(w.queue.id, "forged-token"), /未获授权/);
  assert.equal(w.authorize().status, "submitting");
  // One approval, one submit.
  assert.throws(() => w.authorize(), /重复提交/);
  const result = join(w.dir, w.item.id, "outcome.json");
  writeApplicationJson(result, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", w.dir, result, w.env);
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "applied");
});

test("the submitted review and its screenshots are saved at the submit click and outlive later screenshots", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  w.authorize();
  const item = f.controller.active.items[0];
  assert.equal(item.submittedReview.reviewSha256, reviewSha256);
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).items[0].submittedReview.sha256, item.submittedReview.sha256);
  // The worker saves a confirmation screenshot under the name the review used.
  const workDir = join(w.dir, w.item.id);
  writeFileSync(join(workDir, "browser", "review-step-1.png"), Buffer.concat([FIXTURE_PNG, Buffer.from("confirmation")]));
  const result = join(workDir, "outcome.json");
  writeApplicationJson(result, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", w.dir, result, w.env);
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "applied");
  const files = applicationItemFiles(f.root, w.queue.id, w.item.id);
  assert.match(files.review.error, /截图已变化/);
  assert.equal(files.submittedReview.value.reviewSha256, reviewSha256);
  assert.equal(files.submittedReview.value.data.steps[0].fields.length, 3);
  const shot = applicationReviewShot(f.root, w.queue.id, w.item.id, 0, { archived: true });
  assert.deepEqual(readFileSync(shot), FIXTURE_PNG);
  assert.throws(() => applicationReviewShot(f.root, w.queue.id, w.item.id, 0), /截图已变化/);
});

test("a restart saves the review of a job submitted before reviews were archived", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  w.authorize();
  const result = join(w.dir, w.item.id, "outcome.json");
  writeApplicationJson(result, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", w.dir, result, w.env);
  await f.controller.tick();
  await f.controller.pause(true);
  const path = join(w.dir, "application-queue.json");
  const disk = readApplicationJson(path);
  delete disk.items[0].submittedReview; writeApplicationJson(path, disk);
  new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} });
  assert.equal(readApplicationJson(path).items[0].submittedReview.reviewSha256, reviewSha256);
  assert.equal(applicationItemFiles(f.root, w.queue.id, w.item.id).submittedReview.value.data.steps.length, 1);
});

test("changed screenshots or resume after review cannot be approved or submitted", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  const input = applicationCommand("context", w.dir, null, w.env);
  writeFileSync(join(input.workDir, "browser", "review-step-1.png"), Buffer.concat([FIXTURE_PNG, Buffer.from("x")]));
  assert.throws(() => f.controller.approve(w.queue.id, w.item.id, reviewSha256), /截图已变化/);
  writeFileSync(join(input.workDir, "browser", "review-step-1.png"), FIXTURE_PNG);
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  writeFileSync(input.tailoredResume.pdfPath, "%PDF-1.4 changed after approval");
  assert.throws(() => w.authorize(), /发生变化/);
});

test("requesting changes returns the job to filling and relays the request only to its worker", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  assert.throws(() => f.controller.revise(w.queue.id, w.item.id, reviewSha256, "  "), /修改的内容/);
  f.controller.revise(w.queue.id, w.item.id, reviewSha256, "Use the short answer for question 2.");
  assert.equal(f.controller.active.items[0].status, "filling");
  assert.match(f.injected.at(-1).text, /short answer for question 2/);
  assert.equal(f.injected.at(-1).token, w.env.AUTO_JOB_APPLICATION_TOKEN);
  assert.throws(() => f.controller.approve(w.queue.id, w.item.id, reviewSha256), /不在等待审核/);
  await f.controller.tick();
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).items[0].status, "filling");
  const again = w.review();
  f.controller.approve(w.queue.id, w.item.id, again.reviewSha256);
  assert.equal(w.authorize().status, "submitting");
});

test("declining closes the worker without submitting and moves on to the next job", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  const { reviewSha256 } = w.review();
  await f.controller.decline(w.queue.id, w.item.id, reviewSha256);
  assert.equal(f.stopCount(), 1);
  assert.equal(f.controller.active.items[0].status, "skipped");
  assert.match(f.controller.active.items[0].reason, /未提交/);
  assert.equal(f.launches.length, 2);
  assert.equal(f.controller.active.items[1].status, "tailoring");
  assert.throws(() => applicationCommand("context", w.dir, null, w.env), /未获授权/);
  // A declined job was never sent, so it can be selected again later.
  await f.controller.pause(true);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, true);
});

test("a command without the worker token says so, instead of claiming the queue is paused", async () => {
  const f = fixture(); const w = await filled(f);
  // A worker that ran the command through node_repl: no token in its environment, queue still running.
  assert.throws(() => applicationCommand("context", w.dir, null, {}), /没有收到本次投递的会话令牌.*并没有暂停/);
  assert.throws(() => applicationCommand("context", w.dir, null, { AUTO_JOB_APPLICATION_TOKEN: "forged-token" }), /未获授权/);
  // The queue's saved state is untouched either way.
  assert.equal(f.controller.active.items[0].status, w.item.status);
  applicationCommand("context", w.dir, null, w.env);
  await f.controller.pause(true);
  assert.throws(() => applicationCommand("context", w.dir, null, {}), /未获授权/);
});

test("pause and restart drop approvals; the job is filled and reviewed again", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  const recovered = new ApplicationController({ root: f.root, launch: async () => {}, stop: async () => {} });
  assert.equal(recovered.active.status, "paused");
  assert.equal(recovered.active.items[0].status, "queued");
  assert.equal(recovered.approvals.size, 0);
  await recovered.resume();
  const item = recovered.active.items[0];
  assert.equal(item.review, null);
  assert.throws(() => recovered.authorizeSubmit(w.queue.id, item.token), /批准/);
  await recovered.pause();
  assert.equal(recovered.active.items[0].status, "queued");
});

test("fill progress survives a pause: the next session refills from it, with new screenshots and a new review", async () => {
  const f = fixture(); const w = await filled(f);
  const input = applicationCommand("context", w.dir, null, w.env);
  assert.equal(input.fillProgress.status, "none");
  const step = fixtureReviewDraft(input).steps[0];
  const write = value => { const path = join(input.workDir, `progress-${randomUUID()}.json`); writeApplicationJson(path, value); return path; };
  const progress = (value, env = w.env) => applicationCommand("progress", w.dir, write(value), env);
  const pending = { question: "When can you start?", type: "text", required: true, value: null, origin: "pending" };
  for (const [value, error] of [
    [{ step: { ...step, fields: [] } }, /fields/],
    [{ step: { ...step, screenshot: "../application-queue.json" } }, /当前任务目录/],
    [{ step: { ...step, fields: [{ ...pending, value: "Soon" }] } }, /待回答/],
    [{ step, currentUrl: "file:///etc/passwd" }, /HTTP/],
    [{ step, siteDraft: "" }, /siteDraft/],
  ]) assert.throws(() => progress(value), error);
  assert.equal(progress({ step: { ...step, fields: [...step.fields, pending] }, currentUrl: `${input.job.url}/apply/2`,
    siteDraft: "The local mock keeps unfinished applications." }).steps, 1);
  // A step with the same title replaces the earlier one; another title is added after it.
  assert.equal(progress({ step: { ...step, fields: step.fields } }).steps, 1);
  assert.equal(progress({ step: { ...step, title: "Local mock questions", url: `${input.job.url}/apply/2` } }).steps, 2);
  const saved = applicationCommand("context", w.dir, null, w.env).fillProgress;
  assert.equal(saved.status, "usable");
  assert.deepEqual(saved.steps.map(row => [row.title, row.earlierSession]), [["Local mock application", false], ["Local mock questions", false]]);
  assert.equal(saved.steps[0].fields.length, 3);
  assert.equal(saved.siteDraft, "The local mock keeps unfinished applications.");
  // pending only exists in progress: a review still needs every required field answered.
  assert.throws(() => applicationCommand("review", w.dir, w.draft({ steps: [{ ...step, fields: [pending] }] }), w.env), /origin/);

  await f.controller.pause();
  await f.controller.resume("Fictional start date: two weeks.");
  const item = f.controller.active.items[0];
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  // New notes need a new resume version, but the saved answers for the same job description still apply.
  const resumed = applicationCommand("context", w.dir, null, env);
  assert.equal(resumed.resumeStatus, "none");
  assert.equal(resumed.fillProgress.status, "usable");
  assert.equal(resumed.fillProgress.notesChanged, true);
  assert.equal(resumed.fillProgress.resumeChanged, true);
  assert.equal(resumed.fillProgress.currentUrl, `${input.job.url}/apply/2`);
  assert.ok(resumed.fillProgress.steps.every(row => row.earlierSession));
  assert.match(resumed.fillProgressAdvice, /Resuming a partly filled application/);
  prepareFixtureResume(w.dir, env);
  const ready = applicationCommand("context", w.dir, null, env);
  assert.equal(ready.resumeStatus, "registered");
  assert.notEqual(ready.tailoredResume.version, input.tailoredResume.version);
  assert.equal(ready.fillProgress.status, "usable");
  // The earlier session's screenshot shows a browser that is gone.
  const fresh = fixtureReviewDraft(ready);
  const shot = join(input.workDir, "browser", "review-step-1.png");
  const old = new Date(Date.now() - 3600_000); utimesSync(shot, old, old);
  const draft = join(input.workDir, "stale-review.json");
  writeApplicationJson(draft, fresh);
  assert.throws(() => applicationCommand("review", w.dir, draft, env), /旧截图/);
  // Saving the refilled steps with the new resume clears both flags for them.
  writeFileSync(shot, FIXTURE_PNG);
  assert.equal(progress({ step: fresh.steps[0] }, env).steps, 2);
  assert.equal(progress({ step: { ...fresh.steps[0], title: "Local mock questions" } }, env).steps, 2);
  const refilled = applicationCommand("context", w.dir, null, env).fillProgress;
  assert.equal(refilled.resumeChanged, false);
  assert.ok(refilled.steps.every(row => !row.earlierSession));
  assert.equal(applicationCommand("review", w.dir, draft, env).status, "awaiting_review");
});

test("fill progress no longer applies once the job description changes", async () => {
  const f = fixture(); const w = await filled(f);
  const input = applicationCommand("context", w.dir, null, w.env);
  const path = join(input.workDir, "progress-step.json");
  writeApplicationJson(path, { step: fixtureReviewDraft(input).steps[0] });
  applicationCommand("progress", w.dir, path, w.env);
  const posting = join(input.workDir, "posting-changed.json");
  writeApplicationJson(posting, { jobUrl: input.job.url, sourceUrl: input.job.url, title: input.job.title, company: input.job.company,
    description: "A different local fictional JD: the employer rewrote the role.", complete: true });
  assert.equal(applicationCommand("posting", w.dir, posting, w.env).unchanged, false);
  const after = applicationCommand("context", w.dir, null, w.env);
  assert.equal(after.resumeStatus, "none");
  assert.equal(after.fillProgress.status, "stale");
  // Saving progress needs a registered resume again; then the old steps are dropped.
  assert.throws(() => applicationCommand("progress", w.dir, path, w.env), /专属简历|已登记/);
  // A resume tailored for the new description; the steps saved for the old one are dropped on the next save.
  const source = join(input.workDir, "resume-changed.json");
  writeApplicationJson(source, fictionalResumeDraft(input.job.title));
  const review = join(input.workDir, "resume-changed-review.json");
  writeApplicationJson(review, fixtureReview(applicationCommand("render", w.dir, source, w.env)));
  applicationCommand("register-resume", w.dir, review, w.env);
  const fresh = applicationCommand("context", w.dir, null, w.env);
  assert.equal(fresh.resumeStatus, "registered");
  assert.equal(fresh.fillProgress.status, "stale");
  writeApplicationJson(path, { step: fixtureReviewDraft(fresh).steps[0] });
  assert.deepEqual(applicationCommand("progress", w.dir, path, w.env), { saved: true, steps: 1, discardedEarlier: true });
  assert.equal(applicationCommand("context", w.dir, null, w.env).fillProgress.status, "usable");
});

test("escapes the agent leaves in progress and review become characters again, however many backslashes deep", async () => {
  const quote = "当前是否有有效的美国工作授权：yes";
  // asciiSafe output read back as text holds one literal backslash per escape; copying it through a script adds more.
  const once = asciiSafe(quote);
  const twice = once.replaceAll("\\", "\\\\");
  assert.equal(unescapeText(once), quote);
  assert.equal(unescapeText(twice), quote);
  assert.equal(unescapeText(asciiSafe("😀")), "😀");
  // Only a backslash, a lowercase u and four hex digits is an escape: Windows paths stay as they are.
  assert.equal(unescapeText("D:\\runs\\uploads\\Users\\Resume.pdf"), "D:\\runs\\uploads\\Users\\Resume.pdf");
  assert.equal(unescapeText(null), null);

  const f = fixture(); const w = await filled(f);
  const input = applicationCommand("context", w.dir, null, w.env);
  const step = fixtureReviewDraft(input).steps[0];
  const field = { question: asciiSafe("是否有美国工作授权？"), type: "select", required: true, value: "Yes", origin: "question_bank",
    evidence: `question_bank current_work_authorization source quote: ${twice}` };
  const expected = { question: "是否有美国工作授权？", evidence: `question_bank current_work_authorization source quote: ${quote}` };
  const path = join(input.workDir, "progress-escaped.json");
  writeApplicationJson(path, { step: { ...step, title: asciiSafe("申请表"), fields: [...step.fields, field] }, siteDraft: once });
  applicationCommand("progress", w.dir, path, w.env);
  const progressPath = join(input.workDir, "fill-progress.json");
  const saved = readApplicationJson(progressPath);
  assert.equal(saved.steps[0].title, "申请表");
  assert.equal(saved.siteDraft, quote);
  assert.deepEqual((({ question, evidence }) => ({ question, evidence }))(saved.steps[0].fields.at(-1)), expected);

  // Progress saved before this unescaping still reaches the next session as characters.
  saved.steps[0].title = asciiSafe("申请表"); saved.steps[0].fields.at(-1).evidence = field.evidence;
  writeApplicationJson(progressPath, saved);
  const handed = applicationCommand("context", w.dir, null, w.env).fillProgress.steps[0];
  assert.equal(handed.title, "申请表");
  assert.equal(handed.fields.at(-1).evidence, expected.evidence);

  assert.equal(w.review({ steps: [{ ...step, title: twice, fields: [...step.fields, field] }], warnings: [once] }).status, "awaiting_review");
  const review = readApplicationJson(readApplicationJson(join(w.dir, "application-queue.json")).items[0].review.path);
  assert.equal(review.steps[0].title, quote);
  assert.deepEqual(review.warnings, [quote]);
  assert.deepEqual((({ question, evidence }) => ({ question, evidence }))(review.steps[0].fields.at(-1)), expected);
});

test("a fully automatic queue submits without approval, but only after a saved review", async () => {
  const f = fixture();
  await assert.rejects(f.controller.start([f.selection("priority")], "codex", "", null, { autoSubmit: "yes" }), /投递方式/);
  const w = await filled(f, ["priority", "try"], { autoSubmit: true });
  assert.equal(f.controller.view().current.autoSubmit, true);
  assert.match(f.launches[0][1], /FULLY AUTOMATIC/);
  assert.throws(() => w.authorize(), /先运行 review/);
  const saved = w.review();
  assert.equal(saved.autoSubmit, true);
  assert.match(saved.next, /no user review/);
  await f.controller.tick();
  assert.equal(f.notes.length, 0);
  assert.throws(() => f.controller.approve(w.queue.id, w.item.id, saved.reviewSha256), /完全自动投递/);
  assert.equal(f.injected.length, 0);
  assert.equal(w.authorize().status, "submitting");
  assert.throws(() => w.authorize(), /重复提交/);
  // Pausing and continuing an automatic queue needs the user's confirmation again.
  await f.controller.pause();
  assert.equal(f.controller.active.items[0].status, "uncertain");
  await assert.rejects(f.controller.resume(), /再次确认/);
  await f.controller.resume(undefined, { autoSubmitConfirmed: true });
  assert.equal(f.controller.active.status, "running");
});

test("a review queue never submits on its own, and the default is review", async () => {
  const f = fixture(); const w = await filled(f);
  assert.equal(f.controller.view().current.autoSubmit, false);
  assert.match(f.launches[0][1], /STOP before the final submit/);
  const saved = w.review();
  assert.equal(saved.autoSubmit, false);
  // Flipping the flag in the queue file does not change the running queue.
  const disk = readApplicationJson(join(w.dir, "application-queue.json"));
  disk.autoSubmit = true; writeApplicationJson(join(w.dir, "application-queue.json"), disk);
  assert.throws(() => w.authorize(), /批准/);
});

test("the agent browser is blocked from the UI origin", () => {
  const args = browserArgs(resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  const blocked = args[args.indexOf("--blocked-origins") + 1].split(";");
  assert.deepEqual(blocked, ["http://127.0.0.1:4321", "http://localhost:4321", "http://[::1]:4321"]);
  const codex = agentArgs("codex", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 }).join(" ");
  assert.match(codex, /--blocked-origins/);
  assert.match(codex, /127\.0\.0\.1:4321/);
  assert.doesNotMatch(codex, /application-preview-browser/);
});

test("the agent browser is Google Chrome with its own profile", () => {
  const args = browserArgs(resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  assert.equal(args[args.indexOf("--browser") + 1], "chrome");
  assert.equal(args[args.indexOf("--user-data-dir") + 1], resolve(".", ".browser-profile-chrome"));
});

test("the agent browser always asks sites for English", () => {
  const args = browserArgs(resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  const config = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
  assert.equal(config.browser.contextOptions.locale, "en-US");
  assert.deepEqual(config.browser.launchOptions.args, ["--lang=en-US"]);
  // Claude reads the browser command from its MCP config file; Codex gets it as -c arguments.
  const claude = agentArgs("claude", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  const mcp = JSON.parse(readFileSync(claude[claude.indexOf("--mcp-config") + 1], "utf8"));
  assert.match(mcp.mcpServers.playwright.args.join(" "), /--config .*playwright-browser\.json/);
  const codex = agentArgs("codex", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 }).join(" ");
  assert.match(codex, /'--config','[^']*playwright-browser\.json'/);
});

test("Codex commands get this worker's token back explicitly; nothing else is unfiltered", () => {
  const token = randomUUID();
  const args = agentArgs("codex", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321, applicationToken: token });
  assert.ok(args.includes(`shell_environment_policy.set.AUTO_JOB_APPLICATION_TOKEN='${token}'`));
  assert.doesNotMatch(args.join(" "), /ignore_default_excludes|inherit=all/);
  assert.doesNotMatch(agentArgs("codex", resolve("."), { outputDir: join(root, "browser") }).join(" "), /AUTO_JOB_APPLICATION_TOKEN/);
  assert.doesNotMatch(agentArgs("codex", resolve("."), { browser: false }).join(" "), /AUTO_JOB_APPLICATION_TOKEN/);
  assert.throws(() => agentArgs("codex", resolve("."), { applicationToken: "x' ; evil='" }), /授权/);
});

test("Codex keeps workspace-write sandboxing and approvals for browser sessions", () => {
  const worker = agentArgs("codex", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321, applicationToken: randomUUID() });
  const search = agentArgs("codex", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  for (const args of [worker, search]) {
    assert.deepEqual(args.slice(-4), ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"]);
    assert.doesNotMatch(args.join(" "), /dangerously-bypass|--approve-for-me/);
  }
  const screening = agentArgs("codex", resolve("."), { browser: false });
  assert.equal(screening[0], "--no-alt-screen");
  assert.equal(screening.at(-1), "--approve-for-me");
  assert.doesNotMatch(screening.join(" "), /playwright|dangerously/);
});

test("sessions get only the Playwright browser, never the user's own Chrome through Codex plugins or Claude in Chrome", () => {
  const home = join(root, "codex-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.toml"), [
    "[mcp_servers.node_repl]", "command = 'node_repl.exe'", "[mcp_servers.node_repl.env]", "A = '1'",
    "[mcp_servers.\"other-server\"]", "command = 'x'", "[mcp_servers.playwright]", "command = 'y'",
    "[mcp_servers.\"bad name\"]", "command = 'z'", "[plugins.\"chrome@openai-bundled\"]", "enabled = true",
  ].join("\n"), "utf8");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    for (const options of [{ outputDir: join(root, "browser"), uiPort: 4321 }, { applicationToken: randomUUID() }, { browser: false }]) {
      const args = agentArgs("codex", resolve("."), options);
      for (const feature of ["plugins", "apps", "browser_use", "computer_use"]) assert.ok(args.includes(`features.${feature}=false`), feature);
      assert.equal(args.filter(arg => arg === "mcp_servers.node_repl.enabled=false").length, 1);
      assert.ok(args.includes("mcp_servers.other-server.enabled=false"));
      assert.doesNotMatch(args.join(" "), /mcp_servers\.playwright\.enabled|bad name/);
    }
    // A server Codex has no command for stops it from starting, so nothing is switched off without a config.
    process.env.CODEX_HOME = join(root, "no-codex-home");
    assert.doesNotMatch(agentArgs("codex", resolve("."), { browser: false }).join(" "), /mcp_servers\./);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
  assert.ok(agentArgs("claude", resolve("."), { uiPort: 4321 }).includes("--no-chrome"));
  assert.ok(agentArgs("claude", resolve("."), { browser: false }).includes("--no-chrome"));
});

test("HTTP: review decisions need the page origin; the submit check needs the worker token and the approval", async () => {
  const f = fixture(); const launches = [];
  const app = createApp({ root: f.root, port: 4217, applicationLaunch: async (...args) => launches.push(args) });
  if (!app.server.listening) await once(app.server, "listening");
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    const start = { selections: [f.selection("priority")], agent: "codex", materials: applicationMaterials(f.root) };
    assert.equal((await post("/api/applications/start", { ...start, mode: "preview" })).status, 400);
    assert.equal((await post("/api/applications/preview", start)).status, 404);
    // Full automation needs the page's confirmation as well as the switch.
    const autoRejected = await post("/api/applications/start", { ...start, autoSubmit: true });
    assert.equal(autoRejected.status, 400);
    assert.match((await autoRejected.json()).error, /确认/);
    assert.equal((await post("/api/applications/start", { ...start, autoSubmit: "true", autoSubmitConfirmed: true })).status, 400);
    assert.equal(launches.length, 0);
    assert.equal((await post("/api/applications/start", start)).status, 200);
    const queue = app.applications.active; const item = queue.items[0];
    const dir = join(f.root, "runs", queue.id);
    const env = { AUTO_JOB_APPLICATION_TOKEN: item.token, AUTO_JOB_UI_PORT: String(app.server.address().port) };
    prepareFixtureResume(dir, env);
    const { reviewSha256 } = prepareFixtureReview(dir, env);
    await app.applications.tick();
    const shot = await fetch(`${base}/api/applications/${queue.id}/${item.id}/review-shot/0`);
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get("content-type"), "image/png");
    assert.equal((await fetch(`${base}/api/applications/${queue.id}/${item.id}/review-shot/1`)).status, 404);
    assert.equal((await fetch(`${base}/api/applications/${queue.id}/${item.id}/review-shot/..%2F..%2Finput.json`)).status, 404);
    await assert.rejects(requestSubmit(dir, env), /批准/);
    const decision = { decision: "approve", batchId: queue.id, itemId: item.id, reviewSha256 };
    // The approve endpoint is for the page only: no origin, or another site, is refused.
    assert.equal((await post("/api/applications/review", decision, {})).status, 403);
    assert.equal((await post("/api/applications/review", decision, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/internal/applications/submitting", { batchId: queue.id, token: item.token }, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/applications/review", decision)).status, 200);
    await assert.rejects(requestSubmit(dir, { ...env, AUTO_JOB_APPLICATION_TOKEN: "forged" }), /未获授权/);
    await assert.rejects(requestSubmit(dir, { AUTO_JOB_APPLICATION_TOKEN: item.token }), /界面服务地址/);
    assert.equal((await requestSubmit(dir, env)).status, "submitting");
    await assert.rejects(requestSubmit(dir, env), /重复提交/);
    assert.equal(readApplicationJson(join(dir, "application-queue.json")).items[0].status, "submitting");
  } finally { await app.close(); }
});

test("setting a job aside lets the queue go on; resuming it refills the form from the saved progress and asks for a new review", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  const first = applicationCommand("context", w.dir, null, w.env);
  const progressPath = join(first.workDir, "progress-step.json");
  writeApplicationJson(progressPath, { step: fixtureReviewDraft(first).steps[0], currentUrl: `${first.job.url}/apply/2` });
  applicationCommand("progress", w.dir, progressPath, w.env);
  const { reviewSha256 } = w.review();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  // An approved job is about to be submitted: it can no longer be set aside, only an unanswered review can.
  await assert.rejects(f.controller.defer(w.queue.id, w.item.id), /只有停在/);
  assert.equal(f.stopCount(), 0);
  // A new review (the page changed) voids that approval and the job waits for the user again.
  const again = w.review();
  assert.equal(f.launches.length, 1);

  await f.controller.defer(w.queue.id, w.item.id);
  assert.equal(f.stopCount(), 1);
  // The other job starts at once; the set-aside one goes behind it and keeps everything it saved.
  assert.equal(f.launches.length, 2);
  const queue = f.controller.active;
  assert.deepEqual(queue.items.map(row => [row.key, row.status]), [["try", "tailoring"], ["priority", "deferred"]]);
  const aside = queue.items[1];
  assert.equal(aside.token, null);
  assert.equal(aside.review, null);
  assert.match(aside.reason, /稍后处理/);
  assert.equal(readApplicationJson(join(w.dir, aside.id, "fill-progress.json")).steps.length, 1);
  // The closed session's commands and approval are gone with it.
  assert.throws(() => applicationCommand("context", w.dir, null, w.env), /未获授权/);
  assert.throws(() => f.controller.approve(w.queue.id, aside.id, again.reviewSha256), /不是当前投递任务/);
  // A job set aside still belongs to its queue: it is not selectable again and its search cannot be deleted.
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, false);
  assert.equal(f.controller.usesRun(f.runId), true);

  // The second job ends; only the set-aside one is left, so the queue stops for the user instead of reopening it.
  const second = queue.items[0];
  const outcome = join(w.dir, second.id, "outcome.json");
  writeApplicationJson(outcome, { outcome: "skipped", reason: "Fictional second job skipped in a test." });
  applicationCommand("record", w.dir, outcome, { AUTO_JOB_APPLICATION_TOKEN: second.token });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "paused");
  assert.equal(f.controller.active.currentId, null);
  assert.equal(f.launches.length, 2);
  assert.match(f.notes.at(-1), /稍后处理/);
  assert.equal(f.controller.active.items[1].status, "deferred");
  assert.equal(f.controller.view().current.items[1].status, "deferred");

  // Even after a restart the job waits in the paused queue until the user resumes.
  const resumed = [];
  const recovered = new ApplicationController({ root: f.root, launch: async (...args) => { resumed.push(args); }, stop: async () => {} });
  assert.equal(recovered.active.status, "paused");
  assert.equal(recovered.active.items[1].status, "deferred");
  await recovered.resume();
  assert.equal(resumed.length, 1);
  const item = recovered.active.items.find(row => row.key === "priority");
  assert.equal(item.status, "tailoring");
  assert.equal(item.attempts, 2);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  const context = applicationCommand("context", w.dir, null, env);
  // The registered resume is reused and the saved steps are offered for a refill from an earlier session.
  assert.equal(context.resumeStatus, "registered");
  assert.equal(context.fillProgress.status, "usable");
  assert.equal(context.fillProgress.currentUrl, `${first.job.url}/apply/2`);
  assert.ok(context.fillProgress.steps.every(row => row.earlierSession));
  assert.equal(item.review, null);
  // The worker finds the registered resume still valid and goes on to fill. The earlier approval does not carry over:
  // the refilled form is reviewed and approved again.
  assert.equal(applicationCommand("ready", w.dir, null, env).status, "filling");
  const refilled = prepareFixtureReview(w.dir, env);
  assert.equal(refilled.status, "awaiting_review");
  assert.throws(() => recovered.authorizeSubmit(w.queue.id, item.token), /批准/);
  recovered.approve(w.queue.id, item.id, refilled.reviewSha256);
  assert.equal(recovered.authorizeSubmit(w.queue.id, item.token).status, "submitting");
});

test("only a job that is waiting for the user can be set aside, and ending the queue cancels it", async () => {
  const f = fixture(); const w = await filled(f, ["priority"]);
  // Still filling: the worker is busy, not waiting for anyone.
  await assert.rejects(f.controller.defer(w.queue.id, w.item.id), /只有停在/);
  await assert.rejects(f.controller.defer(w.queue.id, randomUUID()), /不是当前投递任务/);
  await assert.rejects(f.controller.defer("not-the-queue", w.item.id), /不是当前投递任务/);
  assert.equal(f.stopCount(), 0);
  assert.equal(f.controller.active.items[0].status, "filling");
  // Stuck on a login: it can be set aside, and the question the worker was waiting on stays in the reason.
  applicationCommand("waiting", w.dir, "Please sign in to the mock site.", w.env);
  await f.controller.defer(w.queue.id, w.item.id);
  assert.equal(f.stopCount(), 1);
  assert.equal(f.controller.active.items[0].status, "deferred");
  assert.match(f.controller.active.items[0].reason, /Please sign in to the mock site/);
  // Nothing else was queued, so the queue stops at once; ending it cancels the set-aside job like any queued one.
  assert.equal(f.controller.active.status, "paused");
  assert.equal(f.launches.length, 1);
  await f.controller.pause(true);
  assert.equal(f.controller.active.status, "cancelled");
  assert.equal(f.controller.active.items[0].status, "cancelled");
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, true);
});

test("a fully automatic queue never waits for a review, so only a login or missing fact can be set aside", async () => {
  const f = fixture(); const w = await filled(f, ["priority"], { autoSubmit: true });
  w.review();
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "awaiting_review");
  await assert.rejects(f.controller.defer(w.queue.id, w.item.id), /只有停在/);
  applicationCommand("waiting", w.dir, "A CAPTCHA needs the user.", w.env);
  await f.controller.defer(w.queue.id, w.item.id);
  assert.equal(f.controller.active.items[0].status, "deferred");
});

test("HTTP: setting a job aside is a page action", async () => {
  const f = fixture(); const launches = [];
  const app = createApp({ root: f.root, port: 4218, applicationLaunch: async (...args) => launches.push(args) });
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
    prepareFixtureReview(dir, env);
    await app.applications.tick();
    const body = { batchId: queue.id, itemId: item.id };
    assert.equal((await post("/api/applications/defer", body, {})).status, 403);
    assert.equal((await post("/api/applications/defer", body, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/applications/defer", { ...body, itemId: "other" })).status, 409);
    const done = await post("/api/applications/defer", body);
    assert.equal(done.status, 200);
    assert.deepEqual((await done.json()).queue.items.map(row => row.status), ["tailoring", "deferred"]);
    assert.equal(launches.length, 2);
    // The closed worker can no longer ask the UI to allow a submit.
    await assert.rejects(requestSubmit(dir, env), /未获授权/);
  } finally { await app.close(); }
});

test("skipping the job being worked on closes its worker, submits nothing and moves on to the next job", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  await assert.rejects(f.controller.skip("not-the-queue", w.item.id), /已不在进行中/);
  await assert.rejects(f.controller.skip(w.queue.id, randomUUID()), /找不到/);
  assert.equal(f.stopCount(), 0);
  await f.controller.skip(w.queue.id, w.item.id);
  assert.equal(f.stopCount(), 1);
  const [first, second] = f.controller.active.items;
  assert.equal(first.status, "skipped");
  assert.equal(first.skippedByUser, true);
  assert.equal(first.token, null);
  assert.match(first.reason, /手动跳过.*没有提交/);
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).items[0].status, "skipped");
  assert.equal(second.status, "tailoring");
  assert.equal(f.launches.length, 2);
  // The closed worker can no longer run commands, and a result it still writes is not the queue's.
  assert.throws(() => applicationCommand("context", w.dir, null, w.env), /未获授权/);
  const late = join(w.dir, w.item.id, "late.json");
  writeApplicationJson(late, { outcome: "applied", reason: "Too late", evidence: { url: "http://127.0.0.1/mock/done", text: "Submitted (mock)" } });
  assert.throws(() => applicationCommand("record", w.dir, late, w.env), /未获授权/);
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "skipped");
  // Skipping is not permanent: a job skipped by hand can be selected again in a later queue.
  await f.controller.pause(true);
  assert.equal(applicationCandidates(f.root).find(row => row.key === "priority").selectable, true);
});

test("a job the user already approved can still be skipped before its final click, and the approval dies with it", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  const { reviewSha256 } = w.review();
  await f.controller.tick();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  assert.equal(f.controller.active.items[0].status, "approved");
  await f.controller.skip(w.queue.id, w.item.id);
  assert.equal(f.controller.active.items[0].status, "skipped");
  assert.equal(f.controller.active.items[1].status, "tailoring");
  assert.throws(() => w.authorize(), /未获授权/);
  await assert.rejects(f.controller.skip(w.queue.id, w.item.id), /处理完/);
  // The review the user saw stays readable under the skipped job.
  assert.equal(applicationItemFiles(f.root, w.queue.id, w.item.id).review.value.sha256, reviewSha256);
});

test("a job that has started submitting, or has just recorded its result, cannot be skipped", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  const { reviewSha256 } = w.review();
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  assert.equal(w.authorize().status, "submitting");
  await assert.rejects(f.controller.skip(w.queue.id, w.item.id), /已经开始提交/);
  assert.equal(f.stopCount(), 0);
  assert.equal(f.controller.active.items[0].status, "submitting");
  assert.equal(f.launches.length, 1);

  const g = fixture(); const v = await filled(g, ["priority", "try"]);
  const outcome = join(v.dir, v.item.id, "outcome.json");
  writeApplicationJson(outcome, { outcome: "failed", reason: "Fictional failure recorded in a test." });
  applicationCommand("record", v.dir, outcome, v.env);
  // The result is on disk but not yet applied: skipping now would discard it.
  await assert.rejects(g.controller.skip(v.queue.id, v.item.id), /刚刚已经记录/);
  assert.equal(g.stopCount(), 0);
  await g.controller.tick();
  assert.equal(g.controller.active.items[0].status, "failed");
  await assert.rejects(g.controller.skip(v.queue.id, v.item.id), /处理完/);
});

test("jobs that are waiting in the queue can be skipped without touching the running worker", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  const queued = f.controller.active.items[1];
  assert.equal(queued.status, "queued");
  await f.controller.skip(w.queue.id, queued.id);
  assert.equal(f.stopCount(), 0);
  assert.equal(f.launches.length, 1);
  assert.equal(queued.status, "skipped");
  assert.match(queued.reason, /不会再处理/);
  assert.equal(f.controller.active.items[0].status, "tailoring");
  assert.equal(f.controller.active.status, "running");
  // When the running job ends nothing is left to open, so the queue completes.
  const outcome = join(w.dir, w.item.id, "outcome.json");
  writeApplicationJson(outcome, { outcome: "skipped", reason: "Fictional posting closed, in a test." });
  applicationCommand("record", w.dir, outcome, w.env);
  await f.controller.tick();
  assert.equal(f.controller.active.status, "complete");
  assert.equal(f.launches.length, 1);
});

test("a job set aside, or one that stopped for information, can be skipped so a resume does not reopen it", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  applicationCommand("waiting", w.dir, "Please sign in to the mock site.", w.env);
  await f.controller.defer(w.queue.id, w.item.id);
  const [running, aside] = f.controller.active.items;
  assert.equal(aside.status, "deferred");
  await f.controller.skip(w.queue.id, aside.id);
  assert.equal(aside.status, "skipped");
  assert.equal(f.stopCount(), 1);
  // The other job needs the user: the queue pauses, and the job stays where it is until the user decides.
  const outcome = join(w.dir, running.id, "outcome.json");
  writeApplicationJson(outcome, { outcome: "needs_user", reason: "Fictional missing fact, in a test." });
  applicationCommand("record", w.dir, outcome, { AUTO_JOB_APPLICATION_TOKEN: running.token });
  await f.controller.tick();
  assert.equal(f.controller.active.status, "paused");
  assert.equal(running.status, "needs_user");
  await f.controller.skip(w.queue.id, running.id);
  assert.equal(running.status, "skipped");
  // Nothing is left for a resume to pick up, so the paused queue is finished.
  assert.equal(f.controller.active.status, "complete");
  assert.match(f.notes.at(-1), /处理完成/);
  assert.equal(f.launches.length, 2);
  await assert.rejects(f.controller.skip(w.queue.id, running.id), /已不在进行中/);
});

test("skipping in a paused queue leaves the other waiting jobs for the resume", async () => {
  const f = fixture(); const w = await filled(f, ["priority", "try"]);
  await f.controller.pause();
  assert.deepEqual(f.controller.active.items.map(row => row.status), ["queued", "queued"]);
  await f.controller.skip(w.queue.id, w.item.id);
  assert.equal(f.controller.active.status, "paused");
  assert.deepEqual(f.controller.active.items.map(row => row.status), ["skipped", "queued"]);
  // The skip survives a restart, and the resume opens only the job that is left.
  const resumed = [];
  const recovered = new ApplicationController({ root: f.root, launch: async (...args) => { resumed.push(args); }, stop: async () => {} });
  assert.equal(recovered.active.items[0].status, "skipped");
  await recovered.resume();
  assert.equal(resumed.length, 1);
  assert.deepEqual(recovered.active.items.map(row => row.status), ["skipped", "tailoring"]);
});

test("HTTP: skipping a job is a page action", async () => {
  const f = fixture(); const launches = [];
  const app = createApp({ root: f.root, port: 4219, applicationLaunch: async (...args) => launches.push(args) });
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
    assert.equal((await post("/api/applications/skip", body, {})).status, 403);
    assert.equal((await post("/api/applications/skip", body, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/applications/skip", { ...body, itemId: "other" })).status, 409);
    const done = await post("/api/applications/skip", body);
    assert.equal(done.status, 200);
    assert.deepEqual((await done.json()).queue.items.map(row => row.status), ["skipped", "tailoring"]);
    assert.equal(launches.length, 2);
    // The closed worker can no longer ask the UI to allow a submit.
    await assert.rejects(requestSubmit(dir, env), /未获授权/);
    // A job that is already skipped is refused, not skipped twice.
    assert.equal((await post("/api/applications/skip", body)).status, 409);
  } finally { await app.close(); }
});
