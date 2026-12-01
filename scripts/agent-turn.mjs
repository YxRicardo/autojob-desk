#!/usr/bin/env node
// Run by the agent CLI itself, never by the agent: Claude Code and Antigravity hooks and Codex's `notify` call it
// when the agent ends a turn or needs a permission answer. It tells the local UI server, which may then ask the user on
// Telegram. The report has a short timeout and never changes the outcome of a turn.
//
//   node scripts/agent-turn.mjs claude stop|notification <port> <token>      (hook input JSON on stdin)
//   node scripts/agent-turn.mjs codex turn <port> <token> <notify-json>
//   node scripts/agent-turn.mjs antigravity tool|stop                     (hook input JSON on stdin)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The text of the agent's final reply in a Claude Code transcript: the assistant rows after the last user row. */
export function lastAssistantText(jsonl) {
  const rows = String(jsonl ?? "").split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } });
  const texts = [];
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    // Tool results are user rows too: the reply after the last of them is the one the user is meant to read.
    if (row?.type === "user") break;
    if (row?.type !== "assistant") continue;
    const content = row.message?.content;
    const parts = typeof content === "string" ? [content] : (Array.isArray(content) ? content : []).filter(part => part?.type === "text").map(part => part.text);
    texts.unshift(...parts.filter(Boolean));
  }
  return texts.join("\n\n").trim();
}

/** What the UI server is told: { kind, text }, or null when the event is nothing the user needs to hear about. */
export function turnEvent(agent, event, input) {
  if (agent === "codex") {
    return input?.type === "agent-turn-complete" ? { kind: "stop", text: String(input["last-assistant-message"] ?? "") } : null;
  }
  if (agent === "antigravity") {
    return input?.fullyIdle && input.terminationReason === "model_stop" ? { kind: "stop", text: "" } : null;
  }
  if (event === "stop") {
    let text = typeof input?.last_assistant_message === "string" ? input.last_assistant_message : "";
    if (!text && input?.transcript_path) {
      try { text = lastAssistantText(readFileSync(input.transcript_path, "utf8")); } catch { /* Sent without the text. */ }
    }
    return { kind: "stop", text };
  }
  const message = String(input?.message ?? "");
  const type = String(input?.notification_type ?? "");
  if (type === "permission_prompt" || (!type && /permission/i.test(message))) return { kind: "permission", text: message };
  if (type === "idle_prompt" || (!type && /waiting for your input/i.test(message))) return { kind: "idle", text: message };
  return null;
}

export function antigravityToolDecision(input, session) {
  if (!session) return { decision: "allow" };
  const { name = "", args } = input?.toolCall ?? {};
  const lazyMcp = name === "call_mcp_tool";
  const eagerMcp = name.startsWith("mcp_");
  if (lazyMcp || eagerMcp) {
    const playwright = lazyMcp ? args?.ServerName === "playwright" && /^browser_/.test(args.ToolName)
      : name.startsWith("mcp_playwright_browser_");
    if (session === "browser" && playwright) return { decision: "allow" };
  } else if (!/^(?:browser(?:_|$)|search_web$|web_search$|read_url(?:_|$)|execute_url$|download_url$)/.test(name)) {
    return { decision: "allow" };
  }
  return { decision: "deny", reason: "Auto_Job only allows its Playwright MCP in browser sessions. Screening uses local files only." };
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  const timer = setTimeout(() => process.stdin.destroy(), 2000);
  try { for await (const chunk of process.stdin) chunks.push(chunk); } catch { /* Whatever arrived is used. */ }
  clearTimeout(timer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv) {
  const [agent, event, portArg, tokenArg, payload] = argv;
  const antigravity = agent === "antigravity";
  const port = antigravity ? process.env.AUTO_JOB_AGY_PORT : portArg;
  const token = antigravity ? process.env.AUTO_JOB_AGY_NOTIFY_TOKEN : tokenArg;
  if (!antigravity && (!/^\d+$/.test(port ?? "") || !token)) return;
  let input = null;
  try { input = JSON.parse(agent === "codex" ? payload : await readStdin()); } catch { if (!antigravity) return; }
  if (antigravity) {
    const decision = event === "tool" ? antigravityToolDecision(input, process.env.AUTO_JOB_AGY_SESSION) : { decision: "stop" };
    process.stdout.write(JSON.stringify(decision));
    if (event !== "stop" || !/^\d+$/.test(port ?? "") || !token) return;
  }
  let turn = turnEvent(agent, event, input);
  if (!turn) return;
  if (turn.kind === "stop" && !turn.text && input?.transcript_path) {
    // The final reply can reach the transcript a moment after the hook starts.
    await new Promise(done => setTimeout(done, 500));
    turn = turnEvent(agent, event, input);
  }
  try {
    await fetch(`http://127.0.0.1:${port}/api/internal/agent-turn`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, ...turn }), signal: AbortSignal.timeout(3000) });
  } catch { /* The UI may be gone; the agent must go on regardless. */ }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "antigravity") {
    // Let stdout drain naturally so the CLI receives the hook's JSON decision.
    main(args).catch(() => {});
  } else {
    main(args).finally(() => process.exit(0));
  }
}
