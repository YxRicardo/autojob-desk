import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { buildCommand } from "../ui/agent.mjs";
import { createApp } from "../ui/server.mjs";
import { CliUpdater } from "../ui/updater.mjs";
import { seedApplicationFixtures } from "./application-fixtures.mjs";

// The CLIs here are tiny local scripts; no real Claude Code or Codex is ever updated.
const PORT = 4210;
const base = `http://127.0.0.1:${PORT}`;
const root = resolve("runs", `.agent-update-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
seedApplicationFixtures(root);

const script = join(root, "fake-cli.mjs");
writeFileSync(script, `
import { readFileSync, writeFileSync } from "node:fs";
const [file, ...args] = process.argv.slice(2);
const state = JSON.parse(readFileSync(file, "utf8"));
const upgrade = () => { state.version = state.next; writeFileSync(file, JSON.stringify(state)); console.log("updated"); process.exit(0); };
if (args[0] === "--version") { console.log("fake-cli " + state.version); process.exit(0); }
if (args[0] === "update") {
  console.log("checking for updates...");
  if (state.mode === "fail") { console.error("network unreachable"); process.exit(3); }
  if (state.mode === "undetected") { console.error("Error: Could not detect the Codex installation method. Please update manually: https://developers.openai.com/codex/cli/"); process.exit(1); }
  if (state.mode === "hang") setInterval(() => {}, 1000);
  else if (state.mode === "slow") setTimeout(upgrade, 700);
  else if (state.mode === "upgrade") upgrade();
  else { console.log("already up to date"); process.exit(0); }
} else process.exit(2);
`);

const states = {};
function install(agent, state) {
  const file = join(root, `${agent}.json`);
  writeFileSync(file, JSON.stringify(state));
  states[agent] = file;
}
const command = (agent, args) => (states[agent]
  ? { executable: `fake-${agent}`, file: process.execPath, args: [script, states[agent], ...args], verbatim: false }
  : undefined);
const version = (agent) => JSON.parse(readFileSync(states[agent], "utf8")).version;
const names = { claude: "Claude Code", codex: "Codex" };

const app = createApp({ root, port: PORT, applicationLaunch: async () => {}, agentCommand: command });
await new Promise((done) => (app.server.listening ? done() : app.server.once("listening", done)));
test.after(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

test("each CLI is updated with its own update command and the new version is reported", async () => {
  install("claude", { version: "1.0.0", next: "1.1.0", mode: "upgrade" });
  install("codex", { version: "2.0.0", next: "2.0.0", mode: "current" });
  const lines = [];
  const updater = new CliUpdater({ command, names, log: (text, kind) => lines.push([kind, text]) });
  const { status, results } = await updater.run(["claude", "codex"]);
  assert.equal(status, "done");
  assert.deepEqual(results.map(({ agent, status, before, after }) => ({ agent, status, before, after })), [
    { agent: "claude", status: "updated", before: "1.0.0", after: "1.1.0" },
    { agent: "codex", status: "unchanged", before: "2.0.0", after: "2.0.0" },
  ]);
  assert.equal(version("claude"), "1.1.0");
  assert.match(results[1].output, /already up to date/);
  assert.ok(lines.some(([kind, text]) => kind === "output" && text.includes("checking for updates")));
});

test("a failing, missing or hanging CLI is reported without stopping the others", async () => {
  install("claude", { version: "1.0.0", next: "1.1.0", mode: "fail" });
  install("codex", { version: "2.0.0", next: "2.1.0", mode: "hang" });
  const updater = new CliUpdater({ command, names, timeoutMs: 800 });
  const { results } = await updater.run(["claude", "codex"]);
  assert.equal(results[0].status, "failed");
  assert.equal(results[0].exitCode, 3);
  assert.match(results[0].output, /network unreachable/);
  assert.equal(results[1].status, "failed");
  assert.match(results[1].output, /已终止/);
  assert.equal(version("codex"), "2.0.0");

  delete states.claude;
  const missing = await new CliUpdater({ command, names }).run(["claude"]);
  assert.equal(missing.results[0].status, "missing");
});

test("a copy that cannot update itself is reported as manual, naming who manages it", async () => {
  install("codex", { version: "0.157.1", next: "0.158.0", mode: "undetected" });
  const at = (executable) => (agent, args) => ({ ...command(agent, args), executable });
  const managed = await new CliUpdater({ command: at("C:\\Users\\someone\\.jobpilot\\codex.exe"), names }).run(["codex"]);
  assert.equal(managed.results[0].status, "manual");
  assert.equal(managed.results[0].after, "0.157.1");
  assert.match(managed.results[0].hint, /JobPilot/);
  assert.match(managed.results[0].hint, /\.jobpilot/);
  const other = await new CliUpdater({ command: at("C:\\tools\\codex.exe"), names }).run(["codex"]);
  assert.equal(other.results[0].status, "manual");
  assert.doesNotMatch(other.results[0].hint, /JobPilot/);
  // An ordinary non-zero exit with other output is still a failure.
  install("codex", { version: "0.157.1", next: "0.158.0", mode: "fail" });
  assert.equal((await new CliUpdater({ command, names }).run(["codex"])).results[0].status, "failed");
});

test("the project's own Codex is updated through npm in this folder; other CLIs use their own update", { skip: !existsSync(resolve("node_modules", "@openai", "codex")) }, () => {
  const version = buildCommand("codex", ["--version"]);
  assert.match(version.executable, /node_modules[\\/]\.bin[\\/]codex/i);
  assert.ok(version.args.join(" ").includes("--version"));
  const update = buildCommand("codex", ["update"]);
  assert.match(update.executable, /npm(\.cmd)?$/i);
  assert.equal(update.cwd, resolve("."));
  assert.match(update.args.join(" "), /install .*@openai\/codex@latest .*--save-exact/);
  // Claude keeps its own update command and is not run inside this folder.
  const claude = buildCommand("claude", ["update"]);
  if (claude) {
    assert.equal(claude.cwd, undefined);
    assert.doesNotMatch(claude.args.join(" "), /@openai\/codex@latest/);
  }
});

test("the API updates in the background and blocks new sessions and searches meanwhile", async () => {
  install("claude", { version: "1.0.0", next: "1.2.0", mode: "slow" });
  install("codex", { version: "2.0.0", next: "2.0.0", mode: "current" });
  const call = (path, method = "GET", body) => fetch(`${base}${path}`, {
    method, headers: { origin: base, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  });
  const runsBefore = readdirSync(join(root, "runs")).length;

  const started = await call("/api/agents/update", "POST", {});
  assert.equal(started.status, 200);
  assert.equal((await started.json()).status, "running");
  assert.equal((await call("/api/agents/update", "POST", {})).status, 409);
  assert.equal((await call("/api/session/start", "POST", { agent: "claude" })).status, 409);
  assert.equal((await call("/api/search", "POST", { agent: "claude", query: "fictional", board: "localhost", maxJobs: 1 })).status, 409);
  assert.equal(readdirSync(join(root, "runs")).length, runsBefore);
  assert.equal((await (await call("/api/state")).json()).update.status, "running");

  let view;
  for (let attempt = 0; attempt < 100; attempt++) {
    view = await (await call("/api/agents/update")).json();
    if (view.status === "done") break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(view.status, "done");
  assert.deepEqual(view.results.map(({ agent, status, after }) => [agent, status, after]), [["claude", "updated", "1.2.0"], ["codex", "unchanged", "2.0.0"]]);
});

test("updating is refused while a search workflow is active or when nothing is installed", async () => {
  const call = (body) => fetch(`${base}/api/agents/update`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
  app.workflow.active = { runId: "mock-search", status: "running" };
  assert.equal((await call({})).status, 409);
  app.workflow.active = null;
  assert.equal((await call({ agents: ["nobody"] })).status, 400);
  delete states.claude;
  delete states.codex;
  assert.equal((await call({})).status, 400);
});
