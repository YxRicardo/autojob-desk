import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { createApp } from "../ui/server.mjs";
import { applicationCandidates, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious data in an isolated root. No agent is ever launched: the search requests below are ones the server must refuse.
const PORT = 4250;
const base = `http://127.0.0.1:${PORT}`;
const root = resolve("runs", `.server-guard-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
const seeded = seedApplicationFixtures(root);
const runPath = (id) => join(root, "runs", id);

// Searches left behind by a server that stopped without quitting (a crash or a reboot), seeded before this server starts.
function staleSearch(id, flow, folder = id) {
  mkdirSync(runPath(folder), { recursive: true });
  if (folder !== seeded.runId) {
    writeApplicationJson(join(runPath(folder), "run.json"), { query: `Fictional ${id}`, board: "localhost", createdAt: new Date().toISOString() });
    writeApplicationJson(join(runPath(folder), "jobs.json"), []);
  }
  const saved = { version: 1, token: randomUUID(), runId: id, agent: "codex", startedAt: new Date().toISOString(), ...flow };
  writeApplicationJson(join(runPath(folder), "workflow.json"), saved);
  return saved;
}
// The screening session exported its results, but the server died before it noticed.
const exported = staleSearch(seeded.runId, { phase: "screening", status: "running" });
writeApplicationJson(join(seeded.dir, "workflow-finished.json"), { version: 1, token: exported.token, phase: "screening",
  initialHash: readApplicationJson(join(seeded.dir, "screening-state.json")).initialHash, status: "complete" });
staleSearch("stale-initial", { phase: "initial", status: "running" });
staleSearch("stale-switching", { phase: "initial", status: "switching" });
staleSearch("stale-screening", { phase: "screening", status: "running" });
staleSearch("finished-search", { phase: "screening", status: "complete" });
staleSearch("elsewhere", { phase: "initial", status: "running" }, "moved-search");
staleSearch(".hidden-search", { phase: "initial", status: "running" });
// Before the fix, a run still marked running never offered its finished jobs for applying.
assert.equal(applicationCandidates(root).length, 0);

const app = createApp({ root, port: PORT, applicationLaunch: async () => {} });
await new Promise((done) => (app.server.listening ? done() : app.server.once("listening", done)));
test.after(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

const post = (path, body) => fetch(`${base}${path}`, {
  method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body),
});
const savedFlow = (folder) => readApplicationJson(join(runPath(folder), "workflow.json"));

test("a search left running by a stopped server is marked stopped at startup, and an exported screening is completed", async () => {
  const runs = Object.fromEntries((await (await fetch(`${base}/api/runs`)).json()).runs.map((run) => [run.id, run]));
  for (const [id, stage] of [["stale-initial", /初次匹配完成前中断/], ["stale-switching", /切换二筛会话时中断/], ["stale-screening", /二次筛选完成前中断/]]) {
    assert.equal(runs[id].status, "interrupted", id);
    assert.equal(runs[id].workflow.status, "failed", id);
    assert.match(runs[id].workflow.error, stage);
    assert.equal(savedFlow(id).status, "failed");
  }
  assert.equal(savedFlow(seeded.runId).status, "complete");
  assert.equal(runs[seeded.runId].status, "done");
  assert.deepEqual(applicationCandidates(root).map((job) => job.key).sort(), ["priority", "try"]);
  // A finished flow, a record naming another run and a hidden workspace are left exactly as they were.
  assert.equal(savedFlow("finished-search").status, "complete");
  assert.equal(savedFlow("moved-search").status, "running");
  assert.equal(savedFlow(".hidden-search").status, "running");
});

test("the page and the Gmail callback refuse to be framed and run only their own scripts", async () => {
  for (const path of ["/", "/app.js", "/api/accounts/gmail/callback?state=missing"]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.headers.get("x-frame-options"), "DENY", path);
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.match(policy, /frame-ancestors 'none'/, path);
    assert.match(policy, /script-src 'self'(;|$)/, path);
    assert.match(policy, new RegExp(`connect-src 'self' ws://127\\.0\\.0\\.1:${PORT} ws://localhost:${PORT}`), path);
  }
});

test("a search or re-judge is refused while an application queue runs, before anything is written", async () => {
  const fingerprint = applicationCandidates(root).find((job) => job.key === "priority").fingerprint;
  await app.applications.start([{ runId: seeded.runId, key: "priority", fingerprint }], "codex");
  const queue = app.applications.active;
  const [item] = queue.items;
  const itemStatus = item.status;
  // Without this precondition the requests below could start a real agent.
  assert.equal(queue.status, "running");
  // Queue folders start with the local time, like the search folders beside them.
  const [, year, month, day, hour, minute, second] = queue.id.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-applications-/).map(Number);
  assert.ok(Math.abs(new Date(year, month - 1, day, hour, minute, second) - Date.now()) < 60000, queue.id);
  const folders = readdirSync(join(root, "runs")).sort();
  writeApplicationJson(join(seeded.dir, "review.json"), { priority: { priority: "high", matchReason: "Fictional verdict." } });
  const review = readFileSync(join(seeded.dir, "review.json"), "utf8");

  const search = await post("/api/search", { agent: "codex", query: "Fictional search", board: "localhost", maxJobs: 5 });
  assert.equal(search.status, 409);
  assert.match((await search.json()).error, /暂停队列/);
  const rejudge = await post(`/api/runs/${seeded.runId}/rejudge`, { agent: "codex" });
  assert.equal(rejudge.status, 409);
  assert.match((await rejudge.json()).error, /暂停队列/);

  assert.deepEqual(readdirSync(join(root, "runs")).sort(), folders);
  assert.equal(readFileSync(join(seeded.dir, "review.json"), "utf8"), review);
  assert.equal(existsSync(join(seeded.dir, "review.previous.json")), false);
  assert.equal(app.applications.active, queue);
  assert.equal(queue.status, "running");
  assert.equal(item.status, itemStatus);
  assert.ok(item.token);
  await app.applications.pause(true);
});

test("an upload over 20MB is answered with 文件太大, whether or not its size is declared up front", async () => {
  const declared = await fetch(`${base}/api/resume?name=big.pdf`, { method: "POST", headers: { origin: base }, body: Buffer.alloc(20 * 1024 * 1024 + 1) });
  assert.equal(declared.status, 413);
  assert.match((await declared.json()).error, /文件太大/);
  // Streamed in pieces with no content-length: counted while it arrives.
  let pieces = 0;
  const body = new ReadableStream({ pull(controller) {
    if (pieces++ < 21) controller.enqueue(new Uint8Array(1024 * 1024)); else controller.close();
  } });
  const streamed = await fetch(`${base}/api/resume?name=big.pdf`, { method: "POST", headers: { origin: base }, body, duplex: "half" });
  assert.equal(streamed.status, 413);
  assert.match((await streamed.json()).error, /文件太大/);
  assert.equal(existsSync(join(root, "resume", "big.pdf")), false);
});

test("search rejects invalid company application limits before creating a run or launching an agent", async () => {
  const before = readdirSync(join(root, "runs")).sort();
  for (const companyApplicationLimit of [-1, 1.5, "no", null, true, [], {}, Number.MAX_SAFE_INTEGER + 1]) {
    const response = await post("/api/search", { agent: "codex", query: "Fictional search", board: "localhost", maxJobs: 5, companyApplicationLimit });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /公司投递次数上限 n 必须是非负整数/);
  }
  assert.deepEqual(readdirSync(join(root, "runs")).sort(), before);
});

test("search rejects invalid company screening limits before creating a run or launching an agent", async () => {
  const before = readdirSync(join(root, "runs")).sort();
  for (const companyScreeningLimit of [-1, 1.5, "", null, true, [], {}, Number.MAX_SAFE_INTEGER + 1]) {
    const response = await post("/api/search", { agent: "codex", query: "Fictional search", board: "localhost", companyScreeningLimit });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /每家公司二筛职位上限必须是非负整数/);
  }
  assert.deepEqual(readdirSync(join(root, "runs")).sort(), before);
});

test("a re-judge whose agent cannot start leaves the run's verdicts where they were", async () => {
  // The server's own rejudgeRun, with a workflow that fails to launch instead of a real agent.
  const source = readFileSync(resolve("ui/server.mjs"), "utf8");
  const section = source.slice(source.indexOf("// ---- Runs and files"), source.indexOf("// ---- CLI updates"));
  let launchFails = true;
  const context = vm.createContext({ ROOT: root, RUNS_DIR: join(root, "runs"), RUN_ID: /^[\w.-]+$/, join, existsSync, renameSync,
    readJsonFile: readApplicationJson, hasSearchContext: () => true, HttpError: class extends Error {},
    workflow: { start: async () => { if (launchFails) throw new Error("找不到 Codex"); return "started"; } } });
  vm.runInContext(section, context);
  const review = join(seeded.dir, "review.json");
  const previous = join(seeded.dir, "review.previous.json");
  rmSync(previous, { force: true });
  writeApplicationJson(review, { priority: { priority: "high", matchReason: "Fictional earlier verdict." } });
  const verdicts = readFileSync(review, "utf8");

  await assert.rejects(context.rejudgeRun(seeded.runId, "codex"), /找不到 Codex/);
  assert.equal(readFileSync(review, "utf8"), verdicts);
  assert.equal(existsSync(previous), false);

  // A session that does start finds no earlier verdicts; they wait in review.previous.json.
  launchFails = false;
  assert.equal(await context.rejudgeRun(seeded.runId, "codex"), "started");
  assert.equal(existsSync(review), false);
  assert.equal(readFileSync(previous, "utf8"), verdicts);
});
