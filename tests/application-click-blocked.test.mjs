import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ApplicationController, applicationCandidates, applicationCommand, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { FIXTURE_PNG, fixtureReviewDraft, prepareFixtureResume, seedApplicationFixtures } from "./application-fixtures.mjs";

// An approved click that does nothing (a disabled Submit button) must not end the session. Fictitious jobs and local mock data only.
const root = resolve("runs", `.application-click-blocked-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let index = 0;
function fixture() {
  const seeded = seedApplicationFixtures(join(root, String(++index)));
  const launches = []; const injected = []; const notes = [];
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); },
    stop: async () => {}, inject: (token, text) => injected.push({ token, text }), notify: text => notes.push(text) });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  return { ...seeded, controller, launches, injected, notes, selection };
}
async function filled(f, options) {
  await f.controller.start(["priority"].map(f.selection), "codex", "", null, options);
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  prepareFixtureResume(dir, env);
  const input = applicationCommand("context", dir, null, env);
  const workDir = input.workDir;
  mkdirSync(join(workDir, "browser"), { recursive: true });
  /** The screenshot of the page the site showed after the click, taken now. */
  const shoot = name => { writeFileSync(join(workDir, "browser", name), FIXTURE_PNG); return `browser/${name}`; };
  const page = (title, overrides = {}) => {
    const path = join(workDir, `next-${randomUUID()}.json`);
    writeApplicationJson(path, { title, url: `${input.job.url}/apply/${title.length}`, screenshot: shoot(`after-${randomUUID()}.png`),
      text: `${title}. Are you currently legally eligible to work in the United States? Required.`, ...overrides });
    return path;
  };
  /** A review of the first page plus one step per title; the earlier pages stay in it. */
  const review = (...titles) => {
    const draft = fixtureReviewDraft(input);
    for (const title of titles) {
      draft.steps.push({ title, url: `${input.job.url}/apply/${title.length}`, screenshot: shoot(`review-${randomUUID()}.png`), fields: [
        { question: `Question on ${title}`, type: "text", required: true, value: "Yes", origin: "question_bank", evidence: "Fixture quote" }] });
    }
    const path = join(workDir, `draft-${randomUUID()}.json`);
    writeApplicationJson(path, draft);
    return applicationCommand("review", dir, path, env);
  };
  return { queue, dir, item, env, input, workDir, page, review, shoot,
    authorize: () => f.controller.authorizeSubmit(queue.id, env.AUTO_JOB_APPLICATION_TOKEN),
    disk: () => readApplicationJson(join(dir, "application-queue.json")).items.find(row => row.id === item.id) };
}
const approveAndSubmit = (f, w, reviewSha256) => { f.controller.approve(w.queue.id, w.item.id, reviewSha256); return w.authorize(); };


const blocked = (w, overrides = {}) => {
  const path = join(w.workDir, `blocked-${randomUUID()}.json`);
  writeApplicationJson(path, { screenshot: w.shoot(`blocked-${randomUUID()}.png`),
    text: 'Apply button is disabled (aria-disabled="true"). Unanswered: Check Yes or No to receive text message updates.', ...overrides });
  return path;
};

test("a disabled Submit button returns the job to filling and needs a new approval", async () => {
  const f = fixture(); const w = await filled(f);
  assert.match(f.launches[0][1], /click-blocked/);
  assert.throws(() => applicationCommand("click-blocked", w.dir, blocked(w), w.env), /只用于/);
  const first = w.review();
  approveAndSubmit(f, w, first.reviewSha256);

  assert.throws(() => applicationCommand("click-blocked", w.dir, blocked(w, { text: "" }), w.env), /需要 text/);
  assert.throws(() => applicationCommand("click-blocked", w.dir,
    blocked(w, { text: "Thank you for applying. Your application has been submitted." }), w.env), /确认页/);
  assert.equal(w.disk().status, "submitting");

  const moved = applicationCommand("click-blocked", w.dir, blocked(w), w.env);
  assert.equal(moved.status, "filling");
  assert.match(moved.next, /Nothing was sent/);
  await f.controller.tick();
  const item = f.controller.active.items[0];
  assert.equal(f.controller.active.status, "running", "the queue goes on");
  assert.equal(item.status, "filling");
  assert.equal(item.review, null);
  assert.equal(item.blockedClicks.length, 1);
  assert.equal(item.submittedReview.reviewSha256, first.reviewSha256);
  assert.throws(() => w.authorize(), /批准/, "the old approval allows nothing now");

  const second = w.review();
  assert.equal(second.status, "awaiting_review");
  approveAndSubmit(f, w, second.reviewSha256);
  const result = join(w.workDir, "outcome.json");
  writeApplicationJson(result, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", w.dir, result, w.env);
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "applied");
});

test("a job whose click keeps failing stops retrying and tells the worker to ask the user", async () => {
  const f = fixture(); const w = await filled(f, { autoSubmit: true });
  for (let n = 1; n <= 4; n++) {
    w.review(); w.authorize();
    applicationCommand("click-blocked", w.dir, blocked(w), w.env);
    await f.controller.tick();
  }
  w.review(); w.authorize();
  assert.throws(() => applicationCommand("click-blocked", w.dir, blocked(w), w.env), /4 次.*attention/);
});

test("attention keeps the job submitting and the session open until the user answers", async () => {
  const f = fixture(); const w = await filled(f);
  assert.throws(() => applicationCommand("attention", w.dir, "页面异常", w.env), /waiting/);
  approveAndSubmit(f, w, w.review().reviewSha256);
  assert.throws(() => applicationCommand("attention", w.dir, "  ", w.env), /一句话/);
  const reply = applicationCommand("attention", w.dir, "点击后页面没有变化，请告诉我如何处理", w.env);
  assert.equal(reply.waitingForUser, true);
  await f.controller.tick();
  const item = f.controller.active.items[0];
  assert.equal(item.status, "submitting", "no automatic retry and no new click");
  assert.equal(item.attention.message, "点击后页面没有变化，请告诉我如何处理");
  assert.equal(item.reason, "点击后页面没有变化，请告诉我如何处理");
  assert.equal(f.controller.active.status, "running", "the queue is not paused and the session is not closed");
  assert.throws(() => w.authorize(), /不能重复提交|已经开始提交/);
});
