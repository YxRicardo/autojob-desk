// Coordinates a fresh CLI process for each stage, with a durable handoff tied to one run.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { validateInitialSnapshot } from "../scripts/screening.mjs";

function read(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); }
  catch { return null; }
}

export class WorkflowController {
  constructor({ root, launch, stop, notify = () => {} }) {
    this.root = root;
    this.launch = launch;
    this.stop = stop;
    this.notify = notify;
    this.active = null;
    this.busy = false;
  }

  save(flow) {
    flow.updatedAt = new Date().toISOString();
    writeFileSync(join(this.root, "runs", flow.runId, "workflow.json"), `${JSON.stringify(flow, null, 2)}\n`, "utf8");
  }

  cancel() {
    const flow = this.active;
    if (flow && ["running", "switching"].includes(flow.status)) {
      flow.status = "cancelled";
      this.save(flow);
    }
  }

  async start(runId, agent, prompt, locale) {
    this.cancel();
    const flow = { version: 1, token: randomUUID(), runId, agent, locale, phase: "initial", status: "running", startedAt: new Date().toISOString() };
    this.active = flow;
    this.save(flow);
    try {
      const launched = await this.launch(agent, prompt, { workflow: flow, phase: "initial" });
      if (launched === false) return "cancelled";
    } catch (error) {
      flow.status = "failed";
      flow.error = error.message;
      this.save(flow);
      throw error;
    }
    return "started";
  }

  signal(flow, kind) {
    const path = join(this.root, "runs", flow.runId, kind === "handoff" ? "screening-handoff.json" : "workflow-finished.json");
    const value = read(path);
    if (!value || value.token !== flow.token || value.phase !== flow.phase) return null;
    const snapshot = validateInitialSnapshot(join(this.root, "runs", flow.runId));
    if (value.initialHash !== snapshot.state.initialHash) throw new Error("交接文件与已保存的初次结果不一致。");
    return { value, snapshot };
  }

  /** The status a screening session that exported its results leaves this flow in, or null while it has not. */
  finishedStatus(flow) {
    const signal = this.signal(flow, "finished");
    if (!signal || !["complete", "not_needed", "no_reference"].includes(signal.snapshot.state.status)) return null;
    if (!existsSync(join(this.root, "runs", flow.runId, "results.json"))) return null;
    return signal.snapshot.state.status === "no_reference" ? "needs_reference" : "complete";
  }

  /**
   * A search still marked running or switching lost its session when the server before this one stopped without
   * quitting (a crash, a reboot, a forced stop), and nothing will hand it over any more. It is marked as stopped, so the
   * page says so and a finished screening can still be applied to; one whose screening had already exported is complete.
   */
  recover() {
    const dir = join(this.root, "runs");
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const flow = read(join(dir, entry.name, "workflow.json"));
      if (flow?.runId !== entry.name || !["running", "switching"].includes(flow.status)) continue;
      let finished = null;
      try { if (flow.phase === "screening") finished = this.finishedStatus(flow); } catch { /* Marked as stopped below. */ }
      if (finished) flow.status = finished;
      else {
        const stage = flow.status === "switching" ? "切换二筛会话时" : flow.phase === "initial" ? "初次匹配完成前" : "二次筛选完成前";
        Object.assign(flow, { status: "failed", error: `界面服务在${stage}中断` });
      }
      this.save(flow);
    }
  }

  async tick() {
    const flow = this.active;
    if (this.busy || !flow || flow.status !== "running") return;
    this.busy = true;
    try {
      if (flow.phase === "initial") {
        if (!this.signal(flow, "handoff")) return;
        flow.status = "switching";
        this.save(flow);
        this.notify("初次匹配已保存，正在关闭旧会话并为二筛开启全新上下文。");
        await this.stop();
        // A stop, a manual new session, or a newer search must win over a pending handoff.
        if (this.active !== flow || flow.status !== "switching") return;
        flow.phase = "screening";
        flow.status = "running";
        this.save(flow);
        const prompt = `Complete ONLY reference-based second-stage screening for runs/${flow.runId}. Follow SCREEN.md. This is a new conversation: do not resume an earlier session, search the web, read the resume, or read first-stage reasoning. Run node scripts/jobs.mjs screen runs/${flow.runId}, read the listed references and screening-input.json, judge every candidate, and export. Write screening.json with your file-editing tool as UTF-8, never through a PowerShell pipe or redirect, which turns Chinese into "?". runDir: runs/${flow.runId}`;
        const launched = await this.launch(flow.agent, prompt, { workflow: flow, phase: "screening" });
        if (launched === false || this.active !== flow || flow.status !== "running") return;
        this.notify("已开启二筛新会话：只交接候选职位资料和参考文件，不继承第一轮对话。");
      } else {
        const status = this.finishedStatus(flow);
        if (!status) return;
        flow.status = status;
        this.save(flow);
        this.notify(flow.status === "complete" ? "二筛已完成，两轮结果已保存。" : "初次结果已保留；缺少参考文件，二筛尚未完成。");
      }
    } catch (error) {
      if (this.active === flow && !["cancelled", "complete", "needs_reference"].includes(flow.status)) {
        flow.status = "failed";
        flow.error = error.message;
        this.save(flow);
        this.notify(`流程停止：${error.message}。已保存的结果仍保留。`);
      }
    } finally {
      this.busy = false;
    }
  }

  async exited(flow, phase, exitCode) {
    if (this.active !== flow || flow.phase !== phase || flow.status !== "running") return;
    await this.tick();
    if (this.active === flow && flow.phase === phase && flow.status === "running" && !this.busy) {
      flow.status = "failed";
      flow.error = `${phase === "initial" ? "初次匹配" : "二次筛选"}会话在完成前退出（代码 ${exitCode}）`;
      this.save(flow);
      this.notify(flow.error);
    }
  }
}
