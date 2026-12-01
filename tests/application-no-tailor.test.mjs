import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ApplicationController, applicationCandidates, applicationCommand, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { FIXTURE_PNG, fixtureReviewDraft, seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious jobs and local mock data only. The option switches off the per-job resume: every job uploads the frozen base resume.
const root = resolve("runs", `.application-no-tailor-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let index = 0;
function fixture() {
  const seeded = seedApplicationFixtures(join(root, String(++index)));
  const launches = []; const injected = [];
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); },
    stop: async () => {}, inject: (token, text) => injected.push({ token, text }), notify: () => {} });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  return { ...seeded, controller, launches, injected, selection };
}
async function started(f, options, key = "priority") {
  await f.controller.start([f.selection(key)], "codex", "", null, options);
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  return { queue, dir, item, env: { AUTO_JOB_APPLICATION_TOKEN: item.token } };
}
function postJob(w) {
  const input = applicationCommand("context", w.dir, null, w.env);
  const path = join(input.workDir, "posting-draft.json");
  writeApplicationJson(path, { jobUrl: input.job.url, sourceUrl: input.job.url, title: input.job.title, company: input.job.company,
    description: "Local fictional full JD: JavaScript projects and local-only testing.", complete: true });
  return { input, posting: applicationCommand("posting", w.dir, path, w.env) };
}
function reviewDraft(input) {
  const draft = fixtureReviewDraft(input, { resumeVersion: "base" });
  draft.steps[0].fields[1] = { question: "Resume", type: "file", required: true, value: "Resume.pdf", origin: "resume_file", evidence: "Frozen base resume" };
  const path = join(input.workDir, `review-draft-${randomUUID()}.json`);
  writeApplicationJson(path, draft);
  return path;
}

test("the option defaults to tailoring and rejects anything but a boolean", async () => {
  const f = fixture();
  await assert.rejects(f.controller.start([f.selection("priority")], "codex", "", null, { tailorResume: "no" }), /简历选项/);
  const w = await started(f);
  assert.equal(f.controller.view().current.tailorResume, true);
  assert.equal(readApplicationJson(join(w.dir, "application-queue.json")).tailorResume, true);
  assert.equal(w.item.status, "tailoring");
  assert.match(f.launches[0][1], /tailor-resume/);
  assert.match(f.launches[0][1], /Never upload the base resume/);
  // A queue saved before the option existed has no field and keeps tailoring.
  const disk = readApplicationJson(join(w.dir, "application-queue.json"));
  delete disk.tailorResume; writeApplicationJson(join(w.dir, "application-queue.json"), disk);
  assert.equal(applicationCommand("context", w.dir, null, w.env).resumeStatus, "none");
});

test("a queue that does not tailor uploads the frozen base resume, reviews it as base and submits after approval", async () => {
  const f = fixture();
  const w = await started(f, { tailorResume: false });
  assert.equal(f.controller.view().current.tailorResume, false);
  assert.equal(w.item.status, "filling");
  assert.doesNotMatch(f.launches[0][1], /Explicitly read and execute/);
  assert.match(f.launches[0][1], /does NOT tailor/);
  const context = applicationCommand("context", w.dir, null, w.env);
  assert.equal(context.tailorResume, false);
  assert.equal(context.resumeStatus, "base");
  assert.equal(context.resumePath, w.queue.resumePath);
  assert.equal(context.tailoredResume, null);
  // Tailoring commands are refused; the posting is saved and goes straight to filling.
  const draft = join(context.workDir, "resume-draft.json");
  writeApplicationJson(draft, {});
  assert.throws(() => applicationCommand("render", w.dir, draft, w.env), /不定制简历/);
  assert.throws(() => applicationCommand("register-resume", w.dir, draft, w.env), /不定制简历/);
  const { posting } = postJob(w);
  assert.equal(posting.status, "filling");
  assert.equal(posting.resumePath, w.queue.resumePath);
  assert.equal(posting.reused, false);
  // The review must name the base resume and the base version.
  assert.throws(() => applicationCommand("review", w.dir, (() => {
    const bad = fixtureReviewDraft(context, { resumeVersion: 1 });
    const path = join(context.workDir, "bad-review.json"); writeApplicationJson(path, bad); return path;
  })(), w.env), /resumeVersion/);
  const saved = applicationCommand("review", w.dir, reviewDraft(context), w.env);
  assert.equal(saved.status, "awaiting_review");
  await f.controller.tick();
  const view = f.controller.view().current.items[0];
  assert.equal(view.reviewData.resumeVersion, "base");
  assert.equal(view.reviewData.resumeFile, "Resume.pdf");
  const authorize = () => f.controller.authorizeSubmit(w.queue.id, w.env.AUTO_JOB_APPLICATION_TOKEN);
  assert.throws(authorize, /批准/);
  f.controller.approve(w.queue.id, w.item.id, saved.reviewSha256);
  assert.equal(authorize().status, "submitting");
  const result = join(context.workDir, "outcome.json");
  writeApplicationJson(result, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", w.dir, result, w.env);
  assert.equal(readApplicationJson(join(context.workDir, "result.json")).resumeVersion, "base");
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "applied");
});

test("without tailoring, a changed base-resume copy still stops the submit", async () => {
  const f = fixture();
  const w = await started(f, { tailorResume: false });
  const { input } = postJob(w);
  const saved = applicationCommand("review", w.dir, reviewDraft(input), w.env);
  await f.controller.tick();
  f.controller.approve(w.queue.id, w.item.id, saved.reviewSha256);
  writeFileSync(w.queue.resumePath, Buffer.concat([Buffer.from(FIXTURE_PNG), Buffer.from("changed")]));
  assert.throws(() => f.controller.authorizeSubmit(w.queue.id, w.env.AUTO_JOB_APPLICATION_TOKEN), /材料|变化/);
});

// What a site keeps for the account: the next job selects the listed copy of an unchanged base resume instead of uploading again.
const LISTED = "Resume.pdf (10/17/2026)";
function siteResume(w, body) {
  const path = join(w.dir, w.item.id, `site-resume-${randomUUID()}.json`);
  writeApplicationJson(path, body);
  return applicationCommand("site-resume", w.dir, path, w.env);
}
const sites = w => applicationCommand("context", w.dir, null, w.env).siteResumes;

test("an unchanged base resume is selected from the site's list for the next job instead of uploaded again", async () => {
  const f = fixture();
  const first = await started(f, { tailorResume: false });
  assert.deepEqual(sites(first), []);
  // Nothing is on record yet, so a line of the list cannot be taken for the base resume.
  assert.throws(() => siteResume(first, { site: "linkedin.com", action: "existing", listedAs: LISTED }), /上传记录/);
  assert.throws(() => siteResume(first, { site: "linkedin.com", action: "uploaded", listedAs: "Other_Candidate.pdf (10/17/2026)" }), /listedAs/);
  assert.throws(() => siteResume(first, { site: "linkedin.com", action: "reused", listedAs: LISTED }), /action/);
  assert.throws(() => siteResume(first, { site: "", action: "uploaded", listedAs: LISTED }), /site/);
  const saved = siteResume(first, { site: "https://www.LinkedIn.com/jobs/", action: "uploaded", listedAs: `  ${LISTED} ` });
  assert.deepEqual([saved.site, saved.action, saved.listedAs], ["linkedin.com", "uploaded", LISTED]);
  assert.equal(sites(first)[0].reusable, true);

  await f.controller.pause(true);
  const second = await started(f, { tailorResume: false }, "try");
  const [entry] = sites(second);
  assert.deepEqual([entry.site, entry.listedAs, entry.reusable, entry.action], ["linkedin.com", LISTED, true, "uploaded"]);
  assert.match(applicationCommand("context", second.dir, null, second.env).siteResumeAdvice, /不要再上传/);
  // Only the recorded line may be selected, and only on the site it was uploaded to.
  assert.throws(() => siteResume(second, { site: "linkedin.com", action: "existing", listedAs: "Resume.pdf (10/01/2026)" }), /上传记录/);
  assert.throws(() => siteResume(second, { site: "indeed.com", action: "existing", listedAs: LISTED }), /上传记录/);
  assert.equal(siteResume(second, { site: "linkedin.com", action: "existing", listedAs: LISTED }).action, "existing");
  assert.equal(sites(second)[0].action, "existing");
});

test("the site's list line of the base resume is accepted as the resume field's value, other names are not", async () => {
  const f = fixture();
  const w = await started(f, { tailorResume: false });
  const { input } = postJob(w);
  const withValue = value => {
    const draft = fixtureReviewDraft(input, { resumeVersion: "base" });
    draft.steps[0].fields[1] = { question: "Resume", type: "file", required: true, value, origin: "resume_file", evidence: "Selected the listed copy" };
    const path = join(input.workDir, `review-draft-${randomUUID()}.json`);
    writeApplicationJson(path, draft);
    return applicationCommand("review", w.dir, path, w.env);
  };
  assert.throws(() => withValue("Other_Resume.pdf (10/20/2026)"), /已登记/);
  assert.throws(() => withValue("Resume.pdf.exe (10/20/2026)"), /已登记/);
  assert.ok(withValue("Resume.pdf (10/20/2026)").reviewSha256);
});

test("every recorded line of the base resume stays selectable, not only the newest", async () => {
  const f = fixture();
  const older = "Resume.pdf (10/17/2026)";
  const newer = "Resume.pdf (10/19/2026)";
  const first = await started(f, { tailorResume: false });
  siteResume(first, { site: "linkedin.com", action: "uploaded", listedAs: older });
  // A second upload within the same job keeps the first line on record.
  siteResume(first, { site: "linkedin.com", action: "uploaded", listedAs: newer });
  await f.controller.pause(true);
  const second = await started(f, { tailorResume: false }, "try");
  assert.deepEqual(sites(second).map(row => [row.listedAs, row.reusable]), [[newer, true], [older, true]]);
  // The page no longer shows the newest line, only the older recorded one: it is selected, not uploaded again.
  assert.equal(siteResume(second, { site: "linkedin.com", action: "existing", listedAs: older }).action, "existing");
  assert.match(applicationCommand("context", second.dir, null, second.env).siteResumeAdvice, /不要向用户提问/);
});

test("an edited base resume is never matched by its name, and two files that look the same in the list are not told apart", async () => {
  const f = fixture();
  const original = readFileSync(join(f.root, "resume", "Resume.pdf"));
  const first = await started(f, { tailorResume: false });
  siteResume(first, { site: "linkedin.com", action: "uploaded", listedAs: LISTED });
  await f.controller.pause(true);

  writeFileSync(join(f.root, "resume", "Resume.pdf"), Buffer.concat([original, Buffer.from("\n% edited\n")]));
  const second = await started(f, { tailorResume: false }, "try");
  assert.deepEqual(sites(second), []);
  assert.throws(() => siteResume(second, { site: "linkedin.com", action: "existing", listedAs: LISTED }), /上传记录/);
  // The edited file lands on the same list line the same day: the old content can no longer be told from the new.
  siteResume(second, { site: "linkedin.com", action: "uploaded", listedAs: LISTED });
  const [clash] = sites(second);
  assert.equal(clash.reusable, false);
  assert.match(clash.reason, /重新上传/);
  assert.throws(() => siteResume(second, { site: "linkedin.com", action: "existing", listedAs: LISTED }), /上传记录/);
  // Uploaded on another day, the two lines differ and each file is found by its own line again.
  const edited = "Resume.pdf (10/18/2026)";
  siteResume(second, { site: "linkedin.com", action: "uploaded", listedAs: edited });
  assert.deepEqual([sites(second)[0].listedAs, sites(second)[0].reusable], [edited, true]);
  await f.controller.pause(true);

  writeFileSync(join(f.root, "resume", "Resume.pdf"), original);
  const third = await started(f, { tailorResume: false }, "priority");
  // The first-day line still belongs to two different files (the clash stays on record), so it is not taken for either.
  assert.deepEqual([sites(third)[0].listedAs, sites(third)[0].reusable], [LISTED, false]);
  assert.throws(() => siteResume(third, { site: "linkedin.com", action: "existing", listedAs: LISTED }), /上传记录/);
  assert.throws(() => siteResume(third, { site: "linkedin.com", action: "existing", listedAs: edited }), /上传记录/);
});

test("a queue that tailors the resume does not record site uploads", async () => {
  const f = fixture();
  const w = await started(f);
  assert.throws(() => siteResume(w, { site: "linkedin.com", action: "uploaded", listedAs: LISTED }), /不定制简历的队列/);
  assert.equal(applicationCommand("context", w.dir, null, w.env).siteResumes, undefined);
});
