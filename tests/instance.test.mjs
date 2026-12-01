import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { fetchRunningState } from "../ui/instance.mjs";
import { createApp } from "../ui/server.mjs";

// Starting and stopping the UI from a launcher with no window: nobody can answer a prompt, so the Y/N question is
// skipped. Real server.mjs processes run on their own ports and on this test's own data root (AUTO_JOB_ROOT): a server
// started on the project folder would take over the user's live application queue. No agent is ever launched.
const root = resolve("runs", `.instance-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true }));

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const windowsOnly = { skip: process.platform !== "win32" && "finding the process behind a port is Windows-only" };

/** Runs a script with no stdin (as a background launch does) and resolves with its output and exit code. */
function run(args, env = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env }, windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => done({ code, output }));
  });
}

/** An old copy of the UI: answers /api/state with another code version and an open session, and has no /api/quit. */
async function startStaleServer(port) {
  // The file name must contain "server.mjs": that is how a launcher recognizes the process as an Auto_Job server.
  const script = join(root, `stale-${port}-server.mjs`);
  writeFileSync(script, `
import { createServer } from "node:http";
createServer((req, res) => {
  res.writeHead(req.url === "/api/state" ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/api/state" ? { agentNames: { claude: "Claude Code" }, codeVersion: "old", session: { running: true } } : { error: "未知的请求。" }));
}).listen(${port}, "127.0.0.1");
`);
  const child = spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true });
  for (let waited = 0; waited < 5000 && !(await fetchRunningState(port)); waited += 100) await sleep(100);
  assert.ok(await fetchRunningState(port), "the stale server did not start");
  return child;
}

test("a background launch finding an old copy with a live session leaves it alone and says it is busy", windowsOnly, async () => {
  const port = 4213;
  const stale = await startStaleServer(port);
  try {
    const probe = `import(${JSON.stringify(pathToFileURL(resolve("ui", "instance.mjs")).href)}).then(async (m) => console.log("OUTCOME " + await m.resolvePortConflict({ port: ${port}, codeVersion: "new" })))`;
    const { output } = await run(["--input-type=module", "-e", probe]);
    assert.match(output, /OUTCOME busy/);
    assert.ok(await fetchRunningState(port), "the old copy must still be running");
  } finally {
    stale.kill();
  }
});

test("stop.mjs force-ends an old copy that has no quit endpoint", windowsOnly, async () => {
  const port = 4213;
  const stale = await startStaleServer(port);
  try {
    const { code, output } = await run([resolve("ui", "stop.mjs")], { AUTO_JOB_PORT: String(port) });
    assert.equal(code, 0, output);
    assert.equal(await fetchRunningState(port), null);
  } finally {
    stale.kill();
  }
});

test("stop.mjs quits a current server through /api/quit and the process exits", async () => {
  const port = 4214;
  const server = spawn(process.execPath, [resolve("ui", "server.mjs")], {
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, AUTO_JOB_ROOT: root, AUTO_JOB_PORT: String(port), AUTO_JOB_NO_OPEN: "1" },
  });
  const exited = new Promise((done) => server.once("exit", (code) => done(code)));
  try {
    for (let waited = 0; waited < 8000 && !(await fetchRunningState(port)); waited += 100) await sleep(100);
    assert.ok(await fetchRunningState(port), "the server did not start");
    const { code, output } = await run([resolve("ui", "stop.mjs")], { AUTO_JOB_PORT: String(port) });
    assert.equal(code, 0, output);
    assert.equal(await Promise.race([exited, sleep(5000).then(() => "still running")]), 0);
  } finally {
    server.kill();
  }
});

test("stop.mjs has nothing to do when no UI is running", async () => {
  const { code, output } = await run([resolve("ui", "stop.mjs")], { AUTO_JOB_PORT: "4215" });
  assert.equal(code, 0);
  assert.match(output, /没有运行中的 Auto_Job 界面/);
});

test("a second server on the same data root leaves the live server's running queue alone", async () => {
  const data = join(root, "shared-data");
  mkdirSync(data, { recursive: true });
  const start = async (port) => {
    const app = createApp({ root: data, port, applicationLaunch: async () => {} });
    if (!app.server.listening) await once(app.server, "listening");
    return app;
  };
  const owner = await start(4216);
  // A queue the owner's worker is filling right now (written after the owner started, so the owner left it as is).
  const queuePath = join(data, "runs", "fictitious-queue", "application-queue.json");
  mkdirSync(join(data, "runs", "fictitious-queue"), { recursive: true });
  const queue = { version: 2, id: "fictitious-queue", mode: "apply", status: "running", createdAt: new Date().toISOString(), currentId: "job",
    items: [{ id: "job", status: "filling", token: "worker-token", runId: "fictitious-run", key: "job" }] };
  writeFileSync(queuePath, JSON.stringify(queue));
  const read = () => JSON.parse(readFileSync(queuePath, "utf8"));
  try {
    const second = await start(4218);
    if (second.server.listening) await once(second.server, "close");
    await second.close();
    assert.equal(read().status, "running");
    assert.equal(read().items[0].token, "worker-token");
  } finally {
    await owner.close();
  }
  // Once the owner is gone, the next server recovers the interrupted queue as before.
  const next = await start(4216);
  try {
    assert.equal(read().status, "paused");
    assert.equal(read().items[0].status, "queued");
    assert.equal(read().items[0].token, null);
  } finally {
    await next.close();
  }
});
