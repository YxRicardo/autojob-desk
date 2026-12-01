// Updates the agent CLIs that are already installed, in place, by running each one's own `update` command.
import { spawn } from "node:child_process";

const VERSION = /\d+\.\d+\.\d+[\w.+-]*/;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
const OUTPUT_LIMIT = 4000;

/** Runs a command without a terminal and captures its output. A process that hangs is killed after timeoutMs. */
export function runCommand(command, { timeoutMs, onData = () => {} }) {
  let child;
  let timer;
  const kill = () => {
    if (!child?.pid) return;
    if (process.platform === "win32") {
      // The shim or installer may have children of its own.
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
    } else {
      child.kill("SIGKILL");
    }
  };
  const done = new Promise((finish) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    const settle = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish({ code, output, timedOut });
    };
    try {
      child = spawn(command.file, command.args, {
        cwd: command.cwd,
        windowsHide: true,
        windowsVerbatimArguments: command.verbatim,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
    } catch (error) {
      output = error.message;
      settle(null);
      return;
    }
    const collect = (chunk) => {
      const text = chunk.toString("utf8");
      output += text;
      onData(text);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      output += error.message;
      settle(null);
    });
    child.on("close", (code) => settle(code));
    timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
  });
  return { done, kill };
}

// Codex only updates itself when it was installed by npm, bun, Homebrew or its own installer.
const SELF_UPDATE_UNSUPPORTED = /could not detect the codex installation method/i;

function manualUpdateHint(name, executable) {
  const owner = /[\\/]\.jobpilot[\\/]/i.test(executable) ? "它由 JobPilot 管理，请在 JobPilot 里更新" : "它不是通过 npm、Homebrew 或官方安装脚本安装的，请用安装它的方式更新";
  return `${name} 无法自我更新（${executable}）。${owner}；也可以按 https://developers.openai.com/codex/cli/ 手动更新。`;
}

function tail(text) {
  const clean = text.replace(ANSI, "").replace(/\r/g, "").trim();
  return clean.length > OUTPUT_LIMIT ? `…${clean.slice(-OUTPUT_LIMIT)}` : clean;
}

export class CliUpdater {
  /**
   * command(agent, args) -> { executable, file, args, verbatim } for the installed CLI, or undefined when it is missing.
   * log(text, kind) receives progress lines ("info") and the CLI's own output ("output").
   */
  constructor({ command, names, log = () => {}, timeoutMs = 5 * 60_000, versionTimeoutMs = 20_000 }) {
    this.command = command;
    this.names = names;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.versionTimeoutMs = versionTimeoutMs;
    this.state = { status: "idle", startedAt: null, finishedAt: null, results: [] };
    this.current = null;
    this.stopped = false;
  }

  get running() {
    return this.state.status === "running";
  }

  view() {
    return { ...this.state, results: this.state.results.map((result) => ({ ...result })) };
  }

  async versionOf(agent) {
    const command = this.command(agent, ["--version"]);
    if (!command) return { version: null, executable: null };
    const { code, output } = await runCommand(command, { timeoutMs: this.versionTimeoutMs }).done;
    return { version: code === 0 ? output.match(VERSION)?.[0] ?? null : null, executable: command.executable };
  }

  /** Updates each agent in turn; one failing never stops the next. The state is visible through view() as it goes. */
  async run(agents) {
    if (this.running) throw new Error("正在更新，请稍候。");
    this.state = {
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      results: agents.map((agent) => ({ agent, status: "pending", before: null, after: null, path: null, pathAfter: null, exitCode: null, output: "", hint: "" })),
    };
    try {
      for (const result of this.state.results) {
        if (this.stopped) break;
        try {
          await this.updateOne(result);
        } catch (error) {
          Object.assign(result, { status: "failed", output: tail(`${result.output}\n${error.message}`) });
        }
      }
    } finally {
      this.state.status = "done";
      this.state.finishedAt = new Date().toISOString();
      this.current = null;
    }
    return this.view();
  }

  async updateOne(result) {
    const name = this.names[result.agent] ?? result.agent;
    const before = await this.versionOf(result.agent);
    if (!before.executable) {
      result.status = "missing";
      this.log(`[${name} 未安装，已跳过]`, "info");
      return;
    }
    Object.assign(result, { status: "updating", before: before.version, path: before.executable });
    this.log(`[更新 ${name}：${before.executable}，当前版本 ${before.version ?? "未知"}]`, "info");

    const command = this.command(result.agent, ["update"]);
    if (!command) {
      result.status = "failed";
      result.output = "找不到执行更新所需的程序（npm）。请确认已安装 Node.js。";
      this.log(`[${name} 更新失败：${result.output}]`, "info");
      return;
    }
    const running = runCommand(command, { timeoutMs: this.timeoutMs, onData: (text) => this.log(text, "output") });
    this.current = running;
    const { code, output, timedOut } = await running.done;
    result.exitCode = code;
    result.output = tail(timedOut ? `${output}\n更新超过 ${Math.round(this.timeoutMs / 60000)} 分钟没有结束，已终止。` : output);

    // Look the program up again: the update may have installed a newer copy somewhere else.
    const after = await this.versionOf(result.agent);
    Object.assign(result, { after: after.version, pathAfter: after.executable });
    if (!timedOut && code !== 0 && SELF_UPDATE_UNSUPPORTED.test(output)) {
      // Not a failure of the update itself: this copy was put here by something else, which has to update it.
      result.status = "manual";
      result.hint = manualUpdateHint(name, before.executable);
      this.log(`[${name} 需要手动更新：${result.hint}]`, "info");
    } else if (timedOut || code !== 0) {
      result.status = "failed";
      this.log(`[${name} 更新失败（${timedOut ? "超时" : `退出代码 ${code}`}）]`, "info");
    } else if (before.version && after.version && before.version !== after.version) {
      result.status = "updated";
      this.log(`[${name} 已更新：${before.version} → ${after.version}]`, "info");
    } else {
      result.status = "unchanged";
      this.log(`[${name} 版本未变化：${after.version ?? "未知"}]`, "info");
    }
  }

  /** Stops the update that is running, for shutdown. */
  cancel() {
    this.stopped = true;
    this.current?.kill();
  }
}
