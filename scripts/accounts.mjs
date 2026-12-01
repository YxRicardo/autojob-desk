// The agent's side of website logins and the mailbox. Every command asks this project's own UI server on 127.0.0.1,
// authenticated by the session token the server gave this agent session; the store and Gmail tokens stay in the server.
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asciiSafe } from "./applications.mjs";

const USAGE = `Usage:
  node scripts/accounts.mjs resolve <site>
  node scripts/accounts.mjs register <site> [--email <address>] [--length <8-64>] [--no-symbols]
  node scripts/accounts.mjs reset <site> [--length <8-64>] [--no-symbols]
  node scripts/accounts.mjs code <site> [<company or second site>...] [--minutes <n>] [--wait <seconds>]`;
const POLL_MS = 5000;

export function parseArguments(argv) {
  const [action, ...rest] = argv;
  const options = { action, hints: [] };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => {
      const next = rest[++i];
      if (next === undefined) throw new Error(`${arg} 后面缺少值。\n${USAGE}`);
      return next;
    };
    if (arg === "--email") options.email = value();
    else if (arg === "--length") options.length = Number(value());
    else if (arg === "--no-symbols") options.symbols = false;
    else if (arg === "--minutes") options.minutes = Number(value());
    else if (arg === "--wait") options.wait = Number(value());
    else if (arg.startsWith("--")) throw new Error(`未知参数 ${arg}。\n${USAGE}`);
    else options.hints.push(arg);
  }
  if (!["resolve", "register", "reset", "code"].includes(action) || !options.hints.length) throw new Error(USAGE);
  if (action !== "code" && options.hints.length !== 1) throw new Error(USAGE);
  return options;
}

export function askServer(payload, env = process.env) {
  const port = Number(env.AUTO_JOB_UI_PORT);
  const token = env.AUTO_JOB_SESSION_TOKEN;
  if (!Number.isInteger(port) || port <= 0 || !token) {
    return Promise.reject(new Error("没有收到 Auto_Job 界面的会话令牌（AUTO_JOB_SESSION_TOKEN / AUTO_JOB_UI_PORT）。只有界面启动的 Agent 会话能使用账号和邮箱；请用 shell 命令运行，不要换用 node_repl 等其他工具。"));
  }
  const body = JSON.stringify({ ...payload, token });
  return new Promise((done, fail) => {
    const request = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/api/internal/accounts", timeout: 60000,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        let reply = null;
        try { reply = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Reported below. */ }
        if (response.statusCode === 200 && reply) done(reply);
        else fail(new Error(reply?.error ?? `界面服务拒绝了请求（HTTP ${response.statusCode}）。`));
      });
    });
    request.on("timeout", () => request.destroy(new Error("连接 Auto_Job 界面服务超时。")));
    request.on("error", error => fail(new Error(`无法连接 Auto_Job 界面服务（${error.message}）。`)));
    request.end(body);
  });
}

const sleep = (ms) => new Promise(done => setTimeout(done, ms));

/** `code` keeps asking until a matching mail with a code or link arrives, or the wait runs out. */
export async function runAccounts(argv, env = process.env, { pollMs = POLL_MS } = {}) {
  const options = parseArguments(argv);
  const { action, hints, wait = action === "code" ? 90 : 0, ...rest } = options;
  const site = hints[0];
  if (action !== "code") return askServer({ action, site, ...rest }, env);
  if (!Number.isFinite(wait) || wait < 0 || wait > 600) throw new Error("--wait 必须在 0 到 600 秒之间。");
  const deadline = Date.now() + wait * 1000;
  for (;;) {
    const reply = await askServer({ action, hints, minutes: rest.minutes }, env);
    const useful = reply.messages?.some(message => message.codes.length || message.links.length);
    if (useful || Date.now() + pollMs > deadline) return reply;
    await sleep(pollMs);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(asciiSafe(JSON.stringify(await runAccounts(process.argv.slice(2)), null, 2)));
  } catch (error) { console.error(asciiSafe(error.message)); process.exitCode = 1; }
}
