import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../ui/server.mjs";
import { writeApplicationJson } from "../scripts/applications.mjs";

// The 退出 button's endpoint, on an isolated root with no agent ever launched. onQuit is a stub, so nothing exits.
const root = resolve("runs", `.quit-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function start(port, onQuit) {
  const app = createApp({ root, port, applicationLaunch: async () => {}, onQuit });
  await new Promise((done) => (app.server.listening ? done() : app.server.once("listening", done)));
  return { app, base: `http://127.0.0.1:${port}` };
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test("quit needs this page's origin and runs the quit callback once", async () => {
  let quits = 0;
  const { app, base } = await start(4211, () => { quits++; });
  try {
    // No Origin (a script, or a page on another site) is refused like every other write request.
    assert.equal((await fetch(`${base}/api/quit`, { method: "POST" })).status, 403);
    assert.equal((await fetch(`${base}/api/quit`, { method: "POST", headers: { origin: "http://evil.example" } })).status, 403);
    assert.equal((await fetch(`${base}/api/quit`)).status, 404);
    await sleep(400);
    assert.equal(quits, 0);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${base}/api/quit`, { method: "POST", headers: { origin: base } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
    }
    await sleep(600);
    assert.equal(quits, 1);
  } finally {
    await app.close();
  }
});

test("a server without a quit callback (such as a test server) cannot be quit over HTTP", async () => {
  const { app, base } = await start(4212);
  try {
    assert.equal((await fetch(`${base}/api/quit`, { method: "POST", headers: { origin: base } })).status, 404);
  } finally {
    await app.close();
  }
});
