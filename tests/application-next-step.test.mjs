import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ApplicationController, applicationCandidates, applicationCommand, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { FIXTURE_PNG, fixtureReviewDraft, prepareFixtureResume, seedApplicationFixtures } from "./application-fixtures.mjs";

// A wizard's middle step can take the approved click. Fictitious jobs and local mock data only.
const root = resolve("runs", `.application-next-step-tests-${randomUUID()}`);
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

test("a click that only opens the next page returns the job to filling and needs a new approval", async () => {
  const f = fixture(); const w = await filled(f);
  assert.match(f.launches[0][1], /next-step/);
  const first = w.review();
  assert.throws(() => applicationCommand("next-step", w.dir, w.page("Preliminary questions"), w.env), /只用于/);
  approveAndSubmit(f, w, first.reviewSha256);
  assert.equal(w.disk().status, "submitting");
  assert.throws(() => applicationCommand("review", w.dir, w.page("x"), w.env), /已经开始提交.*next-step/);

  // Refusals: missing facts, a confirmation page, a screenshot of the page before the click.
  assert.throws(() => applicationCommand("next-step", w.dir, w.page("Preliminary questions", { text: "" }), w.env), /需要 title/);
  assert.throws(() => applicationCommand("next-step", w.dir,
    w.page("Preliminary questions", { text: "Thank you for applying. Your application has been submitted." }), w.env), /确认页/);
  const stale = join(w.workDir, "browser", "before-click.png");
  writeFileSync(stale, FIXTURE_PNG);
  const old = new Date(Date.now() - 10 * 60_000); utimesSync(stale, old, old);
  assert.throws(() => applicationCommand("next-step", w.dir, w.page("Preliminary questions", { screenshot: "browser/before-click.png" }), w.env), /早于刚才的点击/);
  assert.equal(w.disk().status, "submitting");

  const moved = applicationCommand("next-step", w.dir, w.page("Preliminary questions"), w.env);
  assert.equal(moved.status, "filling");
  assert.match(moved.next, /Nothing was sent/);
  await f.controller.tick();
  const item = f.controller.active.items[0];
  assert.equal(f.controller.active.status, "running", "the queue goes on");
  assert.equal(item.status, "filling");
  assert.equal(item.review, null);
  assert.equal(item.nextSteps.length, 1);
  assert.equal(item.nextSteps[0].afterReviewSha256, first.reviewSha256);
  assert.equal(item.submittedReview.reviewSha256, first.reviewSha256, "what was approved for the click stays archived");
  // The old approval covered the click that happened; it allows nothing now.
  assert.throws(() => w.authorize(), /批准/);
  assert.throws(() => applicationCommand("next-step", w.dir, w.page("Again"), w.env), /只用于/);

  // The new review has to show the new page, and the earlier pages stay in it.
  assert.throws(() => w.review(), /Preliminary questions/);
  const second = w.review("Preliminary questions");
  assert.equal(second.status, "awaiting_review");
  assert.notEqual(second.reviewSha256, first.reviewSha256);
  f.notes.length = 0;
  await f.controller.tick();
  assert.match(f.notes.at(-1), /审核/);
  assert.equal(f.controller.view().current.items[0].reviewData.steps.length, 2);
  approveAndSubmit(f, w, second.reviewSha256);
  assert.equal(f.controller.active.items[0].submittedReview.reviewSha256, second.reviewSha256);

  const result = join(w.workDir, "outcome.json");
  writeApplicationJson(result, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", w.dir, result, w.env);
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "applied");
});

test("a fully automatic queue also reviews the new page before the next click", async () => {
  const f = fixture(); const w = await filled(f, { autoSubmit: true });
  w.review();
  assert.equal(w.authorize().status, "submitting");
  applicationCommand("next-step", w.dir, w.page("Preliminary questions"), w.env);
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "filling");
  assert.throws(() => w.authorize(), /先运行 review/);
  assert.throws(() => w.review(), /Preliminary questions/);
  const second = w.review("Preliminary questions");
  assert.equal(second.autoSubmit, true);
  assert.equal(w.authorize().status, "submitting");
  assert.equal(f.injected.length, 0, "no approval was asked for");
});

test("a job going back to filling too many times stops instead of looping", async () => {
  const f = fixture(); const w = await filled(f, { autoSubmit: true });
  const titles = [];
  for (let n = 1; n <= 8; n++) {
    w.review(...titles);
    w.authorize();
    titles.push(`Page number ${n}`);
    applicationCommand("next-step", w.dir, w.page(titles.at(-1)), w.env);
    await f.controller.tick();
  }
  assert.equal(f.controller.active.items[0].nextSteps.length, 8);
  w.review(...titles);
  w.authorize();
  assert.throws(() => applicationCommand("next-step", w.dir, w.page("Page number 9"), w.env), /8 次.*attention/);
});

test("pausing while the new page is being filled requeues the job instead of marking it uncertain", async () => {
  const f = fixture(); const w = await filled(f);
  approveAndSubmit(f, w, w.review().reviewSha256);
  applicationCommand("next-step", w.dir, w.page("Preliminary questions"), w.env);
  await f.controller.tick();
  await f.controller.pause();
  const item = f.controller.active.items[0];
  assert.equal(item.status, "queued", "nothing was sent, so the job is not uncertain");
  assert.equal(item.nextSteps.length, 1);
});

test("next-step is refused while a verification code is awaited", async () => {
  const f = fixture(); const w = await filled(f);
  approveAndSubmit(f, w, w.review().reviewSha256);
  applicationCommand("verification", w.dir, "Enter the code from your email.", w.env);
  assert.throws(() => applicationCommand("next-step", w.dir, w.page("Preliminary questions"), w.env), /只用于/);
});
