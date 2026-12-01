// Starting the UI when its port is already taken: tell a current copy from a stale one, and replace the stale one.
// A server loads its modules once, so a copy started before an edit keeps running the old code, often with no window
// to close (a background launch, or a window that was closed while the process lived on).
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Short hash of the server-side modules, which is what a running server cannot pick up without a restart. */
export function codeFingerprint(codeRoot) {
  const hash = createHash("sha256");
  for (const dir of ["ui", "scripts"]) {
    const folder = join(codeRoot, dir);
    for (const name of readdirSync(folder).filter((file) => file.endsWith(".mjs")).sort()) {
      hash.update(`${dir}/${name}\0`).update(readFileSync(join(folder, name)));
    }
  }
  return hash.digest("hex").slice(0, 12);
}

/** /api/state of whatever answers on the port, or null when it is not an Auto_Job server. */
export function fetchRunningState(port) {
  return new Promise((done) => {
    const request = httpGet({ host: "127.0.0.1", port, path: "/api/state", timeout: 3000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        try {
          const state = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          done(state?.agentNames ? state : null);
        } catch {
          done(null);
        }
      });
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => done(null));
  });
}

/** Process id and command line of whatever listens on the port (Windows), or null. */
export async function portOwner(port) {
  if (process.platform !== "win32") return null;
  const script =
    `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
    "if ($c) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess); ([string]$c.OwningProcess) + '|' + $p.CommandLine }";
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 20000,
    });
    const [pid, ...rest] = stdout.trim().split("|");
    return pid ? { pid: Number(pid), commandLine: rest.join("|") } : null;
  } catch {
    return null;
  }
}

/** Ends a process and everything it started; resolves once taskkill is done or has taken too long. */
export function killProcessTree(pid) {
  return new Promise((done) => {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(done, 5000);
    const finish = () => {
      clearTimeout(timer);
      done();
    };
    killer.once("close", finish);
    killer.once("error", finish);
  });
}

export async function confirm(question) {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y/i.test((await lines.question(question)).trim());
  } finally {
    lines.close();
  }
}

/**
 * Called when the port is busy. Prints what it found and returns what the caller should do:
 *   "reused"  a current copy is already running: just open its page,
 *   "busy"    a stale copy is still working and nobody could be asked (a background launch): open its page so the
 *             person can quit it from there, then start again,
 *   "retry"   a stale copy was stopped: listen again,
 *   "blocked" nothing was changed: give up and leave the message on screen.
 */
export async function resolvePortConflict({ port, codeVersion }) {
  console.log(`端口 ${port} 已被占用，正在检查占用它的程序……`);
  const running = await fetchRunningState(port);
  if (!running) {
    console.log(`占用端口 ${port} 的不是 Auto_Job 界面。请关闭那个程序，或设置环境变量 AUTO_JOB_PORT 换一个端口。`);
    return "blocked";
  }
  if (running.codeVersion === codeVersion) {
    console.log("Auto_Job 界面已经在运行，代码是最新的。");
    return "reused";
  }

  const owner = await portOwner(port);
  if (!owner || !/server\.mjs/i.test(owner.commandLine)) {
    console.log("已有一个旧版本的 Auto_Job 界面在运行，但找不到它的进程，无法自动替换。请在任务管理器里结束 node.exe 后重试。");
    return "blocked";
  }
  console.log(`发现旧版本的 Auto_Job 界面仍在运行（进程 ${owner.pid}）：它加载的是旧代码，也没有窗口可以关闭。`);
  console.log(`命令行：${owner.commandLine}`);
  if (running.session?.running) {
    if (!process.stdin.isTTY) {
      console.log("它还开着一个 Agent 会话，所以没有自动停止。请在已打开的网页里点右上角「退出」（旧版本没有这个按钮时，运行「stop.cmd」），再重新启动。");
      return "busy";
    }
    if (!(await confirm("它还开着一个 Agent 会话。停止它并用新代码重新启动吗？(Y/N) "))) {
      console.log("已取消，没有改动任何东西。");
      return "blocked";
    }
  }

  console.log("正在停止旧界面……");
  await killProcessTree(owner.pid);
  for (let waited = 0; waited < 5000 && (await fetchRunningState(port)); waited += 250) {
    await sleep(250);
  }
  return "retry";
}
