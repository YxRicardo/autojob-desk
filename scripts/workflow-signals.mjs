// Files, not terminal output, signal completion between independent agent sessions.
import { writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export function publishWorkflowSignal(dir, kind, state, env = process.env) {
  const phase = kind === "handoff" ? "initial" : "screening";
  const token = env.AUTO_JOB_WORKFLOW_ID;
  if (!token || env.AUTO_JOB_PHASE !== phase) return false;
  const path = join(dir, kind === "handoff" ? "screening-handoff.json" : "workflow-finished.json");
  const signal = { version: 1, token, phase, initialHash: state.initialHash, status: state.status, createdAt: new Date().toISOString() };
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(signal, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
  return true;
}
