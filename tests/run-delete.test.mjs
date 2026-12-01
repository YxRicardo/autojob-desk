import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../ui/server.mjs";
import { applicationCandidates, writeApplicationJson } from "../scripts/applications.mjs";
import { prepareFixtureResume, seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious data in an isolated root; no agent is ever launched.
const PORT = 4209;
const base = `http://127.0.0.1:${PORT}`;
const root = resolve("runs", `.run-delete-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
const seeded = seedApplicationFixtures(root);
const runPath = (id) => join(root, "runs", id);
const app = createApp({ root, port: PORT, applicationLaunch: async () => {} });
await new Promise((done) => (app.server.listening ? done() : app.server.once("listening", done)));
test.after(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

const request = (path, method = "GET") => fetch(`${base}${path}`, { method, headers: { origin: base } });
const listedIds = async () => (await (await request("/api/runs")).json()).runs.map((run) => run.id);

function addSearchRun(id) {
  mkdirSync(runPath(id), { recursive: true });
  writeApplicationJson(join(runPath(id), "run.json"), { query: "extra fictional search", board: "localhost", createdAt: new Date().toISOString() });
  writeApplicationJson(join(runPath(id), "jobs.json"), []);
}

test("test workspaces and empty folders never appear as searches or expose search actions", async () => {
  const excluded = [".initial-matching-tests-unmarked", ".hidden-search", "marked-test", "empty-folder"];
  for (const id of excluded) mkdirSync(runPath(id), { recursive: true });
  writeApplicationJson(join(runPath(".initial-matching-tests-unmarked"), "jobs.json"), []);
  writeApplicationJson(join(runPath(".hidden-search"), "run.json"), { query: "Hidden mock", board: "localhost" });
  writeApplicationJson(join(runPath("marked-test"), "run.json"), { kind: "test" });
  assert.deepEqual(await listedIds(), ["mock-search"]);
  for (const id of excluded) {
    assert.equal((await request(`/api/runs/${id}`)).status, 404);
    assert.equal((await request(`/api/runs/${id}`, "DELETE")).status, 404);
    assert.equal((await request(`/api/runs/${id}/open`, "POST")).status, 404);
    assert.equal(existsSync(runPath(id)), true);
  }
  // A manual search with saved jobs but no manifest remains visible.
  const manual = runPath("manual-search");
  mkdirSync(manual);
  writeApplicationJson(join(manual, "jobs.json"), []);
  assert.ok((await listedIds()).includes("manual-search"));
  assert.equal((await request("/api/runs/manual-search", "DELETE")).status, 200);
});

test("deleting a saved search removes only that record", async () => {
  addSearchRun("extra-search");
  assert.deepEqual((await listedIds()).sort(), ["extra-search", "mock-search"]);
  const response = await request("/api/runs/extra-search", "DELETE");
  assert.equal(response.status, 200);
  assert.equal(existsSync(runPath("extra-search")), false);
  assert.deepEqual(await listedIds(), ["mock-search"]);
  assert.equal((await request("/api/runs/extra-search", "DELETE")).status, 404);
});

test("unknown ids, path tricks, other origins and non-search folders are refused", async () => {
  assert.equal((await request("/api/runs/%2e%2e", "DELETE")).status, 404);
  assert.equal((await request("/api/runs/missing-run", "DELETE")).status, 404);
  const foreign = await fetch(`${base}/api/runs/mock-search`, { method: "DELETE", headers: { origin: "http://evil.example" } });
  assert.equal(foreign.status, 403);
  mkdirSync(runPath("queue-folder"), { recursive: true });
  writeApplicationJson(join(runPath("queue-folder"), "run.json"), { kind: "applications" });
  assert.equal((await request("/api/runs/queue-folder", "DELETE")).status, 404);
  assert.equal(existsSync(runPath("queue-folder")), true);
  assert.equal(existsSync(runPath("mock-search")), true);
});

test("a search that is still running cannot be deleted", async () => {
  app.workflow.active = { runId: "mock-search", status: "running" };
  const response = await request("/api/runs/mock-search", "DELETE");
  assert.equal(response.status, 409);
  assert.equal(existsSync(runPath("mock-search")), true);
  app.workflow.active = null;
});

test("an unfinished application queue blocks deletion; a finished one keeps its history", async () => {
  const selection = (key) => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(root).find((row) => row.key === key).fingerprint });
  await app.applications.start([selection("priority")], "codex");
  const queueId = app.applications.active.id;
  const queue = app.applications.active;
  const item = queue.items[0];
  const downloads = `/api/applications/${queueId}/${item.id}`;
  assert.equal((await request(`${downloads}/pdf`)).status, 404);
  prepareFixtureResume(runPath(queueId), { AUTO_JOB_APPLICATION_TOKEN: item.token });
  const pdf = await request(`${downloads}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.match(Buffer.from(await pdf.arrayBuffer()).toString("ascii", 0, 8), /%PDF-/);
  const source = await request(`${downloads}/source`);
  assert.equal(source.status, 200);
  assert.equal((await source.json()).name, "Fictional Candidate");
  assert.equal((await request(`/api/applications/${queueId}/not-a-job/pdf`)).status, 404);
  const blocked = await request("/api/runs/mock-search", "DELETE");
  assert.equal(blocked.status, 409);
  assert.equal(existsSync(runPath("mock-search")), true);

  await app.applications.pause(true);
  assert.equal((await request("/api/runs/mock-search", "DELETE")).status, 200);
  assert.equal(existsSync(runPath("mock-search")), false);
  assert.equal(existsSync(join(runPath(queueId), "application-queue.json")), true);
  assert.equal((await request(`${downloads}/pdf`)).status, 200);
  assert.deepEqual(await listedIds(), []);
});

const post = (path, body, origin = base) => fetch(`${base}${path}`, {
  method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
});

test("a finished application queue is deleted with its tailored resume and source; unfinished or unconfirmed ones are refused", async () => {
  seedApplicationFixtures(root); // Brings back the search record the tests above deleted.
  const selection = (key) => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(root).find((row) => row.key === key).fingerprint });
  const prepared = async (key) => {
    await app.applications.start([selection(key)], "codex");
    const queue = app.applications.active;
    const item = queue.items[0];
    prepareFixtureResume(runPath(queue.id), { AUTO_JOB_APPLICATION_TOKEN: item.token });
    return { queue, item, downloads: `/api/applications/${queue.id}/${item.id}` };
  };
  const first = await prepared("priority");
  await app.applications.pause(true);
  const second = await prepared("try");
  const secondDir = runPath(second.queue.id);
  const resumeFolder = join(secondDir, second.item.id, "resume");
  assert.equal((await request(`${second.downloads}/pdf`)).status, 200);
  assert.equal(existsSync(resumeFolder), true);

  // Only this page may ask, and only for a real queue folder.
  assert.equal((await post("/api/applications/delete", { batchId: second.queue.id }, "http://evil.example")).status, 403);
  for (const batchId of ["../mock-search", ".hidden", seeded.runId, "missing-queue", undefined]) {
    assert.equal((await post("/api/applications/delete", { batchId })).status, 409, String(batchId));
  }
  assert.equal(existsSync(runPath(seeded.runId)), true);
  // A queue that is still running cannot be deleted.
  assert.equal((await post("/api/applications/delete", { batchId: second.queue.id })).status, 409);
  assert.equal(existsSync(resumeFolder), true);

  // Deleting an older finished queue removes its files and leaves the running one alone.
  assert.equal((await request(`${first.downloads}/pdf`)).status, 200);
  assert.equal((await post("/api/applications/delete", { batchId: first.queue.id })).status, 200);
  assert.equal(existsSync(runPath(first.queue.id)), false);
  assert.equal((await request(`${first.downloads}/pdf`)).status, 404);
  assert.equal((await request(`${first.downloads}/source`)).status, 404);
  assert.equal(app.applications.active.id, second.queue.id);
  assert.equal(app.applications.view().current.status, "running");
  assert.equal(existsSync(resumeFolder), true);
  assert.equal((await request(`${second.downloads}/pdf`)).status, 200);

  await app.applications.pause(true);
  // Without a confirmed acknowledgement, a queue holding an applied job is kept: deleting it would forget the application.
  second.queue.items[0].status = "applied";
  app.applications.save(second.queue);
  assert.equal(applicationCandidates(root).find((row) => row.key === "try").selectable, false);
  assert.equal((await post("/api/applications/delete", { batchId: second.queue.id })).status, 409);
  assert.equal(existsSync(resumeFolder), true);
  assert.equal((await post("/api/applications/delete", { batchId: second.queue.id, acknowledgeSubmitted: true })).status, 200);
  assert.equal(existsSync(secondDir), false);
  assert.equal((await request(`${second.downloads}/pdf`)).status, 404);
  assert.equal((await request(`${second.downloads}/source`)).status, 404);
  // The job is no longer recorded as applied.
  assert.equal(applicationCandidates(root).find((row) => row.key === "try").selectable, true);
  // The deleted queue's place is empty: an older queue must not move up and look like the record that was just deleted.
  const view = app.applications.view();
  assert.equal(view.current, null);
  assert.equal([view.current, ...view.finished].some((row) => [first.queue.id, second.queue.id].includes(row?.id)), false);
  // Search records, the base resume and the shared question bank are not part of a queue.
  assert.equal(existsSync(runPath(seeded.runId)), true);
  assert.equal(existsSync(join(root, "resume", "Resume.pdf")), true);
  assert.equal(existsSync(join(root, "application_qa.json")), true);
  // Deleting twice finds nothing.
  assert.equal((await post("/api/applications/delete", { batchId: second.queue.id })).status, 409);
});

test("deleting the current queue does not promote an older one into its place; a paused queue stays reachable", async () => {
  const selection = (key) => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(root).find((row) => row.key === key).fingerprint });
  // Two finished queues for the same job look alike, which is what made a promoted older queue look like an undeleted record.
  await app.applications.start([selection("priority")], "codex");
  const older = app.applications.active;
  await app.applications.pause(true);
  await app.applications.start([selection("priority")], "codex");
  const newer = app.applications.active;
  await app.applications.pause(true);
  assert.equal(app.applications.view().current.id, newer.id);
  assert.equal((await post("/api/applications/delete", { batchId: newer.id })).status, 200);
  const view = app.applications.view();
  assert.equal(view.current, null);
  const listed = view.finished.map((row) => row.id);
  assert.equal(listed.includes(older.id), true);
  assert.equal(listed.includes(newer.id), false);
  assert.equal(existsSync(runPath(newer.id)), false);
  assert.equal(existsSync(runPath(older.id)), true);
  // Nothing current means a new queue can start, and the older one is still listed and deletable.
  assert.equal((await post("/api/applications/delete", { batchId: older.id })).status, 200);
  assert.equal(app.applications.view().finished.some((row) => row.id === older.id), false);
});
