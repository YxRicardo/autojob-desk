import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../ui/server.mjs";
import { applicationCandidates, applicationCommand, writeApplicationJson } from "../scripts/applications.mjs";
import { FIXTURE_PNG, prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious jobs and local files only; no agent is launched.
const PORT = 4243;
const base = `http://127.0.0.1:${PORT}`;
const root = resolve("runs", `.application-files-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
const seeded = seedApplicationFixtures(root);
const app = createApp({ root, port: PORT, applicationLaunch: async () => {} });
await new Promise(done => (app.server.listening ? done() : app.server.once("listening", done)));
test.after(async () => {
  await app.close();
  assert.equal(dirname(root), resolve("runs"));
  rmSync(root, { recursive: true, force: true });
});
const get = path => fetch(`${base}${path}`);

/** A queue whose one job was approved by the user and recorded as applied, like a real finished application. Applied jobs cannot be queued again, so every test shares it. */
let applied;
const appliedJob = () => (applied ??= createAppliedJob());
async function createAppliedJob() {
  const fingerprint = applicationCandidates(root).find(row => row.key === "priority").fingerprint;
  await app.applications.start([{ runId: seeded.runId, key: "priority", fingerprint }], "codex");
  const queue = app.applications.active;
  const item = queue.items[0];
  const dir = join(root, "runs", queue.id);
  const token = item.token; // The queue clears it once the job is recorded.
  const env = { AUTO_JOB_APPLICATION_TOKEN: token };
  prepareFixtureResume(dir, env);
  const { reviewSha256 } = prepareFixtureReview(dir, env);
  const workDir = join(dir, item.id);
  writeFileSync(join(workDir, "browser", "application-confirmation.png"), FIXTURE_PNG);
  writeFileSync(join(workDir, "browser", "console-2026.log"), "console output that must not be served");
  app.applications.approve(queue.id, item.id, reviewSha256);
  app.applications.authorizeSubmit(queue.id, token);
  const outcome = join(workDir, "outcome.json");
  writeApplicationJson(outcome, { outcome: "applied", reason: "Local mock", evidence: { url: "http://127.0.0.1/mock/done", text: "Application submitted (mock)" } });
  applicationCommand("record", dir, outcome, env);
  await app.applications.tick();
  return { queue, item, token, workDir, files: `/api/applications/${queue.id}/${item.id}` };
}

test("the file view of an applied job lists its posting, review, resume pages and screenshots, and nothing else", async () => {
  const job = await appliedJob();
  const finished = (await (await get("/api/applications")).json()).finished.find(row => row.id === job.queue.id);
  assert.equal(finished.items[0].status, "applied");

  const response = await get(`${job.files}/files`);
  assert.equal(response.status, 200);
  const text = await response.text();
  const files = JSON.parse(text);
  assert.match(files.posting.value.description, /Local fictional full JD/);
  assert.equal(files.review.value.data.employer, "Fictional Labs");
  assert.equal(files.review.value.data.steps[0].fields.length, 3);
  assert.match(files.review.value.sha256, /^[0-9a-f]{64}$/);
  assert.ok(files.resume.value.pages >= 1);
  assert.deepEqual(files.screenshots.map(shot => shot.name).sort(), ["application-confirmation.png", "review-step-1.png"]);
  // The worker's token, its working files and absolute paths stay on the server.
  assert.match(job.token, /^[0-9a-f-]{36}$/);
  assert.ok(!text.includes(job.token));
  assert.match(readFileSync(join(job.workDir, "result.json"), "utf8"), new RegExp(job.token)); // The secret is really in the folder.
  assert.ok(!text.includes(root));
  assert.ok(!text.includes("console-2026.log"));
});

test("the pictures come only from the registered resume pages and the job's browser screenshots", async () => {
  const job = await appliedJob();
  const page = await get(`${job.files}/resume-page/0`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "image/png");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  for (const index of ["99", "-1", "abc", "..%2F..%2Finput.json"]) assert.equal((await get(`${job.files}/resume-page/${index}`)).status, 404, index);

  const shot = await get(`${job.files}/screenshot/application-confirmation.png`);
  assert.equal(shot.status, 200);
  assert.equal(shot.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await shot.arrayBuffer()), FIXTURE_PNG);
  // Not an image name, a name outside the browser folder, or a file that is not there.
  for (const name of ["console-2026.log", "..%2Fresult.json", "..%2F..%2Fapplication-queue.json", "%2e%2e%2fresult.json", "missing.png", "%ZZ", "x.png%00"]) {
    assert.equal((await get(`${job.files}/screenshot/${name}`)).status, 404, name);
  }
  // The existing resume downloads and review screenshots keep working for a finished queue.
  assert.equal((await get(`${job.files}/pdf`)).status, 200);
  assert.equal((await get(`${job.files}/review-shot/0`)).status, 200);
});

test("an unknown job answers 404, and a changed file only spoils its own section", async () => {
  const job = await appliedJob();
  assert.equal((await get(`/api/applications/${job.queue.id}/not-a-job/files`)).status, 404);
  assert.equal((await get(`/api/applications/not-a-queue/${job.item.id}/files`)).status, 404);
  assert.equal((await get(`/api/applications/${job.queue.id}/not-a-job/resume-page/0`)).status, 404);
  assert.equal((await get(`/api/applications/${job.queue.id}/not-a-job/screenshot/review-step-1.png`)).status, 404);

  const postingPath = join(job.workDir, "posting.json");
  const posting = JSON.parse(readFileSync(postingPath, "utf8"));
  writeFileSync(postingPath, JSON.stringify({ ...posting, description: "Edited after the application." }));
  writeFileSync(join(job.workDir, "browser", "review-step-1.png"), Buffer.concat([FIXTURE_PNG, Buffer.from("x")]));
  const files = await (await get(`${job.files}/files`)).json();
  assert.match(files.posting.error, /已变化/);
  assert.equal(files.posting.value, undefined);
  assert.match(files.review.error, /截图已变化/);
  assert.ok(files.resume.value.pages >= 1);
  assert.equal((await get(`${job.files}/review-shot/0`)).status, 404);
});
