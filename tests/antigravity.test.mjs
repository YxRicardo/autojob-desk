import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { availableAgents, buildCommand, buildLaunch } from "../ui/agent.mjs";
import { turnEvent } from "../scripts/agent-turn.mjs";

test("Antigravity uses agy and starts screening with a fresh prompt and its browser disabled", (t) => {
  const runs = resolve("runs");
  mkdirSync(runs, { recursive: true });
  const root = mkdtempSync(join(runs, ".antigravity-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "antigravity workspace");
  const bin = join(workspace, "agy", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(workspace, ".agents"));
  const configPath = join(workspace, ".agents", "mcp_config.json");
  const otherServer = { command: "unused-local-fixture.exe", disabled: true };
  writeFileSync(configPath, JSON.stringify({ mcpServers: { fixture: otherServer } }));
  const executable = join(bin, "agy.exe");
  writeFileSync(executable, "");
  const saved = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, PATHEXT: process.env.PATHEXT };
  try {
    process.env.PATH = process.platform === "win32" ? "" : bin;
    process.env.LOCALAPPDATA = workspace;
    process.env.PATHEXT = ".EXE";
    assert.equal(availableAgents().antigravity, true);
    assert.deepEqual(buildCommand("antigravity", ["update"]).args, ["update"]);
    const outputDir = join(workspace, "application", "browser");
    const handoverFile = join(workspace, "handover");
    const run = buildLaunch("antigravity", workspace, "Search fictitious jobs", { outputDir, handoverFile, uiPort: 4210 });
    assert.equal(run.file, executable);
    assert.deepEqual(run.args, ["--mode", "accept-edits", "--prompt-interactive", "Search fictitious jobs"]);
    const args = JSON.parse(run.env.AUTO_JOB_AGY_BROWSER_ARGS);
    assert.equal(args[args.indexOf("--output-dir") + 1], outputDir);
    assert.equal(args[args.indexOf("--handover-file") + 1], handoverFile);
    assert.match(args[args.indexOf("--blocked-origins") + 1], /localhost:4210/);
    const mcp = () => JSON.parse(readFileSync(configPath, "utf8")).mcpServers;
    assert.equal(mcp().playwright.disabled, false);
    const screen = buildLaunch("antigravity", workspace, "Read SCREEN.md", { browser: false });
    assert.deepEqual(screen.args, ["--mode", "accept-edits", "--prompt-interactive", "Read SCREEN.md"]);
    assert.equal(screen.env.AUTO_JOB_AGY_BROWSER_ARGS, "");
    assert.equal(mcp().playwright.disabled, true);
    assert.deepEqual(mcp().fixture, otherServer);
    const hooks = JSON.parse(readFileSync(join(workspace, ".agents", "hooks.json"), "utf8"));
    assert.match(hooks["auto-job"].Stop[0].command, /agent-turn\.mjs" antigravity stop$/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Antigravity hooks restrict web tools to the project's browser and report completed turns", () => {
  const toolDecision = (session, name, args) => {
    const result = spawnSync(process.execPath, [resolve("scripts", "agent-turn.mjs"), "antigravity", "tool"], {
      env: { ...process.env, AUTO_JOB_AGY_SESSION: session },
      input: JSON.stringify({ toolCall: { name, args } }), encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).decision;
  };
  const playwright = { ServerName: "playwright", ToolName: "browser_snapshot" };
  assert.equal(toolDecision("browser", "call_mcp_tool", playwright), "allow");
  assert.equal(toolDecision("browser", "mcp_playwright_browser_snapshot"), "allow");
  assert.equal(toolDecision("browser", "mcp_other_browser_snapshot"), "deny");
  assert.equal(toolDecision("browser", "browser_subagent"), "deny");
  assert.equal(toolDecision("screening", "call_mcp_tool", playwright), "deny");
  assert.equal(toolDecision("screening", "search_web"), "deny");
  assert.deepEqual(turnEvent("antigravity", "stop", { fullyIdle: true, terminationReason: "model_stop" }), { kind: "stop", text: "" });
  assert.equal(turnEvent("antigravity", "stop", { fullyIdle: false, terminationReason: "model_stop" }), null);
});
