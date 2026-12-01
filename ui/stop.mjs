// Stops a running Auto_Job UI (the stop.cmd launcher). It asks the server to quit through its own API, which ends the
// Agent session first, and only force-ends the process when the server does not answer that, such as a copy that is
// older than the quit button.
import { confirm, fetchRunningState, killProcessTree, portOwner } from "./instance.mjs";

const PORT = Number(process.env.AUTO_JOB_PORT) || 4200;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitUntilGone(milliseconds) {
  for (let waited = 0; waited < milliseconds; waited += 250) {
    if (!(await fetchRunningState(PORT))) return true;
    await sleep(250);
  }
  return false;
}

async function askToQuit() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/quit`, {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${PORT}` },
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function forceStop() {
  const owner = await portOwner(PORT);
  if (!owner || !/server\.mjs/i.test(owner.commandLine)) return false;
  await killProcessTree(owner.pid);
  return waitUntilGone(5000);
}

const running = await fetchRunningState(PORT);
if (!running) {
  console.log(`端口 ${PORT} 上没有运行中的 Auto_Job 界面。`);
  process.exit(0);
}
if (running.session?.running) {
  console.log("Agent 会话仍在运行，停止界面会同时结束它。");
  if (process.stdin.isTTY && !(await confirm("仍要停止吗？(Y/N) "))) {
    console.log("已取消，没有改动任何东西。");
    process.exit(1);
  }
}

console.log("正在停止 Auto_Job 界面……");
const stopped = ((await askToQuit()) && (await waitUntilGone(10000))) || (await forceStop());
if (stopped) {
  console.log("已停止。");
  process.exit(0);
}
console.log(`没能停止端口 ${PORT} 上的程序。请在任务管理器里结束 node.exe 后重试。`);
process.exit(1);
