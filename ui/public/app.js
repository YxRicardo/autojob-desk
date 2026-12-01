import { t, locale, setLocale, localizePage, displayText, setLanguageDetector } from "./i18n.js";
import { ENGLISH, englishTerminal } from "./language.js";
import { FitAddon } from "/vendor/addon-fit.mjs";
import { Terminal } from "/vendor/xterm.mjs";
import { detectAll } from "/vendor/tinyld.mjs";

setLanguageDetector(detectAll);

const $ = (selector) => document.querySelector(selector);
const RUNS_POLL_MS = 4000;
const CUSTOM_BOARD = "__custom__";

const state = {
  agent: load("agent", "codex"),
  agents: {},
  agentNames: {},
  boards: [],
  session: { running: false },
  runs: [],
  selectedRun: null,
  showSkipped: false,
  showExcluded: false,
  // Results ticked for exclusion in the run on screen, by job key; excludedJobs is the shared list of everything excluded so far.
  excludeRun: null,
  excludePick: new Set(),
  excludedJobs: [],
};

// ---- Helpers ----------------------------------------------------------------------------------

// Browser storage can be blocked or empty; it only remembers form choices, so failures are ignored.
function load(key, fallback) {
  try {
    const value = localStorage.getItem(`autojob.${key}`);
    return value === null ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(`autojob.${key}`, JSON.stringify(value));
  } catch {
    // Not critical.
  }
}

function showSelectedFile(input) {
  $(`#${input.id}Label`).textContent = displayText(input.files?.[0]?.name, locale, "File selected") ?? t("未选择文件");
}

for (const [inputId, buttonId] of [["resumeFile", "pickResumeFile"], ["referenceFile", "pickReferenceFile"]]) {
  const input = $(`#${inputId}`);
  $(`#${buttonId}`).addEventListener("click", () => input.click());
  input.addEventListener("change", () => showSelectedFile(input));
}

/** Builds an element; text always goes in as text, never HTML, since job data comes from the web. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : ["title", "placeholder", "aria-label", "alt"].includes(key) ? displayText(value) : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : displayText(String(child)));
  }
  return node;
}

let toastTimer;
function toast(message, kind = "info") {
  const node = $("#toast");
  node.textContent = displayText(message);
  node.className = `toast ${kind === "error" ? "error" : ""}`;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 4000);
}

async function api(path, { method = "GET", json, body, headers } = {}) {
  const response = await fetch(path, {
    method,
    headers: { "x-autojob-locale": locale, ...headers, ...(json === undefined ? {} : { "content-type": "application/json" }) },
    body: json === undefined ? body : JSON.stringify(json),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(t(data.error) ?? t("请求失败（{0}）", response.status));
  }
  return data;
}

/** Runs an async button action, disabling the button meanwhile and reporting errors. */
async function withButton(button, action) {
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function safeUrl(url) {
  return /^https?:\/\//i.test(url ?? "") ? url : null;
}

// ---- Tabs -------------------------------------------------------------------------------------

let runsTimer;
// A page in a hidden tab or a minimized window does not poll; it catches up as soon as it is shown again.
const whileShown = (refresh) => () => { if (!document.hidden) refresh(); };
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  const tab = document.querySelector(".tab.active")?.dataset.tab;
  if (tab === "results") refreshRuns();
  if (tab === "applications") refreshApplications();
});

function showTab(requested) {
  // A tab remembered from an older version may no longer exist.
  const name = document.querySelector(`#tab-${requested}`) ? requested : "search";
  for (const tab of document.querySelectorAll(".tab")) {
    tab.classList.toggle("active", tab.dataset.tab === name);
  }
  for (const panel of document.querySelectorAll(".panel")) {
    panel.hidden = panel.id !== `tab-${name}`;
  }
  clearInterval(runsTimer);
  clearInterval(applicationsTimer);
  if (name === "results") {
    refreshRuns();
    runsTimer = setInterval(whileShown(refreshRuns), RUNS_POLL_MS);
  }
  if (name === "profile") {
    loadReference();
    loadResumes();
    loadAccounts();
  }
  if (name === "applications") {
    refreshApplications();
    applicationsTimer = setInterval(whileShown(refreshApplications), RUNS_POLL_MS);
  }
  save("tab", name);
}

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => showTab(tab.dataset.tab));
}

// ---- Agent picker -----------------------------------------------------------------------------

function renderAgentPicker() {
  const installed = Object.keys(state.agents).filter((agent) => state.agents[agent]);
  if (!state.agents[state.agent] && installed.length > 0) {
    state.agent = installed[0];
  }
  for (const button of document.querySelectorAll(".agent-option")) {
    const agent = button.dataset.agent;
    button.disabled = !state.agents[agent];
    button.title = state.agents[agent] ? "" : t("没有安装，或不在 PATH 中");
    button.classList.toggle("active", agent === state.agent);
    button.setAttribute("aria-checked", String(agent === state.agent));
  }
}

for (const button of document.querySelectorAll(".agent-option")) {
  button.addEventListener("click", () => {
    state.agent = button.dataset.agent;
    save("agent", state.agent);
    renderAgentPicker();
  });
}

/** Starting a different agent replaces the running session, so ask first. */
function confirmAgentSwitch() {
  const { session } = state;
  if (!session.running || session.agent === state.agent) return true;
  return confirm(
    t("正在运行的 {0} 会话会被关闭，改用 {1}。继续吗？", state.agentNames[session.agent], state.agentNames[state.agent]),
  );
}

function requireInstalledAgent() {
  if (state.agents[state.agent]) return true;
  toast(t("请先在右上角选择一个已安装的 Agent。"), "error");
  return false;
}

// ---- Terminal ---------------------------------------------------------------------------------

const term = new Terminal({
  fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei Mono", monospace',
  fontSize: 13,
  cursorBlink: true,
  scrollback: 5000,
  theme: { background: "#0f1117", foreground: "#c9d1e0", cursor: "#c9d1e0", selectionBackground: "#33415c" },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open($("#terminal"));

term.attachCustomKeyEventHandler((event) => {
  if (event.type !== "keydown" || !event.ctrlKey) return true;
  const key = event.key.toLowerCase();
  // Ctrl+C copies when text is selected; otherwise it reaches the agent as an interrupt.
  if (key === "c" && term.hasSelection()) {
    navigator.clipboard?.writeText(term.getSelection());
    term.clearSelection();
    return false;
  }
  // Let the browser fire its paste event, which xterm turns into input.
  if (key === "v") return false;
  return true;
});

let socket;
let terminalBacklog = "";
let pendingOutput = "";
let outputTimer;

function writeTerminal(data) {
  term.write(locale === ENGLISH ? englishTerminal(data, detectAll, text => displayText(text, ENGLISH, "Non-English output hidden")) : data);
}

function clearPendingOutput() {
  clearTimeout(outputTimer);
  outputTimer = undefined;
  pendingOutput = "";
}

function receiveTerminalOutput(data) {
  if (locale !== ENGLISH) return term.write(data);
  // A terminal update can split a model's sentence across several writes.
  pendingOutput += data;
  outputTimer ??= setTimeout(() => {
    const data = pendingOutput;
    clearPendingOutput();
    writeTerminal(data);
  }, 70);
}

function redrawTerminal() {
  clearPendingOutput();
  term.reset();
  if (terminalBacklog) writeTerminal(terminalBacklog);
  else if (!state.session.running) writeIdleHint();
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function sendResize() {
  send({ type: "resize", cols: term.cols, rows: term.rows });
}

function fitTerminal() {
  if ($("#terminalPanel").classList.contains("collapsed")) return;
  try {
    fit.fit();
  } catch {
    // Not laid out yet.
  }
}

function writeIdleHint() {
  term.write(t("\x1b[90mAgent 未运行。点上方「新会话」启动，或在左侧点「开始搜索」。\x1b[0m\r\n"));
}

let quitting = false;

function connect() {
  socket = new WebSocket(`ws://${location.host}/ws`);
  socket.addEventListener("open", () => {
    fitTerminal();
    sendResize();
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "hello") {
      terminalBacklog = message.backlog ?? "";
      setSession(message.session);
      redrawTerminal();
    } else if (message.type === "reset") {
      terminalBacklog = "";
      clearPendingOutput();
      term.reset();
    } else if (message.type === "output") {
      terminalBacklog = (terminalBacklog + message.data).slice(-256 * 1024);
      receiveTerminalOutput(message.data);
    } else if (message.type === "session") {
      setSession(message.session);
    }
  });
  socket.addEventListener("close", () => {
    // After 退出 the server is gone on purpose; reconnecting would only wait for something that never comes back.
    if (quitting) return;
    setSession({ running: false }, "与界面服务断开，正在重连…");
    setTimeout(connect, 1500);
  });
}

term.onData((data) => send({ type: "input", data }));
term.onResize(sendResize);
new ResizeObserver(fitTerminal).observe($("#terminal"));

let sessionStatusMessage;
function setSession(session, statusText) {
  state.session = session;
  sessionStatusMessage = statusText;
  const status = $("#sessionStatus");
  status.classList.toggle("running", session.running || session.transitioning);
  const phase = session.phase === "initial" ? t("初次匹配") : session.phase === "screening" ? t("二次筛选 · 新会话") : session.phase === "application" ? t("逐个投递") : t("运行中");
  status.lastChild.textContent = t(statusText) ?? (session.transitioning ? t("正在切换二筛新会话…") : session.running ? `${state.agentNames[session.agent] ?? session.agent} · ${phase}` : t("未运行"));
  $("#stopSession").disabled = !session.running && !session.transitioning;
  updateApplicationControls();
}

$("#newSession").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    const closing = state.session.phase === "application"
      ? t("当前正在投递：会关闭它的浏览器并暂停投递队列，已开始提交的职位会标为「提交结果待核实」。继续吗？")
      : t("当前会话会被关闭并重新开始。继续吗？");
    if (state.session.running && !confirm(closing)) return;
    await api("/api/session/start", { method: "POST", json: { agent: state.agent } });
    term.focus();
  }),
);

$("#stopSession").addEventListener("click", (event) =>
  withButton(event.currentTarget, () => api("/api/session/stop", { method: "POST" })),
);

function setCollapsed(collapsed) {
  $("#terminalPanel").classList.toggle("collapsed", collapsed);
  $("#togglePanel").textContent = collapsed ? t("展开终端") : t("收起");
  $("#togglePanel").title = collapsed ? t("展开终端") : t("收起终端");
  $("#splitter").hidden = collapsed;
  save("collapsed", collapsed);
  if (!collapsed) requestAnimationFrame(fitTerminal);
}

$("#togglePanel").addEventListener("click", () =>
  setCollapsed(!$("#terminalPanel").classList.contains("collapsed")),
);

function setTerminalWidth(width) {
  $("#terminalPanel").style.setProperty("--terminal-width", `${width}px`);
}

$("#splitter").addEventListener("pointerdown", (event) => {
  const splitter = event.currentTarget;
  splitter.setPointerCapture(event.pointerId);
  splitter.classList.add("dragging");
  const move = (moveEvent) => setTerminalWidth(Math.max(380, window.innerWidth - moveEvent.clientX));
  const stop = () => {
    splitter.classList.remove("dragging");
    splitter.removeEventListener("pointermove", move);
    save("terminalWidth", $("#terminalPanel").getBoundingClientRect().width);
  };
  splitter.addEventListener("pointermove", move);
  splitter.addEventListener("pointerup", stop, { once: true });
});

// ---- Search -----------------------------------------------------------------------------------

function renderBoards() {
  const select = $("#board");
  select.replaceChildren(
    ...state.boards.map((board) => el("option", { value: board.domain }, `${board.name}（${board.domain}）`)),
    el("option", { value: CUSTOM_BOARD }, t("其他网站（填写网址）")),
  );
  const saved = load("board", "linkedin.com");
  select.value = [...select.options].some((option) => option.value === saved) ? saved : select.options[0].value;
  $("#customBoard").value = load("customBoard", "");
  updateCustomBoard();
}

function updateCustomBoard() {
  const custom = $("#board").value === CUSTOM_BOARD;
  $("#customBoardField").hidden = !custom;
  $("#customBoard").required = custom;
}

$("#board").addEventListener("change", updateCustomBoard);

// Earlier searches, newest first, so a query can be reused instead of retyped. Kept in this browser only.
const QUERY_HISTORY_MAX = 50;
const savedQueries = load("queryHistory", []);
let queryHistory = Array.isArray(savedQueries) ? savedQueries.filter((text) => typeof text === "string" && text.trim()) : [];

// Same search ignoring spacing, and the "|" the server turns into "/" in a saved run's query.
function queryKey(text) {
  return text.replace(/\s+/g, " ").trim().replace(/\|/g, "/");
}

function mergeQueries(...lists) {
  const seen = new Set();
  return lists.flat().filter((text) => {
    const key = queryKey(text);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, QUERY_HISTORY_MAX);
}

function setQueryHistory(list) {
  queryHistory = list;
  save("queryHistory", queryHistory);
  renderQueryHistory();
}

function setQueryHistoryOpen(open) {
  $("#queryHistory").hidden = !open;
  $("#queryHistoryToggle").setAttribute("aria-expanded", String(open));
}

function renderQueryHistory() {
  $("#queryHistoryToggle").hidden = queryHistory.length === 0;
  $("#queryHistoryToggle").textContent = t("历史搜索（{0}）", queryHistory.length);
  if (!queryHistory.length) setQueryHistoryOpen(false);
  $("#queryHistoryList").replaceChildren(
    ...queryHistory.map((text) =>
      el(
        "li",
        {},
        el(
          "button",
          {
            type: "button",
            class: "history-item",
            title: text,
            onclick: () => {
              $("#query").value = text;
              setQueryHistoryOpen(false);
              $("#query").focus();
            },
          },
          text,
        ),
        el(
          "button",
          {
            type: "button",
            class: "history-remove",
            title: t("从历史中删除"),
            "aria-label": t("从历史中删除这条搜索"),
            onclick: () => setQueryHistory(queryHistory.filter((old) => old !== text)),
          },
          "×",
        ),
      ),
    ),
  );
}

$("#queryHistoryToggle").addEventListener("click", () => setQueryHistoryOpen($("#queryHistory").hidden));

$("#clearQueryHistory").addEventListener("click", () => {
  if (!confirm(t("清空 {0} 条历史搜索？\n\n只清除这里的输入历史，「结果」页的搜索记录不受影响。", queryHistory.length))) return;
  setQueryHistory([]);
});

// Once, so searches made before this list existed are in it too; entries deleted later stay deleted.
async function importPastQueries() {
  if (load("queryHistoryImported", false)) return;
  try {
    const { runs } = await api("/api/runs");
    save("queryHistoryImported", true);
    setQueryHistory(mergeQueries(queryHistory, runs.map((run) => run.query || "")));
  } catch {
    // Try again the next time the page opens.
  }
}

$("#searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const custom = $("#board").value === CUSTOM_BOARD;
  const body = {
    agent: state.agent,
    query: $("#query").value.trim(),
    board: custom ? $("#customBoard").value.trim() : $("#board").value,
    maxJobs: Number($("#maxJobs").value || 0),
    companyApplicationLimit: Number($("#companyApplicationLimit").value || 0),
    companyScreeningLimit: $("#companyScreeningLimit").valueAsNumber,
    reevaluate: $("#reevaluate").checked,
  };
  if (!state.agents[state.agent]) {
    toast(t("请先在右上角选择一个已安装的 Agent。"), "error");
    return;
  }
  if (!confirmAgentSwitch()) return;

  withButton($("#searchButton"), async () => {
    const { runId, mode } = await api("/api/search", { method: "POST", json: body });
    save("query", body.query);
    setQueryHistory(mergeQueries([body.query], queryHistory));
    save("board", $("#board").value);
    save("customBoard", $("#customBoard").value);
    save("maxJobs", body.maxJobs);
    save("companyApplicationLimit", body.companyApplicationLimit);
    save("companyScreeningLimit", body.companyScreeningLimit);
    state.selectedRun = runId;
    toast(mode === "typed" ? t("已把搜索任务发给正在运行的 Agent。") : t("已启动 Agent，开始搜索。"));
    term.focus();
  });
});

// ---- Results ----------------------------------------------------------------------------------

const STATUS_TEXT = { done: "完成", screening: "二次筛选中", switching: "切换新会话", interrupted: "流程已停止", needs_reference: "待添加参考文件", collecting: "收集中", waiting: "等待开始" };
const PRIORITY_TEXT = { high: "高", medium: "中", low: "低", unavailable: "不可用" };
const APPLICATION_TEXT = { priority_apply: "优先投递", try_apply: "尝试投递", cannot_apply: "不可投递" };

async function refreshRuns() {
  try {
    const { runs } = await api("/api/runs");
    state.runs = runs;
    if (!runs.some((run) => run.id === state.selectedRun)) {
      state.selectedRun = runs[0]?.id ?? null;
    }
    renderRunList();
    await renderRunDetail();
    refreshExcluded();
  } catch (error) {
    toast(error.message, "error");
  }
}

function runBadgeText(run) {
  if (run.status === "waiting") return t(STATUS_TEXT.waiting);
  const count = t("{0} {1} 条", t(STATUS_TEXT[run.status]) ?? run.status, run.total);
  if (run.screening) return t("{0} · 二筛 {1}/{2}", count, run.screening.reviewedCount, run.screening.eligibleCount);
  return run.status === "done" ? t("{0} · 高 {1}", count, run.high) : count;
}

function renderRunList() {
  $("#runs").replaceChildren(
    ...state.runs.map((run) =>
      el(
        "li",
        {},
        el(
          "button",
          {
            class: `run-item ${run.id === state.selectedRun ? "active" : ""}`,
            title: run.query,
            onclick: () => {
              state.selectedRun = run.id;
              renderRunList();
              renderRunDetail();
            },
          },
          el("span", { class: "run-query" }, run.query || run.id),
          el("span", { class: "run-meta" }, `${run.board} · ${formatTime(run.createdAt)}`),
          el("span", { class: `badge ${run.status}` }, runBadgeText(run)),
        ),
      ),
    ),
  );
}

// The poll re-renders the table only when the run changed, so scrolling and selection survive.
let renderedRunKey = "";
let renderedRun;

async function renderRunDetail(force = false) {
  const container = $("#runDetail");
  const summary = state.runs.find((run) => run.id === state.selectedRun);
  if (!summary) {
    renderedRunKey = "";
    renderedRun = null;
    container.replaceChildren(el("p", { class: "empty" }, t("还没有搜索记录。到「搜索」页开始第一次搜索。")));
    return;
  }
  const key = `${summary.id}|${summary.status}|${summary.total}|${summary.updatedAt}|${state.showSkipped}|${state.showExcluded}`;
  if (key === renderedRunKey && !force) return;

  const run = await api(`/api/runs/${encodeURIComponent(summary.id)}`);
  if (state.selectedRun !== summary.id) return;
  renderedRunKey = key;
  renderedRun = run;
  renderRun(run);
}

function renderRun(run) {
  const container = $("#runDetail");
  const openDetails = new Set([...container.querySelectorAll("details[open][data-detail]")].map(detail => detail.dataset.detail));
  const openButton = (label, target, disabled) =>
    el(
      "button",
      {
        class: "ghost small",
        disabled,
        onclick: (event) =>
          withButton(event.currentTarget, () =>
            api(`/api/runs/${encodeURIComponent(run.id)}/open`, { method: "POST", json: { target } }),
          ),
      },
      label,
    );

  const rejudgeButton = el(
    "button",
    {
      class: "ghost small",
      disabled: run.jobs.length === 0,
      title: t("重新进行两轮匹配：先按最新简历判断全部职位，再用参考文件筛选初次为中或高的职位"),
      onclick: (event) => {
        if (!requireInstalledAgent() || !confirmAgentSwitch()) return;
        if (run.results && !confirm(t("重新进行两轮匹配？先按最新简历判断，再用参考文件二筛。之前的判断会被替换，并开启新的 Agent 会话。"))) return;
        withButton(event.currentTarget, async () => {
          await api(`/api/runs/${encodeURIComponent(run.id)}/rejudge`, {
            method: "POST",
            json: { agent: state.agent },
          });
          toast(t("已让 Agent 重新判断，进度在右侧终端里；完成后这里会自动更新。"));
          setCollapsed(false);
        });
      },
    },
    t("重新判断"),
  );

  const deleteButton = el(
    "button",
    {
      class: "ghost small danger",
      title: t("永久删除这次搜索保存的全部职位和匹配结果"),
      onclick: (event) => {
        const count = run.results?.length ?? run.jobs.length;
        if (!confirm(t("删除搜索记录「{0}」？\n\n将永久删除这次搜索保存的 {1} 个职位、两轮匹配结果和 CSV，无法恢复。已有的投递记录不受影响。", run.query || run.id, count))) return;
        withButton(event.currentTarget, async () => {
          await api(`/api/runs/${encodeURIComponent(run.id)}`, { method: "DELETE" });
          renderedRunKey = "";
          toast(t("已删除搜索记录。"));
          await refreshRuns();
        });
      },
    },
    t("删除"),
  );

  const header = el(
    "div",
    { class: "detail-header" },
    el(
      "div",
      {},
      el("h1", {}, run.query || run.id),
      el(
        "div",
        { class: "muted" },
        [run.board, state.agentNames[run.agent], formatTime(run.createdAt), run.companyApplicationLimit > 0 ? t("公司投递次数上限 n：{0}", run.companyApplicationLimit) : null].filter(Boolean).join(" · "),
      ),
    ),
    el(
      "div",
      { class: "detail-actions" },
      openButton(t("打开 CSV"), "csv", !run.results),
      openButton(t("打开文件夹"), "folder", false),
      rejudgeButton,
      deleteButton,
    ),
  );

  container.replaceChildren(header, ...resultsBody(run));
  for (const detail of container.querySelectorAll("details[data-detail]")) {
    detail.open = openDetails.has(detail.dataset.detail);
  }
}

function resultsBody(run) {
  if (run.results) {
    const skipped = run.results.filter((job) => job.skipReason).length;
    const excludedCount = run.results.filter((job) => job.excludedId).length;
    const visible = run.results.filter((job) => (state.showSkipped || !job.skipReason) && (state.showExcluded || !job.excludedId));
    const toggle = (label, shown, set) =>
      el(
        "label",
        { class: "filter" },
        el("input", {
          type: "checkbox",
          checked: shown,
          onchange: (event) => {
            set(event.currentTarget.checked);
            renderRunDetail();
          },
        }),
        label,
      );
    const filter = el(
      "div",
      { class: "filter-row" },
      toggle(t("显示已跳过的职位（{0}）", skipped), state.showSkipped, (value) => { state.showSkipped = value; }),
      excludedCount ? toggle(t("显示已排除的职位（{0}）", excludedCount), state.showExcluded, (value) => { state.showExcluded = value; }) : null,
    );
    const left = run.historyExcluded ?? [];
    const leftOut = left.length ? el(
      "details",
      { class: "history-excluded", "data-detail": run.id },
      el("summary", {}, t("搜索时已排除 {0} 个职位（已投递 {1} · 手动排除 {2} · 投递时跳过 {3} · 以前判为低/不可用 {4} · 公司投递达上限 {5}），未参与匹配", left.length, left.filter((job) => job.reason === "applied").length, left.filter((job) => job.reason === "manual").length, left.filter((job) => job.reason === "skipped").length, left.filter((job) => String(job.reason).startsWith("judged_")).length, left.filter((job) => job.reason === "company_application_limit").length)),
      el("ul", {}, ...left.map((job) => el("li", {}, `${t(EXCLUDE_REASON_TEXT[job.reason]) ?? job.reason} · ${[job.title, job.company, job.location].filter(Boolean).join(" · ")}${job.reason === "company_application_limit" ? t("（已投递 {0} 次，上限 {1}）", job.companyApplications, job.companyApplicationLimit) : ""}${job.judged ? `（${job.judged.runId}）` : ""}`))),
    ) : null;
    if (visible.length === 0) {
      return [leftOut, filter, el("p", { class: "empty" }, t("没有可显示的职位。"))].filter(Boolean);
    }
    const screening = run.screening;
    const progress = screening ? el(
      "p",
      { class: screening.status === "no_reference" ? "notice" : "muted" },
      screening.status === "no_reference"
        ? t("初次匹配已保存；缺少参考文件，{0} 个中/高职位尚未二筛。添加后点击「重新判断」。", screening.eligibleCount)
        : screening.status === "not_needed"
          ? t("初次匹配没有中/高职位，无需二筛。")
          : t("二次筛选 {0}/{1} · 优先投递 {2} · 尝试投递 {3} · 不可投递 {4}", screening.reviewedCount, screening.eligibleCount, run.applicationCounts?.priority_apply ?? 0, run.applicationCounts?.try_apply ?? 0, run.applicationCounts?.cannot_apply ?? 0),
    ) : null;
    const interrupted = ["failed", "cancelled"].includes(run.workflow?.status)
      ? el("p", { class: "notice" }, t("{0}。已保存结果保留，可点「重新判断」重跑。", run.workflow.error || t("流程已停止"))) : null;
    const tools = exclusionTools(run, visible);
    const list = resultsList(visible, tools);
    tools.sync();
    return [interrupted, progress, leftOut, filter, tools.bar, list].filter(Boolean);
  }

  if (run.jobs.length > 0) {
    return [
      el(
        "p",
        { class: "muted" },
        t("已收集 {0} 条，还没有判断优先级。Agent 完成后会自动出现；如果 Agent 中途停了，可以点「重新判断」。", run.jobs.length),
      ),
      collectedTable(run.jobs),
    ];
  }
  return [el("p", { class: "empty" }, t("Agent 还没有收集到职位。可以在右侧终端查看进度。"))];
}

function priorityTag(priority) {
  return el("span", { class: `priority ${priority ?? "none"}` }, t(PRIORITY_TEXT[priority] ?? "未判断"));
}

function titleCell(job) {
  const url = safeUrl(job.url);
  const title = job.title || t("（无标题）");
  return url
    ? el("a", { class: "job-title", href: url, target: "_blank", rel: "noopener noreferrer" }, title)
    : el("span", { class: "job-title" }, title);
}

function applicationTag(job) {
  const text = t(APPLICATION_TEXT[job.applicationLevel]);
  const fallback = job.screeningStatus === "company_limit" ? t("公司二筛名额已满")
    : job.screeningStatus === "not_selected" ? t("不进入二筛")
    : job.screeningStatus === "no_reference" ? t("缺少参考文件")
    : job.screeningStatus === "pending" ? t("待二筛") : t("未进行二筛");
  return el("span", { class: `priority ${job.applicationLevel ?? "none"}` }, text ?? fallback);
}

function tagList(items, kind) {
  return items?.length ? el("ul", { class: `tag-list ${kind}` }, ...items.map((item) => el("li", {}, item))) : null;
}

/** The reason text with matches and gaps below it as green/red tags; shared by the result cards and the application job list. */
function reasonContent(reason, matches, gaps) {
  return [
    reason ? el("p", { class: "reason-text" }, reason) : null,
    matches?.length ? el("div", { class: "tag-group" }, el("span", { class: "tag-label good" }, t("匹配")), tagList(matches, "good")) : null,
    gaps?.length ? el("div", { class: "tag-group" }, el("span", { class: "tag-label bad" }, t("缺口")), tagList(gaps, "bad")) : null,
  ];
}

/** One explanation block: the verdict's reason text gets the full column; matches and gaps sit below as tags. */
function reasonPanel(title, reason, matches, gaps, placeholder) {
  const hasContent = reason || matches?.length || gaps?.length;
  return el(
    "section",
    { class: `reason-panel ${hasContent ? "" : "empty-panel"}` },
    el("h3", {}, title),
    hasContent ? reasonContent(reason, matches, gaps) : el("p", { class: "reason-text muted" }, placeholder),
  );
}

// Why a job is left out of searches: an application submitted it, the user excluded it, or an application skipped it
// because of a hard requirement of the posting itself.
const EXCLUDE_REASON_TEXT = { applied: "已投递", manual: "手动排除", skipped: "投递时跳过", judged_low: "以前判为低", judged_unavailable: "以前判为不可用", company_application_limit: "公司投递达上限" };

/** The tick-and-exclude bar above a run's results. Ticked keys live in state, so a re-render of the list keeps them. */
function exclusionTools(run, visible) {
  if (state.excludeRun !== run.id) {
    state.excludeRun = run.id;
    state.excludePick = new Set();
  }
  const pickable = new Set(visible.filter((job) => !job.excludedId).map((job) => job.key));
  for (const key of [...state.excludePick]) if (!pickable.has(key)) state.excludePick.delete(key);

  const boxes = new Map();
  const all = el("input", { type: "checkbox", "aria-label": t("选择当前列表中的全部职位") });
  const count = el("span", { class: "muted", "aria-live": "polite" });
  const button = el("button", { class: "ghost small danger", title: t("以后的搜索不再收集这些职位，它们也不会出现在自动投递的候选名单里；可随时在页面下方恢复") }, t("排除所选职位"));
  const sync = () => {
    const picked = state.excludePick.size;
    count.textContent = picked ? t("已选 {0} 个职位", picked) : t("勾选职位后可以排除它们");
    button.disabled = picked === 0;
    all.disabled = pickable.size === 0;
    all.checked = pickable.size > 0 && picked === pickable.size;
    all.indeterminate = picked > 0 && picked < pickable.size;
    for (const [key, box] of boxes) box.checked = state.excludePick.has(key);
  };
  all.addEventListener("change", () => {
    state.excludePick = new Set(all.checked ? pickable : []);
    sync();
  });
  button.addEventListener("click", (event) =>
    withButton(event.currentTarget, async () => {
      const keys = [...state.excludePick];
      if (!keys.length) return;
      const result = await api("/api/excluded", { method: "POST", json: { runId: run.id, keys } });
      state.excludePick = new Set();
      toast(t("已排除 {0} 个职位{1}。以后的搜索会跳过它们，自动投递也不会再列出。", result.added, result.existing ? t("（另有 {0} 个本来就在排除列表里）", result.existing) : ""));
      await renderRunDetail(true);
      refreshExcluded();
    }),
  );
  return {
    bar: el("div", { class: "exclude-bar" }, el("label", { class: "check" }, all, t("全选当前列表")), count, button),
    sync,
    /** The checkbox of one result card. */
    box(job) {
      const box = el("input", {
        type: "checkbox",
        class: "exclude-pick",
        "aria-label": t("选择排除 {0} · {1}", job.title, job.company),
        onchange: (event) => {
          if (event.currentTarget.checked) state.excludePick.add(job.key);
          else state.excludePick.delete(job.key);
          sync();
        },
      });
      boxes.set(job.key, box);
      return box;
    },
  };
}

async function restoreExcluded(ids) {
  const { restored } = await api("/api/excluded/restore", { method: "POST", json: { ids } });
  toast(t("已恢复 {0} 个职位。以后的搜索会重新收集它们。", restored));
  await renderRunDetail(true);
  await refreshExcluded();
  refreshApplications();
}

let renderedExcludedKey = "";

async function refreshExcluded() {
  const summary = $("#excludedSummary");
  const list = $("#excludedList");
  try {
    const { jobs } = await api("/api/excluded");
    state.excludedJobs = jobs;
    const key = JSON.stringify(jobs);
    if (key === renderedExcludedKey) return;
    renderedExcludedKey = key;
    renderExcluded(jobs);
  } catch (error) {
    renderedExcludedKey = "";
    summary.textContent = t("已排除职位（无法读取）");
    list.replaceChildren(el("p", { class: "notice" }, error.message));
  }
}

function renderExcluded(jobs) {
  $("#excludedSummary").textContent = t("已排除职位（{0}）", jobs.length);
  $("#excludedList").replaceChildren(
    jobs.length === 0
      ? el("p", { class: "empty" }, t("还没有手动排除的职位。在上方搜索结果里勾选职位后点「排除所选职位」。"))
      : el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            {},
            el("thead", {}, el("tr", {}, ...[t("职位"), t("公司"), t("地点"), t("来源"), t("排除时间"), ""].map((name) => el("th", {}, name)))),
            el(
              "tbody",
              {},
              ...jobs.map((job) =>
                el(
                  "tr",
                  {},
                  el("td", {}, titleCell(job)),
                  el("td", {}, job.company),
                  el("td", {}, job.location),
                  el(
                    "td",
                    {},
                    job.origin === "skipped" ? t("投递时跳过（职位本身的硬性条件）") : t("手动排除"),
                    job.reason ? el("div", { class: "match-detail" }, job.reason) : null,
                  ),
                  el("td", {}, formatTime(job.excludedAt)),
                  el(
                    "td",
                    {},
                    el("button", { class: "ghost small", onclick: (event) => withButton(event.currentTarget, () => restoreExcluded([job.id])) }, t("恢复")),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

function resultsList(jobs, tools) {
  const cards = jobs.map((job) => {
    const level = job.applicationLevel ?? job.priority ?? "none";
    const meta = [job.company, job.location, job.postedAt].filter(Boolean);
    const screeningPlaceholder = job.screeningStatus === "company_limit" ? t("这家公司的二筛名额已由初筛排名更靠前的职位占满。")
      : job.screeningStatus === "not_selected" ? t("未进入二筛：初次匹配不是中/高，或已被排除。")
      : job.screeningStatus === "no_reference" ? t("缺少参考文件，添加后点「重新判断」即可二筛。")
      : job.screeningStatus === "pending" ? t("二筛进行中…") : t("暂无二筛说明。");
    return el(
      "article",
      { class: `job-card level-${level} ${job.skipReason ? "skipped" : ""} ${job.excludedId ? "excluded" : ""}` },
      el(
        "header",
        { class: "job-card-head" },
        job.excludedId ? null : tools.box(job),
        el("span", { class: "job-rank", title: t("排名") }, job.rank ?? ""),
        el(
          "div",
          { class: "job-main" },
          titleCell(job),
          meta.length ? el("div", { class: "job-meta" }, meta.join(" · ")) : null,
        ),
        el(
          "div",
          { class: "job-verdicts" },
          el("span", { class: "verdict" }, el("small", {}, t("初次匹配")), priorityTag(job.priority)),
          el("span", { class: "verdict" }, el("small", {}, t("二次筛选")), applicationTag(job)),
          job.excludedId
            ? el(
                "span",
                { class: "verdict" },
                el("small", {}, job.excludedOrigin === "skipped" ? t("投递时跳过") : t("手动排除")),
                el("span", { class: "priority none" }, t("已排除")),
                el("button", { class: "ghost small", onclick: (event) => withButton(event.currentTarget, () => restoreExcluded([job.excludedId])) }, t("恢复")),
              )
            : null,
        ),
      ),
      job.skipReason ? el("p", { class: "skip-reason" }, t("跳过：{0}", job.skipReason)) : null,
      job.excludedId && job.excludedReason ? el("p", { class: "excluded-reason" }, `${job.excludedOrigin === "skipped" ? t("投递时因职位本身的条件跳过") : t("排除时的跳过原因")}：${job.excludedReason}`) : null,
      el(
        "div",
        { class: "reason-grid" },
        reasonPanel(t("初次匹配说明"), job.matchReason, job.strongMatches, job.gaps, t("暂无初次匹配说明。")),
        reasonPanel(t("二筛说明"), job.screeningReason, job.screeningMatches, job.screeningGaps, screeningPlaceholder),
      ),
    );
  });
  return el("div", { class: "job-list" }, ...cards);
}

function collectedTable(jobs) {
  return el(
    "div",
    { class: "table-wrap" },
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...[t("职位"), t("公司"), t("地点"), t("发布")].map((name) => el("th", {}, name)))),
      el(
        "tbody",
        {},
        ...jobs.map((job) =>
          el(
            "tr",
            {},
            el("td", {}, titleCell(job)),
            el("td", {}, job.company),
            el("td", {}, job.location),
            el("td", {}, job.postedAt),
          ),
        ),
      ),
    ),
  );
}

$("#refreshRuns").addEventListener("click", () => refreshRuns());

// ---- Selected-job applications ---------------------------------------------------------------

let applicationsTimer;
let applicationsLoading = false;
let applicationRunFilterTouched = false;
let applicationActionPending = false;
let applicationRenderKey = "";
let applicationFinishedKey = "";
let applicationSubmittedKey = "";
// The first load seeds the company history; only the dedicated button updates this snapshot afterwards.
let companyApplicationHistory;
// reviseDrafts keeps a half-written change request across the periodic re-render, keyed by review hash.
// `current` is the newest queue whatever its state; `finished` holds the ended ones, which the page lists apart from the live queue.
const applicationState = { candidates: [], current: null, finished: [], materials: null, selected: new Map(), reviseDrafts: new Map(),
  // Folded, the job list shows no rows at all, only its toggle button.
  listExpanded: load("applicationListExpanded", false) === true };
// Jobs whose 查看文件 panel the user opened: the lists are redrawn whenever the queue changes, and the panel must stay open.
const openJobFiles = new Set();
// previewing / previewed only label old read-only preview queues in the history.
const APPLY_STATUS = { not_started: "未投递", queued: "排队中", tailoring: "定制简历中", checking: "简历复核中", filling: "填写中", previewing: "只读预演中", waiting: "等待你处理",
  awaiting_review: "等待你审核", approved: "已批准 · 待提交", submitting: "提交确认中",
  applied: "已投递", previewed: "预演完成 · 未投递", failed: "失败", skipped: "已跳过", needs_user: "需补充信息", uncertain: "提交结果待核实", cancelled: "已取消",
  deferred: "稍后处理", manual: "手动填写中" };
/** A job the user submitted by hand is an application like any other, but says so: nothing but their word backs it. */
const statusLabel = item => item.status === "applied" && item.manual?.outcome === "submitted" ? t("已投递（手动提交）") : t(APPLY_STATUS[item.status]) ?? item.status;
// A result written through a PowerShell pipe once saved its Chinese reason as "?" (see assertTextIntact in scripts/applications.mjs).
// Records like that stay on disk, so show what is known instead of the question marks.
const LOST_TEXT = /\?{3,}|\uFFFD/;
const readableReason = item => LOST_TEXT.test(item.reason ?? "")
  ? t("{0}（原因文字在保存时丢失，请看页面证据和结果截图）", t(APPLY_STATUS[item.status]) ?? item.status) : item.reason;
const LIVE_APPLY = ["queued", "tailoring", "checking", "filling", "previewing", "waiting", "awaiting_review", "approved", "submitting", "manual"];
// A deferred job is not being worked on, but it is not finished either: the queue pauses for it and resume picks it up again.
const UNFINISHED_APPLY = [...LIVE_APPLY, "deferred"];
// After the final click the site may ask for an emailed code: the user enters it in the open browser, or the worker
// reads it from the connected mailbox. Stages: waiting for the code, code confirmed or read from the mailbox (the
// worker may click once more), worker clicked (result being checked).
const codeStage = item => item.status !== "submitting" || !item.verification ? null
  : item.verification.submittedAt ? "submitted" : item.verification.confirmedAt ? "confirmed" : item.verification.mailboxAt ? "mailbox" : "waiting";
const awaitingCode = item => codeStage(item) === "waiting";
const applyStatusText = item => ({ waiting: t("等待你输入验证码"), confirmed: t("验证码已确认 · 待提交"), mailbox: t("已从邮箱读取验证码 · 待提交") })[codeStage(item)] ?? statusLabel(item);
const REVIEW_ORIGIN = { question_bank: "问答库", knowledge_base: "知识库", user_notes: "本次补充信息", user_reply: "你在终端的回复",
  generated: "Agent 撰写", resume_file: "专属简历", prefilled: "网站预填", left_blank: "留空", posting: "职位页" };
const QUEUE_STATUS = { running: "进行中", paused: "已暂停", complete: "已处理完成", cancelled: "已结束" };
const selectionKey = job => JSON.stringify([job.runId, job.key]);
/** The queue the 正式投递 area shows: only one that is running or paused (unfinished). An ended queue moves to 已完成队列. */
function liveApplicationQueue({ current } = applicationState) {
  return ["running", "paused"].includes(current?.status) ? current : null;
}
function visibleApplicationJobs() {
  return applicationState.candidates.filter(job => (!$("#applicationRunFilter").value || job.runId === $("#applicationRunFilter").value)
    && (!$("#applicationLevelFilter").value || job.applicationLevel === $("#applicationLevelFilter").value));
}
function updateApplicationControls() {
  const { selected, materials } = applicationState;
  const current = liveApplicationQueue();
  const unfinished = Boolean(current);
  const sessionBusy = state.session.running && !(state.session.phase === "screening" && state.session.workflowStatus === "complete");
  const count = selected.size;
  const auto = $("#autoSubmitApplications").checked;
  $("#applicationSelectionCount").textContent = t("已勾选 {0} 个职位", count);
  $("#startApplications").textContent = auto ? t("开始完全自动投递（{0}）", count) : t("开始投递（{0}）", count);
  $("#startApplications").classList.toggle("danger", auto);
  $("#startApplications").disabled = applicationActionPending || unfinished || !count || !materials?.ready || sessionBusy || state.session.transitioning;
  $("#autoSubmitApplications").disabled = applicationActionPending || unfinished;
  $("#tailorResumeApplications").disabled = applicationActionPending || unfinished;
  $("#reviewModeNotice").hidden = auto;
  $("#autoModeNotice").hidden = !auto;
  const deferredCount = current?.items.filter(item => item.status === "deferred").length ?? 0;
  $("#resumeApplications").textContent = (current?.autoSubmit ? t("继续完全自动投递") : t("继续投递队列")) + (deferredCount ? t("（含 {0} 个稍后处理的职位）", deferredCount) : "");
  $("#applicationSessionNotice").hidden = !sessionBusy || state.session.phase === "application";
  // An old read-only preview queue can only be ended.
  for (const [id, show] of [["pauseApplications", current?.status === "running"], ["resumeApplications", current?.status === "paused" && current.mode !== "preview"], ["cancelApplications", unfinished]]) {
    $(`#${id}`).hidden = !show; $(`#${id}`).disabled = applicationActionPending;
  }
  $("#resumeApplications").disabled ||= Boolean(state.session.running || state.session.transitioning);
  const jobs = visibleApplicationJobs();
  const visible = jobs.filter(job => job.selectable);
  const checked = visible.filter(job => selected.has(selectionKey(job))).length;
  $("#selectAllApplications").disabled = unfinished || !visible.length;
  $("#selectAllApplications").checked = visible.length > 0 && checked === visible.length;
  $("#selectAllApplications").indeterminate = checked > 0 && checked < visible.length;
  $("#refreshCompanyApplicationHistory").hidden = !jobs.length;
}
function renderApplicationMaterials() {
  const live = liveApplicationQueue();
  const { materials } = applicationState;
  $("#applicationResume").textContent = live
    ? t("当前队列底稿：{0}；知识库：{1}。{2}", live.resumeName, live.knowledgeBaseName ?? t("旧队列未配置，请结束后重新开始"), live.tailorResume === false ? t("本队列不定制简历，每个职位上传开始时保存的基础简历副本。") : t("每个职位生成独立简历，使用开始时保存的材料副本。"))
    : materials?.ready ? t("投递底稿：resume/{0}；知识库：{1}。开始时保存副本。", materials.resume.name, materials.knowledgeBase.location)
      : displayText(materials?.error, locale, t("投递材料未就绪。请参阅 README。")) ?? t("投递材料未就绪。请参阅 README。");
  const questionBank = live ? live.questionBank : materials?.questionBank;
  $("#applicationResume").textContent += questionBank?.usable
    ? t(" 问答库：{0} 项（{1} 项标准答案、{2} 项需调整、{3} 项待确认{4}）。", questionBank.total, questionBank.counts.ready, questionBank.counts.adapt, questionBank.counts.needs_confirmation, questionBank.stale ? t("，其中 {0} 项因知识库章节变化停用，待核对", questionBank.stale) : "")
    : questionBank?.available ? t(" 问答库待更新：{0} 当前按知识库回答。", questionBank.reason) : t(" 问答库未配置，按知识库回答。");
}

async function refreshApplications() {
  if (applicationsLoading) return;
  applicationsLoading = true;
  try {
    const data = await api("/api/applications");
    const oldQueueId = liveApplicationQueue()?.id;
    Object.assign(applicationState, data);
    const live = liveApplicationQueue();
    for (const [key, fingerprint] of applicationState.selected) {
      if (!data.candidates.some(job => selectionKey(job) === key && job.selectable && job.fingerprint === fingerprint)) applicationState.selected.delete(key);
    }
    if (live && live.id !== oldQueueId) $("#applicationNotes").value = live.notes ?? "";
    refreshQa();
    renderApplicationMaterials();
    const filter = $("#applicationRunFilter");
    const previous = filter.value;
    const sources = new Map(data.candidates.map(job => [job.runId, job.sourceQuery]));
    filter.replaceChildren(el("option", { value: "" }, t("全部搜索记录")), ...[...sources].map(([id, label]) => el("option", { value: id }, `${label} · ${id}`)));
    // Run ids start with a timestamp, so the greatest id is the newest search. It is the default until the user picks a filter themselves.
    const newest = [...sources.keys()].sort().pop() ?? "";
    filter.value = !applicationRunFilterTouched ? newest : sources.has(previous) ? previous : "";
    // Only the submitted jobs themselves: a queue still running changes all the time, and the list must not redraw for that.
    const submitted = submittedApplications();
    companyApplicationHistory ??= groupCompanyApplications(submitted);
    // The live queue's area also names the latest ended queue when it is empty, so it follows `finished` too; the finished
    // list has its own key so an open record is not collapsed every time the live queue changes.
    const renderKey = JSON.stringify([data.candidates, data.current, data.finished]);
    if (renderKey !== applicationRenderKey) {
      applicationRenderKey = renderKey;
      renderApplicationCandidates(); renderApplicationProgress();
    }
    const finishedKey = JSON.stringify(data.finished);
    if (finishedKey !== applicationFinishedKey) {
      applicationFinishedKey = finishedKey;
      renderFinishedApplications();
    }
    const submittedKey = JSON.stringify(submitted);
    if (submittedKey !== applicationSubmittedKey) {
      applicationSubmittedKey = submittedKey;
      renderSubmittedApplications(submitted);
    }
    updateApplicationControls();
  } catch (error) { toast(error.message, "error"); }
  finally { applicationsLoading = false; }
}
function renderApplicationCandidates() {
  const jobs = visibleApplicationJobs();
  const busy = Boolean(liveApplicationQueue());
  const container = $("#applicationCandidates");
  const openHistories = new Set([...container.querySelectorAll(".company-application-history > details[open]")]
    .map(details => details.parentElement.dataset.job));
  if (!jobs.length) {
    container.replaceChildren(el("p", { class: "empty" }, t("没有符合条件的职位。完成二筛后，「尝试投递」和「优先投递」职位会出现在这里。")));
  } else if (!applicationState.listExpanded) {
    // Folded: no rows at all, only the button. Selections live in applicationState.selected, so folded rows keep their checkmarks.
    container.replaceChildren(applicationListToggle(jobs));
  } else {
    container.replaceChildren(applicationListToggle(jobs), el("div", { class: "table-wrap" }, el("table", { class: "application-table" },
      el("thead", {}, el("tr", {}, ...[t("选择"), t("二筛结论"), t("职位 / 公司"), t("公司投递记录"), t("地点"), t("二筛说明"), t("投递状态")].map(name => el("th", {}, name)))),
      el("tbody", {}, ...jobs.map(job => el("tr", {},
        el("td", {}, el("input", { type: "checkbox", "aria-label": t("选择 {0} · {1}", job.title, job.company),
          checked: applicationState.selected.has(selectionKey(job)), disabled: busy || !job.selectable,
          onchange: event => {
            if (event.currentTarget.checked) applicationState.selected.set(selectionKey(job), job.fingerprint);
            else applicationState.selected.delete(selectionKey(job));
            updateApplicationControls();
          } })),
        el("td", {}, applicationTag(job)),
        el("td", {}, titleCell(job), el("div", {}, job.company), el("small", {}, job.sourceQuery)),
        el("td", { class: "company-application-history", "data-company": companyKey(job.company), "data-job": selectionKey(job) },
          companyHistoryContent(companyKey(job.company), openHistories.has(selectionKey(job)))),
        el("td", {}, job.location), el("td", { class: "screening-cell" }, ...reasonContent(job.screeningReason, job.screeningMatches, job.screeningGaps)),
        el("td", {}, el("span", { class: `application-status ${job.applicationStatus}` }, t(APPLY_STATUS[job.applicationStatus])),
          el("div", { class: "match-detail" }, job.applicationReason), el("div", { class: "ignore-job" }, ignoreButton(job))),
      ))),
    )), applicationListToggle(jobs));
  }
  updateApplicationControls();
}
/**
 * 忽略 on a row of the 自动投递 list: the job is excluded just as if it were ticked on the 结果 page, so this list and later
 * searches leave it out. A job already in a queue or applied to cannot be dropped from here; the button says so.
 */
function ignoreButton(job) {
  return el("button", { class: "ghost small", disabled: !job.selectable, "aria-label": t("忽略 {0} · {1}", job.title, job.company),
    title: job.selectable ? t("以后的搜索不再收集这个职位，它也不会再出现在自动投递的候选名单里；可随时在「结果」页的「已排除职位」里恢复")
      : t("这个职位正在投递队列中、已投递或结果待核实，不能在这里忽略"),
    onclick: event => withButton(event.currentTarget, async () => {
      await api("/api/excluded", { method: "POST", json: { runId: job.runId, keys: [job.key] } });
      toast(t("已忽略「{0}」。以后的搜索会跳过它，自动投递也不会再列出；可在「结果」页的「已排除职位」里恢复。", job.title));
      await Promise.all([refreshApplications(), refreshExcluded(), renderRunDetail(true)]);
    }) }, t("忽略"));
}
/** The 展开/合并 button for the job list: above the rows, and again below them when expanded so a long list can be folded from its end. */
function applicationListToggle(jobs) {
  const expanded = applicationState.listExpanded;
  const selected = jobs.filter(job => applicationState.selected.has(selectionKey(job))).length;
  return el("div", { class: "application-list-toggle" },
    el("button", { class: "ghost small", "aria-expanded": String(expanded), onclick: () => {
      applicationState.listExpanded = !expanded;
      save("applicationListExpanded", applicationState.listExpanded);
      renderApplicationCandidates();
      // Folding a long list leaves the page far below its top: bring the toggle back into view.
      if (expanded) $("#applicationCandidates").scrollIntoView({ block: "nearest" });
    } }, expanded ? t("合并职位列表（共 {0} 个）", jobs.length) : t("展开职位列表（共 {0} 个）", jobs.length)),
    !expanded && selected ? el("span", { class: "muted" }, t("其中已勾选 {0} 个", selected)) : null);
}
function renderApplicationProgress() {
  // Only a running or paused queue belongs here; once it is complete or ended it moves to 已完成队列.
  const queue = liveApplicationQueue();
  const progress = $("#applicationProgress");
  if (!queue || queue.mode === "preview") {
    const last = applicationState.finished.find(batch => batch.mode !== "preview");
    progress.replaceChildren(el("p", { class: "muted" }, queue ? t("有一个已停用的只读预演队列还没结束，不能继续；请点上方「结束队列」，它会移到下方「已完成队列」。")
      : t("当前没有进行中或未完成的投递。{0}", last ? t("最近一次（{0} 开始，{1}，已投递 {2}/{3}）已收入下方「已完成队列」。", formatTime(last.createdAt), t(QUEUE_STATUS[last.status]), last.items.filter(item => item.status === "applied").length, last.items.length) : t("已结束的队列会自动收入下方「已完成队列」。"))));
  } else {
    const applied = queue.items.filter(item => item.status === "applied").length;
    const processed = queue.items.filter(item => !UNFINISHED_APPLY.includes(item.status)).length;
    const deferred = queue.items.filter(item => item.status === "deferred").length;
    const auto = queue.autoSubmit === true;
    const hint = queue.status === "paused" && deferred && !queue.items.some(item => item.status === "queued")
      ? t("其余职位已处理完，还有 {0} 个稍后处理的职位等你回来。点「继续投递队列」会重新打开它们：按保存的进度重新填写，再次提交审核，需要你重新批准；不想再投就点「结束队列」。", deferred)
      : queue.items.some(item => item.status === "manual") ? t("你正在手动填写：Agent 已停止，浏览器窗口没有关闭。请在那个窗口里继续填写并提交，然后在下方告诉系统结果。选择结果之前，队列不会处理后面的职位。")
      : queue.items.some(awaitingCode) ? t("网站要求输入验证码。已连接 Gmail 时 Agent 会先自己从邮箱读取；否则请在已打开的 Chrome 窗口里输入邮箱收到的验证码（不要点页面上的提交按钮），再点下方「我已输入验证码」，Agent 会核对页面后替你点击提交。期间不要关闭浏览器或暂停队列（验证码只对当前页面有效）。")
      : queue.items.some(item => item.status === "waiting" || item.attention) ? t("Agent 正在等待你。请在右侧终端回复，或在浏览器完成登录/验证。")
      : auto ? t("完全自动投递：AI 填完后直接提交，不等你审核；每个职位仍保存所填内容和截图。要停下请点「暂停队列」。")
      : queue.items.some(item => item.status === "awaiting_review") ? t("申请表已填好，停在最终提交前。请在下方审核；浏览器窗口里也能直接查看。")
      : t("每个职位都会停在最终提交前等你审核。提交结果待核实的职位不会自动重试；已投递记录会跨搜索记录去重。");
    // A job with a problem can be dropped on its own; the code step is the exception, where nothing should be closed.
    const skipHint = queue.items.some(awaitingCode) ? "" : t(" 某个职位有问题时，点它下面的「跳过此职位」，队列会继续处理后面的职位，不必结束整个队列。");
    // The start time tells apart queues that hold the same job, so the user can see which record they are deleting.
    progress.replaceChildren(...[el("h2", {}, t("正式投递{0} · {1} 开始 · {2} · 已处理 {3}/{4} · 已投递 {5}", queue.tailorResume === false ? t("（不定制简历，上传基础简历）") : "", formatTime(queue.createdAt), t(QUEUE_STATUS[queue.status]), processed, queue.items.length, applied),
        el("span", { class: `application-mode${auto ? " auto" : ""}` }, auto ? t("完全自动提交") : t("提交前审核"))),
      queue.error ? el("p", { class: "notice" }, queue.error) : null,
      el("p", { class: "hint" }, hint + skipHint),
      el("ol", { class: "application-progress-list" }, ...queue.items.map(item => el("li", {},
        el("strong", {}, `${item.title} · ${item.company}`),
        el("span", { class: `application-status ${item.status}` }, applyStatusText(item)),
        el("p", { class: "hint" }, readableReason(item) ?? t("等待前面的职位处理完成。")),
        applicationResumeLinks(queue, item),
        awaitingCode(item) && queue.status === "running" ? el("div", { class: "actions application-toolbar" },
          el("button", { class: "primary", disabled: applicationActionPending, title: t("确认后 Agent 会核对页面，并再点击一次最终提交"),
            onclick: () => applicationAction("verification", { batchId: queue.id, itemId: item.id }) }, t("我已输入验证码"))) : null,
        ["awaiting_review", "approved"].includes(item.status) && queue.status === "running" ? reviewCard(queue, item) : null,
        item.status === "manual" && queue.status === "running" ? manualCard(queue, item) : null,
        // A job stuck on a login or a missing fact has no review card, so its 稍后处理 sits here, with 跳过此职位 for any job that can be dropped.
        itemActions(queue, item),
        item.evidence?.text ? el("div", { class: "match-detail" }, t("页面证据：{0}", item.evidence.text), evidenceShotLink(queue, item)) : null,
        item.status === "uncertain" ? el("p", { class: "notice" }, t("这个职位的提交结果无法确认，不会自动重试，也不会挡住后面的职位。请点下方「查看文件」看 Agent 保存的截图，并到招聘网站的申请记录里确认是否已投递。")) : null,
        skippedExclusion(queue, item),
        // A job the worker has finished with keeps its files readable here too, not only after the whole queue has ended.
        UNFINISHED_APPLY.includes(item.status) ? null : jobFilesPanel(queue, item),
      )))].filter(Boolean));
  }
}
/** Every job a queue has submitted, in the live queue or an ended one, newest first; the queue is reduced to what the file links need. */
function submittedApplications(data = applicationState) {
  const live = liveApplicationQueue(data);
  const rows = [...(live ? [live] : []), ...data.finished].filter(batch => batch.mode !== "preview")
    .flatMap(batch => batch.items.filter(item => item.status === "applied")
      .map(item => ({ batch: { id: batch.id, mode: batch.mode, createdAt: batch.createdAt, autoSubmit: batch.autoSubmit }, item })));
  return rows.sort((a, b) => String(b.item.finishedAt ?? b.batch.createdAt).localeCompare(String(a.item.finishedAt ?? a.batch.createdAt)));
}
const companyKey = company => String(company ?? "").trim().replace(/\s+/g, " ").toLowerCase();

function groupCompanyApplications(submitted, companies) {
  const history = new Map();
  for (const { item } of submitted) {
    const company = companyKey(item.company);
    if (!company || (companies && !companies.has(company))) continue;
    if (!history.has(company)) history.set(company, []);
    history.get(company).push({ title: item.title, url: item.url, finishedAt: item.finishedAt });
  }
  return history;
}

function companyHistoryContent(company, open) {
  const records = companyApplicationHistory?.get(company) ?? [];
  const count = t("已投递 {0} 次", records.length);
  if (!records.length) return el("span", { class: "muted" }, count);
  const dates = records.map(({ finishedAt }) => {
    const date = new Date(finishedAt ?? "");
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(locale);
  });
  const latest = dates.find(Boolean);
  return el("details", { open },
    el("summary", {}, latest ? t("{0} · 最近 {1}", count, latest) : count),
    el("ul", {}, ...records.map(({ title, url }, index) => {
      const link = safeUrl(url);
      return el("li", {},
        link ? el("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, title) : title,
        el("small", {}, dates[index] || t("投递日期未记录")));
    })));
}

async function refreshCompanyApplicationHistory() {
  // Capture the current filter when clicked. If it changes while fetching, other companies keep their snapshot.
  const companies = new Set(visibleApplicationJobs().map(job => companyKey(job.company)));
  if (!companies.size) return;
  const data = await api("/api/applications");
  const history = groupCompanyApplications(submittedApplications(data), companies);
  for (const company of companies) companyApplicationHistory.set(company, history.get(company) ?? []);
  for (const cell of $("#applicationCandidates").querySelectorAll(".company-application-history")) {
    const { company } = cell.dataset;
    if (companies.has(company)) cell.replaceChildren(companyHistoryContent(company, cell.firstElementChild?.open));
  }
  toast(t("已刷新当前职位列表的公司投递记录"));
}
/** The 已完成投递 area: only the jobs that were successfully submitted, one line each; the queues they came from are in 已完成队列. */
function renderSubmittedApplications(submitted = submittedApplications()) {
  $("#applicationSubmittedSummary").textContent = submitted.length ? t("已完成投递（{0} 个职位）", submitted.length) : t("已完成投递（暂无）");
  $("#applicationSubmitted").replaceChildren(...(submitted.length ? [el("ol", { class: "application-progress-list" }, ...submitted.map(({ batch, item }) => {
    const jobUrl = safeUrl(item.url);
    return el("li", {},
      el("strong", {}, `${item.title} · ${item.company}`),
      el("span", { class: "application-status applied" }, statusLabel(item)),
      el("p", { class: "hint" }, [item.location, item.finishedAt ? t("投递于 {0}", formatTime(item.finishedAt)) : null,
        t("来自 {0} 开始的{1}队列", formatTime(batch.createdAt), batch.autoSubmit ? t("完全自动") : t("提交前审核"))].filter(Boolean).join(" · "),
        jobUrl ? el("a", { href: jobUrl, target: "_blank", rel: "noopener noreferrer" }, t(" 查看原职位")) : null),
      applicationResumeLinks(batch, item),
      item.evidence?.text ? el("div", { class: "match-detail" }, t("页面证据：{0}", item.evidence.text), evidenceShotLink(batch, item)) : null,
      jobFilesPanel(batch, item, "submitted:"));
  }))] : [el("p", { class: "muted" }, t("还没有成功投递的职位。投递结果为「已投递」的职位会自动列在这里。"))]));
}
/** The 已完成队列 area: every ended queue (complete, ended by the user, old previews), newest first, one folded record each. */
function renderFinishedApplications() {
  const finished = applicationState.finished;
  const applied = finished.reduce((sum, batch) => sum + (batch.mode === "preview" ? 0 : batch.items.filter(item => item.status === "applied").length), 0);
  $("#applicationFinishedSummary").textContent = finished.length ? t("已完成队列（{0} 条记录 · 已投递 {1} 个职位）", finished.length, applied) : t("已完成队列（暂无记录）");
  // The list is redrawn when a record changes (excluding a skipped job does): a record the user opened stays open.
  const opened = new Set([...$("#applicationFinished").querySelectorAll("details.application-history-item[open]")].map(node => node.dataset.batch));
  $("#applicationFinished").replaceChildren(...(finished.length ? finished.map(batch => el("details", { class: "application-history-item", "data-batch": batch.id, open: opened.has(batch.id) },
    el("summary", {}, `${formatTime(batch.createdAt)} · ${batch.mode === "preview" ? t("只读预演") : batch.autoSubmit ? t("正式投递（完全自动）") : t("正式投递（提交前审核）")}${batch.tailorResume === false ? t("（基础简历）") : ""} · ${t(QUEUE_STATUS[batch.status])} · ${batch.mode === "preview" ? t("预演完成 {0}", batch.items.filter(item => item.status === "previewed").length) : t("已投递 {0}", batch.items.filter(item => item.status === "applied").length)}/${batch.items.length} · ${batch.resumeName}`),
    el("ul", {}, ...batch.items.map(item => el("li", {}, `${item.title} · ${item.company} · ${statusLabel(item)}：${readableReason(item) ?? ""}`,
      applicationResumeLinks(batch, item),
      item.evidence?.text ? el("div", { class: "match-detail" }, t("页面证据：{0}", item.evidence.text), evidenceShotLink(batch, item)) : null,
      skippedExclusion(batch, item),
      jobFilesPanel(batch, item)))),
    deleteQueueActions(batch),
  )) : [el("p", { class: "muted" }, t("队列处理完成或被结束后，会自动收入这里；进行中和已暂停的队列留在上方「正式投递」。"))]));
}
/**
 * 排除此职位 under a job the queue skipped: later searches leave it out and it leaves the 自动投递 list. A job already on the
 * excluded list shows that instead (an application's own exclusion for a hard requirement of the posting included) with 恢复.
 */
function skippedExclusion(batch, item) {
  if (item.status !== "skipped" || batch.mode === "preview") return null;
  if (item.excludedId) {
    return el("div", { class: "skipped-exclusion" },
      el("span", { class: "muted" }, item.excludedOrigin === "skipped" ? t("已自动排除：这是职位本身的硬性条件，以后的搜索和自动投递列表都不再出现它。") : t("已排除：以后的搜索和自动投递列表都不再出现它。")),
      el("button", { class: "ghost small", onclick: event => withButton(event.currentTarget, () => restoreExcluded([item.excludedId])) }, t("恢复")));
  }
  return el("div", { class: "skipped-exclusion" },
    el("button", { class: "ghost small danger", title: t("以后的搜索不再收集这个职位，它也不会再出现在自动投递的候选名单里；可随时在「结果」页的「已排除职位」里恢复"),
      onclick: event => withButton(event.currentTarget, async () => {
        await api("/api/excluded/queue-item", { method: "POST", json: { batchId: batch.id, itemId: item.id } });
        toast(t("已排除这个职位。以后的搜索会跳过它，自动投递也不会再列出。"));
        await Promise.all([refreshApplications(), refreshExcluded()]);
      }) }, t("排除此职位")));
}
const itemApiBase = (batch, item) => `/api/applications/${encodeURIComponent(batch.id)}/${encodeURIComponent(item.id)}`;
/**
 * The screenshot the worker saved of the page that showed the result, as a link. The page's own address is not offered:
 * a site's "confirmation" URL (a LinkedIn job page, say) opens something other than what the worker saw and may need a login.
 */
function evidenceShotLink(batch, item) {
  const name = String(item.evidence?.screenshot ?? "").split(/[\\/]/).pop();
  if (!/^[\w.-]+\.(png|jpe?g)$/i.test(name)) return null;
  return el("a", { href: `${itemApiBase(batch, item)}/screenshot/${encodeURIComponent(name)}`, target: "_blank", rel: "noopener noreferrer" },
    item.status === "applied" ? t(" 查看成功截图") : t(" 查看结果截图"));
}
/**
 * 查看文件 under a finished job: what the queue saved for it, read from the server only when the panel is opened.
 * `scope` keeps the open state apart when the same job is listed in two areas.
 */
function jobFilesPanel(batch, item, scope = "") {
  if (batch.mode === "preview" || !(item.posting || item.review || item.tailoredResume || item.evidence?.screenshot)) return null;
  const base = itemApiBase(batch, item);
  const body = el("div", { class: "job-files-body" }, el("p", { class: "muted" }, t("正在读取……")));
  const panel = el("details", { class: "job-files" }, el("summary", {}, t("查看文件")), body);
  let loaded = false;
  const load = async () => {
    if (loaded) return;
    loaded = true;
    try { body.replaceChildren(...jobFileSections(base, item, await api(`${base}/files`))); }
    catch (error) { loaded = false; body.replaceChildren(el("p", { class: "notice" }, error.message)); }
  };
  panel.addEventListener("toggle", () => {
    if (panel.open) openJobFiles.add(scope + item.id); else openJobFiles.delete(scope + item.id);
    if (panel.open) load();
  });
  // The page redraws the list when the queue changes: a panel the user opened stays open.
  if (openJobFiles.has(scope + item.id)) { panel.open = true; load(); }
  return panel;
}
/** A thumbnail that opens the whole image; full-page screenshots are tall, so only their top shows. */
const imageLink = (href, alt, src = href) => el("a", { href, target: "_blank", rel: "noopener noreferrer", class: "review-shot" },
  locale === ENGLISH ? t("打开原始图片：{0}", alt) : el("img", { src, alt, loading: "lazy" }));
function jobFileSections(base, item, files) {
  const section = (title, ...children) => el("section", { class: "job-file-section" }, el("h4", {}, title), ...children.filter(Boolean));
  const failed = part => part?.error ? el("p", { class: "notice" }, part.error) : null;
  const when = iso => iso ? formatTime(iso) : "";
  const jobUrl = safeUrl(item.url);
  // The page the worker named as its evidence, shown first when it is one of the saved screenshots.
  const evidenceName = String(item.evidence?.screenshot ?? "").split(/[\\/]/).pop();
  const evidenceShot = files.screenshots.some(shot => shot.name === evidenceName) ? evidenceName : null;
  const result = section(t("投递结果"),
    el("p", {}, el("span", { class: `application-status ${item.status}` }, statusLabel(item)),
      ` ${readableReason(item) ?? ""}`),
    el("p", { class: "hint" }, [item.startedAt ? t("开始 {0}", when(item.startedAt)) : null, item.finishedAt ? t("结束 {0}", when(item.finishedAt)) : null,
      item.attempts > 1 ? t("第 {0} 次尝试", item.attempts) : null].filter(Boolean).join(" · ")),
    item.evidence?.text ? el("p", { class: "match-detail" }, t("页面证据：{0}", item.evidence.text)) : null,
    evidenceShot ? el("div", { class: "job-file-thumbs" }, el("figure", {}, imageLink(`${base}/screenshot/${encodeURIComponent(evidenceShot)}`, evidenceShot),
      el("figcaption", {}, t("结果截图 · {0}", evidenceShot)))) : null);
  const posting = files.posting?.value;
  const job = section(t("职位与二筛结论"),
    el("p", {}, `${item.title} · ${item.company}${item.location ? ` · ${item.location}` : ""}`, jobUrl
      ? el("a", { href: jobUrl, target: "_blank", rel: "noopener noreferrer" }, t(" 查看原职位")) : null),
    el("p", { class: "hint" }, `${t(APPLICATION_TEXT[item.applicationLevel]) ?? item.applicationLevel ?? ""}：${item.screeningReason ?? ""}`),
    failed(files.posting),
    posting ? el("details", {}, el("summary", {}, t("保存的完整职位描述（JD）")),
      el("div", { class: "job-posting" }, posting.description || t("（职位描述为空）"))) : null);
  const resume = files.resume?.value;
  const resumeSection = files.resume ? section(t("专属简历"), failed(files.resume),
    resume ? el("p", { class: "hint" }, el("a", { href: `${base}/pdf`, target: "_blank", rel: "noopener noreferrer" }, t("查看简历 PDF")), " · ",
      el("a", { href: `${base}/source` }, t("下载可编辑源文件"))) : null,
    resume?.pages ? el("div", { class: "job-file-thumbs" }, ...Array.from({ length: resume.pages }, (_, index) =>
      imageLink(`${base}/resume-page/${index}`, t("专属简历第 {0} 页", index + 1)))) : null) : null;
  const reviewBody = (review, shots) => el("div", {},
    el("p", { class: "hint" }, t("{0} · {1} · 上传简历：{2}", review.data.employer, review.data.jobTitle, review.data.resumeFile),
      safeUrl(review.data.pageUrl) ? el("span", {}, " · ", el("a", { href: review.data.pageUrl, target: "_blank", rel: "noopener noreferrer" }, t("提交页网址"))) : null),
    review.data.warnings.length ? el("ul", { class: "review-warnings" }, ...review.data.warnings.map(text => el("li", {}, text))) : null,
    ...reviewSteps(base, review.data, review.sha256, shots));
  // The copy saved at the submit click is what was sent; the latest review is shown only when it differs or no copy exists.
  const submitted = files.submittedReview?.value;
  const submittedSection = files.submittedReview ? section(t("提交时的审核稿（存档{0}）", submitted?.archivedAt ? ` · ${when(submitted.archivedAt)}` : ""),
    failed(files.submittedReview), submitted ? reviewBody(submitted, "submitted-shot") : null) : null;
  const review = files.review?.value;
  const reviewSection = files.review && !(submitted && review && submitted.reviewSha256 === review.sha256)
    ? section(item.manual ? t("Agent 接管前的审核稿（不是你手动提交的内容）") : t("提交前审核稿（实际填写的内容）"), failed(files.review), review ? reviewBody(review, "review-shot") : null) : null;
  const shots = files.screenshots.length ? section(t("浏览器截图（{0} 张）", files.screenshots.length),
    el("div", { class: "job-file-thumbs" }, ...files.screenshots.map(shot => el("figure", {},
      imageLink(`${base}/screenshot/${encodeURIComponent(shot.name)}`, shot.name),
      el("figcaption", {}, `${shot.name} · ${when(shot.modifiedAt)}`))))) : null;
  return [result, job, resumeSection, submittedSection, reviewSection, shots].filter(Boolean);
}
/** Sets the job aside while it waits for the user, so the queue goes on; resuming the queue brings it back. */
function deferButton(queue, item) {
  const others = queue.items.some(row => row.id !== item.id && row.status === "queued");
  return el("button", { class: "ghost", disabled: applicationActionPending,
    title: t("关闭这个职位的浏览器，先处理后面的职位；已保存的专属简历和填写进度保留，之后点「继续投递队列」重新填写并再次审核"),
    onclick: () => {
      const message = [t("稍后处理 {0} · {1}？", item.title, item.company), "",
        t("· 现在会关闭它的浏览器窗口，表单不会提交。"),
        others ? t("· 队列会继续处理后面的职位，处理完后停下来等你。") : t("· 后面没有其他排队的职位，队列会立刻停下来等你。"),
        t("· 已保存的专属简历和填写进度会保留；你点「继续投递队列」后，Agent 会按进度重新填写，并再次提交审核、等你批准。"),
        t("· 还没保存的当前这一步需要重新填写。")].join("\n");
      if (confirm(message)) applicationAction("defer", { batchId: queue.id, itemId: item.id });
    } }, t("稍后处理"));
}
// Only the job being worked on can be in these states (a pause or restart turns them back into queued), so they tell it apart from the waiting ones.
const WORKING_APPLY = ["tailoring", "checking", "filling", "waiting", "awaiting_review", "approved"];
const IDLE_SKIPPABLE_APPLY = ["queued", "deferred", "needs_user"];
/**
 * Whether the page offers 跳过此职位 for this job. Not once the final click has started (its outcome is unknown), and not under a
 * review the user can answer, whose own 不投递此职位 button does the same.
 */
function skippable(queue, item) {
  if (queue.mode === "preview") return false;
  if (item.status === "awaiting_review" && queue.autoSubmit !== true && item.reviewData) return false;
  return WORKING_APPLY.includes(item.status) || IDLE_SKIPPABLE_APPLY.includes(item.status);
}
/** The buttons under a job of the live queue that are not part of a review: 稍后处理 for a job stuck waiting, 跳过此职位 where it applies. */
function itemActions(queue, item) {
  const buttons = [item.status === "waiting" && queue.status === "running" ? deferButton(queue, item) : null,
    manualFillable(queue, item) ? manualButton(queue, item) : null,
    skippable(queue, item) ? skipButton(queue, item) : null].filter(Boolean);
  return buttons.length ? el("div", { class: "actions application-toolbar" }, ...buttons) : null;
}
/** Whether the page offers 手动填写: the job the agent is working on, until its final click starts (the same states as skipping it). */
function manualFillable(queue, item) {
  // Every stage of the job being worked on, the submitting one included (the click is spent; the user says how it ended).
  return queue.mode !== "preview" && queue.status === "running" && (WORKING_APPLY.includes(item.status) || item.status === "submitting");
}
/** The user takes the job over: the agent stops, the browser stays open, and the user finishes the form there. */
function manualButton(queue, item) {
  return el("button", { class: "secondary", disabled: applicationActionPending,
    title: t("Agent 立刻停止填写但不关闭浏览器，你在它打开的页面里继续填写并提交，再回来告诉系统是否提交成功"),
    onclick: () => {
      const message = [t("手动填写 {0} · {1}？", item.title, item.company), "",
        t("· Agent 会立刻停止填写，但浏览器窗口不会关闭，停在当前页面。"),
        t("· 请在那个窗口里继续填写并提交；不需要 Agent，也不要在终端里再给它发指令。"),
        item.status === "submitting" ? t("· 最终提交已经点击过：请在页面上自己完成验证码等步骤，并核实是否真的提交成功，再回来选择结果。") : null,
        t("· 提交后回到这里选择结果：选「提交成功」会直接记为已投递，不需要证据。"),
        t("· 选择结果之前队列不会处理后面的职位；此时暂停或结束队列会关闭浏览器，该职位标为「提交结果待核实」。")].filter(line => line !== null).join("\n");
      if (confirm(message)) applicationAction("manual", { batchId: queue.id, itemId: item.id });
    } }, t("手动填写"));
}
/**
 * What the page shows while the user fills a job by hand: where to do it and the three answers to how it went. "Submitted" is
 * recorded as applied on the user's word alone, so its confirmation spells that out.
 */
function manualCard(queue, item) {
  const name = `${item.title} · ${item.company}`;
  const decide = (outcome, message) => { if (confirm(message)) applicationAction("manual-result", { batchId: queue.id, itemId: item.id, outcome }); };
  const closes = t("· 浏览器窗口会关闭，队列继续处理后面的职位。");
  return el("section", { class: "review-card manual-card", "aria-label": t("手动填写：{0}", item.title) },
    el("h3", {}, t("手动填写中：Agent 已停止，浏览器没有关闭")),
    el("p", { class: "hint" }, t("请切到 Agent 打开的 Chrome 窗口，从当前页面继续填写并提交，不要关闭它。提交完成后回到这里，选择结果。")),
    el("div", { class: "review-actions" },
      el("button", { class: "primary", disabled: applicationActionPending, onclick: () => decide("submitted",
        [t("确认「{0}」已经提交成功？", name), "", t("· 它会直接记为「已投递」，列入「已完成投递」，不需要页面证据，也不会再核对。"),
          t("· 以后的搜索和自动投递列表都不再出现它，别的队列也不能再选它。"), closes, "", t("只有你确定提交成功（例如看到了确认页或确认邮件）才点确定。")].join("\n")) }, t("我已手动提交成功")),
      el("button", { class: "secondary", disabled: applicationActionPending, onclick: () => decide("not_submitted",
        [t("确认「{0}」没有提交成功？", name), "", t("· 它记为「失败」，之后新开的队列还可以再选它。"), closes, t("· 表单里没提交的内容会随浏览器关闭而丢失。")].join("\n")) }, t("没有提交成功")),
      el("button", { class: "ghost", disabled: applicationActionPending, title: t("例如点了提交但没有看到确认页"), onclick: () => decide("unsure",
        [t("把「{0}」记为「提交结果待核实」？", name), "", t("· 它不会自动重试，也不能被别的队列再选，请之后到招聘网站的申请记录里确认。"), closes].join("\n")) }, t("不确定，稍后核实"))));
}
/** Drops this job from the queue (its browser is closed if it is being worked on) so the queue goes on with the others. */
function skipButton(queue, item) {
  const working = WORKING_APPLY.includes(item.status);
  const email = item.channel === "email";
  return el("button", { class: "ghost", disabled: applicationActionPending,
    title: t("这个职位有问题时，不再投递它，队列继续处理后面的职位。想以后再处理，请用「稍后处理」"),
    onclick: () => {
      const message = [t("跳过 {0} · {1}？", item.title, item.company), "",
        working ? t("· 现在会关闭它的浏览器窗口，{0}。", email ? t("邮件不会发送") : t("表单不会提交")) : t("· 它还没有开始处理，不会打开浏览器。"),
        t("· 这个队列不会再处理它，队列继续处理后面的职位；之后新开队列时还可以再选它。"),
        t("· 它的状态记为「已跳过」，已保存的专属简历和填写进度不会被这个队列继续使用。"),
        t("· 不想以后在搜索里再看到它，可以在跳过后点「排除此职位」。")].join("\n");
      if (confirm(message)) applicationAction("skip", { batchId: queue.id, itemId: item.id });
    } }, t("跳过此职位"));
}
/** The delete button for a queue that has ended; a running or paused queue must be ended first. */
function deleteQueueActions(batch) {
  if (["running", "paused"].includes(batch.status)) return null;
  return el("div", { class: "actions application-toolbar" },
    el("button", { class: "ghost small danger", title: t("永久删除这条投递记录，以及其中每个职位的专属简历 PDF 和可编辑源文件"),
      onclick: event => deleteApplicationQueue(batch, event.currentTarget) }, t("删除此投递记录")));
}
function deleteApplicationQueue(batch, button) {
  const resumes = batch.items.filter(item => item.tailoredResume || item.draftArtifact).length;
  const submitted = batch.items.filter(item => ["applied", "uncertain", "submitting"].includes(item.status)).length;
  const jobs = batch.items.slice(0, 5).map(item => `· ${item.title} · ${item.company}`);
  if (batch.items.length > 5) jobs.push(t("· …共 {0} 个职位", batch.items.length));
  const message = [t("删除这条投递记录？（{0}）", formatTime(batch.createdAt)), "", ...jobs, "",
    t("将永久删除：这次队列的全部记录、填写内容和审核截图{0}，无法恢复。", resumes ? t("，以及 {0} 份专属简历 PDF 和可编辑源文件", resumes) : ""),
    t("不受影响：搜索记录、二筛结果、简历底稿、知识库和已保存的问答库回答。之后再投同一职位，会重新准备简历。"),
    submitted ? t("\n注意：其中 {0} 个职位已投递或结果待核实。删除后系统将不再认得它们已经投过，之后可能被再次勾选并重复投递，以后的搜索也不再把它们排除。", submitted) : ""].join("\n");
  if (!confirm(message)) return;
  withButton(button, async () => {
    await api("/api/applications/delete", { method: "POST", json: { batchId: batch.id, acknowledgeSubmitted: submitted > 0 } });
    await refreshApplications();
    const left = applicationState.finished.length;
    toast(t("已删除 {0} 的投递记录和对应的简历文件。{1}", formatTime(batch.createdAt), left ? t("「已完成队列」里还有 {0} 条记录。", left) : ""));
  });
}
function applicationResumeLinks(batch, item) {
  const base = `/api/applications/${encodeURIComponent(batch.id)}/${encodeURIComponent(item.id)}`;
  if (!item.tailoredResume && !item.previewReport) return null;
  return el("p", { class: "hint" }, ...[
    item.tailoredResume ? el("span", {},
    el("a", { href: `${base}/pdf`, target: "_blank", rel: "noopener noreferrer" }, t("查看专属简历 PDF")), " · ",
    el("a", { href: `${base}/source` }, t("下载可编辑源文件"))) : null,
    item.previewReport ? el("a", { href: `${base}/preview-report`, class: "preview-report-link" }, t(" 下载预演报告（含拟填答案）")) : null,
  ].filter(Boolean));
}
/** Each filled form step of a saved review: its screenshot and every answer with where it came from. */
function reviewSteps(base, review, sha, shots = "review-shot") {
  return review.steps.map((step, index) => el("div", { class: "review-step" },
    el("h4", {}, `${index + 1}. ${step.title}`),
    imageLink(`${base}/${shots}/${index}`, t("第 {0} 步截图：{1}", index + 1, step.title), `${base}/${shots}/${index}?v=${sha.slice(0, 12)}`),
    el("div", { class: "table-wrap" }, el("table", { class: "review-table" },
      el("thead", {}, el("tr", {}, ...[t("问题"), t("填写内容"), t("来源"), t("依据")].map(name => el("th", {}, name)))),
      el("tbody", {}, ...step.fields.map(field => el("tr", { class: ["generated", "user_reply"].includes(field.origin) ? "flagged" : null },
        el("td", {}, field.question, field.required ? el("span", { class: "required", title: t("必填") }, " *") : null),
        el("td", { class: "review-value" }, field.value ?? t("（留空）")),
        el("td", {}, t(REVIEW_ORIGIN[field.origin]) ?? field.origin),
        el("td", { class: "match-detail" }, field.evidence ?? ""),
      ))),
    )),
  ));
}
/** Everything the worker filled, with sources and screenshots, and the only controls that can allow the submit. */
function reviewCard(queue, item) {
  if (item.reviewError || !item.reviewData) return el("p", { class: "notice" }, item.reviewError ?? t("审核稿不可用，请让 Agent 重新提交审核。"));
  const review = item.reviewData;
  const sha = item.review.sha256;
  const base = `/api/applications/${encodeURIComponent(queue.id)}/${encodeURIComponent(item.id)}`;
  const decide = (decision, extra = {}) => applicationAction("review", { decision, batchId: queue.id, itemId: item.id, reviewSha256: sha, ...extra });
  // A fully automatic queue shows what is being sent but offers no decision.
  const pending = item.status === "awaiting_review" && queue.autoSubmit !== true;
  const email = review.email ?? null;
  const flagged = review.steps.flatMap(step => step.fields).filter(field => ["generated", "user_reply"].includes(field.origin)).length;
  const feedback = el("textarea", { rows: 2, "aria-label": t("需要修改的内容"), placeholder: email ? t("例如：正文再短一些；主题改成……。") : t("例如：第 2 题改为……；不要上传求职信。") });
  feedback.value = applicationState.reviseDrafts.get(sha) ?? "";
  feedback.addEventListener("input", () => applicationState.reviseDrafts.set(sha, feedback.value));
  return el("section", { class: "review-card", "aria-label": t("{0}审核：{1}", email ? t("发送前") : t("提交前"), item.title) },
    el("h3", {}, queue.autoSubmit === true ? (email ? t("完全自动投递：AI 正在核对后直接用 Gmail 发出这封邮件（无需审核）") : t("完全自动投递：AI 正在核对后直接提交（无需审核）"))
      : pending ? (email ? t("发送前审核：这个职位只能邮件申请") : t("提交前审核"))
      : email ? t("已批准，正在通过 Gmail 发送") : t("已批准，等待 Agent 核对页面后提交")),
    el("p", { class: "hint" }, `${review.employer} · ${review.jobTitle} · ${email ? t("附件简历") : t("上传简历")}：${review.resumeFile}`,
      safeUrl(review.pageUrl) ? el("span", {}, " · ", el("a", { href: review.pageUrl, target: "_blank", rel: "noopener noreferrer" }, email ? t("邮箱来源页面") : t("提交页网址"))) : null),
    email ? el("p", { class: "notice" }, t("主题和正文由 Agent 撰写，请重点核对。批准后由 Auto_Job 通过你已连接的 Gmail 发出这封邮件（附上面的简历），发出后无法撤回。"))
      : flagged ? el("p", { class: "notice" }, t("有 {0} 项由 Agent 撰写或来自你的终端回复，已高亮，请重点核对。来自终端回复的事实会列在下方「问答库沉淀」，由你决定是否保存。", flagged)) : null,
    review.warnings.length ? el("ul", { class: "review-warnings" }, ...review.warnings.map(text => el("li", {}, text))) : null,
    email ? emailPreview(base, review, sha) : null,
    ...(email ? [] : reviewSteps(base, review, sha)),
    pending ? el("div", { class: "review-actions" },
      el("button", { class: "primary", disabled: applicationActionPending, onclick: () => {
        if (!email || confirm(t("确认用 Gmail 把这封邮件发给 {0}？\n\n主题：{1}\n附件：{2}\n\n发出后无法撤回。", email.to, email.subject, email.attachment))) decide("approve");
      } }, email ? t("批准发送") : t("批准提交")),
      feedback,
      el("button", { class: "secondary", disabled: applicationActionPending, onclick: () => {
        if (!feedback.value.trim()) { toast(t("请写明需要修改的内容。"), "error"); feedback.focus(); return; }
        decide("revise", { feedback: feedback.value });
      } }, t("要求修改")),
      deferButton(queue, item),
      el("button", { class: "ghost", disabled: applicationActionPending, onclick: () => {
        if (confirm(t("确定不投递 {0} · {1}？{2}", item.title, item.company, email ? t("邮件不会发送。") : t("将关闭浏览器，表单不会提交。")))) decide("decline");
      } }, t("不投递此职位")),
    ) : null,
  );
}
/** An application email as it will be sent: recipient, subject, attachment and text, with the page that named the address. */
function emailPreview(base, review, sha) {
  const { email } = review;
  return el("div", { class: "review-step email-review" },
    el("dl", { class: "email-headers" },
      el("dt", {}, t("收件人")), el("dd", {}, email.to),
      el("dt", {}, t("主题")), el("dd", {}, email.subject),
      el("dt", {}, t("附件")), el("dd", {}, email.attachment)),
    el("pre", { class: "email-body", "aria-label": t("邮件正文") }, email.body),
    el("p", { class: "match-detail" }, t("收件邮箱的来源（职位页原文）："), email.addressEvidence.text),
    imageLink(`${base}/review-shot/0`, t("显示申请邮箱的页面截图"), `${base}/review-shot/0?v=${sha.slice(0, 12)}`));
}
async function applicationAction(action, body = {}) {
  applicationActionPending = true; updateApplicationControls();
  try {
    await api(`/api/applications/${action}`, { method: "POST", json: body });
    if (action === "start") applicationState.selected.clear();
    if (["start", "resume"].includes(action)) setCollapsed(false);
    if (action === "review") applicationState.reviseDrafts.delete(body.reviewSha256);
    // Full automation is chosen afresh for every queue, never carried over to the next one.
    if (action === "start") $("#autoSubmitApplications").checked = false;
    await refreshApplications();
  } catch (error) { toast(error.message, "error"); }
  // The buttons under each job are drawn disabled while an action is pending. The queue the action just changed may have been drawn in
  // that state (skipping a job starts the next one, whose own buttons appear at once), so draw it again now that the page is free.
  finally { applicationActionPending = false; renderApplicationProgress(); updateApplicationControls(); }
}
const AUTO_SUBMIT_WARNING = "AI 会为每个职位准备简历、填写表单，并直接点击最终提交。\n\n· 中途不会停下让你审核填写内容\n· 提交后无法撤回\n· 只能邮件申请的职位：如果 Gmail 已授权发送，会直接用你的 Gmail 把申请邮件（附简历）发给职位页上的雇主邮箱；邮箱域名与雇主对不上时不发，改为等你处理\n· 登录、注册和邮箱验证码会自动处理；遇到图形验证码、两步验证或缺少的必填信息时仍会在终端等你\n\n要中途停下，请点「暂停队列」。";
$("#refreshApplications").addEventListener("click", refreshApplications);
$("#refreshCompanyApplicationHistory").addEventListener("click", event => withButton(event.currentTarget, refreshCompanyApplicationHistory));
for (const id of ["applicationRunFilter", "applicationLevelFilter"]) $(`#${id}`).addEventListener("change", () => {
  if (id === "applicationRunFilter") applicationRunFilterTouched = true;
  renderApplicationCandidates();
});
$("#selectAllApplications").addEventListener("change", event => {
  for (const job of visibleApplicationJobs().filter(job => job.selectable)) {
    if (event.currentTarget.checked) applicationState.selected.set(selectionKey(job), job.fingerprint);
    else applicationState.selected.delete(selectionKey(job));
  }
  renderApplicationCandidates();
});
function startSelectedApplications() {
  if (!requireInstalledAgent()) return;
  const autoSubmit = $("#autoSubmitApplications").checked;
  const count = applicationState.selected.size;
  if (autoSubmit && !confirm(t("确认开始完全自动投递 {0} 个职位？\n\n{1}\n\n如果想先看填写内容再决定，请点「取消」并取消勾选「完全自动投递」。", count, t(AUTO_SUBMIT_WARNING)))) return;
  applicationAction("start", { agent: state.agent, notes: $("#applicationNotes").value, materials: applicationState.materials,
    autoSubmit, autoSubmitConfirmed: autoSubmit, tailorResume: $("#tailorResumeApplications").checked,
    selections: [...applicationState.selected].map(([key, fingerprint]) => { const [runId, jobKey] = JSON.parse(key); return { runId, key: jobKey, fingerprint }; }) });
}
$("#startApplications").addEventListener("click", startSelectedApplications);
$("#autoSubmitApplications").addEventListener("change", updateApplicationControls);
/** Stopping closes the browser, which voids the code the site emailed and leaves the job to be checked by hand. */
function confirmLeavingVerification(verb) {
  const waiting = applicationState.current?.items.find(item => ["waiting", "confirmed", "mailbox"].includes(codeStage(item)));
  return !waiting || confirm(t("正在等待验证码这一步完成（{0} · {1}）。{2}会关闭浏览器，邮箱里的验证码随即作废，且该职位会标记为「提交结果待核实」。确定{3}？", waiting.title, waiting.company, verb, verb));
}
/** Pausing or ending closes the browser the user is filling in by hand, and with it any way to know whether they submitted. */
function confirmLeavingManual(verb) {
  const manual = applicationState.current?.items.find(item => item.status === "manual");
  return !manual || confirm(t("你正在手动填写 {0} · {1}。{2}会关闭浏览器，没填完的内容会丢失，该职位会标为「提交结果待核实」。\n\n如果已经提交，请先点该职位下面的「我已手动提交成功」。确定{3}？", manual.title, manual.company, verb, verb));
}
$("#pauseApplications").addEventListener("click", () => { if (confirmLeavingVerification(t("暂停")) && confirmLeavingManual(t("暂停"))) applicationAction("pause"); });
$("#cancelApplications").addEventListener("click", () => { if (confirmLeavingVerification(t("结束")) && confirmLeavingManual(t("结束"))) applicationAction("cancel"); });
$("#resumeApplications").addEventListener("click", () => {
  const auto = applicationState.current?.autoSubmit === true;
  if (auto && !confirm(t("这个队列是完全自动投递。继续后：\n\n{0}\n\n确定继续吗？", t(AUTO_SUBMIT_WARNING)))) return;
  if (!requireInstalledAgent()) return;
  const queueAgent = applicationState.current?.agent;
  if (queueAgent && queueAgent !== state.agent
    && !confirm(t("这个队列原来用 {0}，现在右上角选的是 {1}。继续后，后面的职位都改用 {2}。继续吗？", state.agentNames[queueAgent] ?? queueAgent, state.agentNames[state.agent], state.agentNames[state.agent]))) return;
  applicationAction("resume", { agent: state.agent, notes: $("#applicationNotes").value, autoSubmitConfirmed: auto });
});

// ---- Answers worth remembering ----------------------------------------------------------------
// The worker only proposes; saving is this click. Every value is validated again on the server.

const qaState = { data: null, drafts: new Map(), renderKey: "", busy: false };
const QA_STATUS = { ready: "有效", adapt: "按职位调整", needs_confirmation: "待确认" };
const QA_BASIS = { knowledge_base: "知识库", user_confirmed: "你确认" };
async function refreshQa() {
  try {
    const data = await api("/api/applications/qa");
    const key = JSON.stringify(data);
    // Never rebuild the forms under the user's cursor; the next poll tries again.
    if (key === qaState.renderKey || $("#qaPending").contains(document.activeElement)) return;
    qaState.data = data; qaState.renderKey = key; renderQa();
  } catch { /* the next poll tries again */ }
}
function qaReviewDefault(kind) {
  const days = qaState.data.factKinds[kind]?.days;
  if (!days) return "";
  const date = new Date(`${qaState.data.today}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
function qaDraft(proposal) {
  const key = `${proposal.proposalId}:${proposal.sha256}`;
  if (!qaState.drafts.has(key)) {
    const { decision, entryId } = proposal.suggestion;
    qaState.drafts.set(key, { choice: ["dismiss", "create"].includes(decision) ? decision : `${decision}:${entryId}`, value: proposal.value,
      longAnswer: proposal.longAnswer ?? proposal.value, category: proposal.category, conditions: proposal.conditions.join("\n"),
      countries: (proposal.countries ?? []).join(", "), factKind: proposal.factKind, reviewOn: proposal.suggestedReviewOn ?? "",
      reviewTouched: false, longTouched: (proposal.longAnswer ?? proposal.value) !== proposal.value });
  }
  return qaState.drafts.get(key);
}
function qaChoices(proposal) {
  const choices = [];
  for (const row of proposal.related) {
    const label = `「${row.questions[0]}」（${t(QA_BASIS[row.origin] ?? "知识库")} · ${t(QA_STATUS[row.status]) ?? row.status}${row.shortAnswer ? t("，现有答案：{0}", row.shortAnswer.slice(0, 60)) : ""}）`;
    // A peer only shares the category and the answer, so replacing it would overwrite a different question's answer.
    if (row.match !== "peer") choices.push([`supersede:${row.id}`, t("替换条目 {0}", label)]);
    if (row.status === "ready" && row.sameAnswer && row.match !== "exact") choices.push([`alias:${row.id}`, t("作为条目 {0} 的新问法（答案相同）", label)]);
  }
  if (!proposal.related.some(row => row.match === "exact")) choices.push(["create", t("新建条目")]);
  choices.push(["dismiss", t("不保存")]);
  return choices;
}
async function qaSend(path, body) {
  qaState.busy = true; renderQa();
  try {
    const reply = await api(path, { method: "POST", json: body });
    qaState.data = reply.qa; qaState.renderKey = JSON.stringify(reply.qa);
    toast(body.decision === "dismiss" ? t("已忽略，不会保存。") : path.endsWith("expire") ? t("已停用这条答案，下次会重新询问你。") : t("已保存到问答库，之后的职位会直接使用。"));
  } catch (error) { toast(error.message, "error"); }
  finally { qaState.busy = false; renderQa(); }
}
function qaProposalCard(proposal, usable) {
  const draft = qaDraft(proposal);
  const choices = qaChoices(proposal);
  if (!choices.some(([value]) => value === draft.choice)) draft.choice = choices[0][0];
  const [decision, entryId] = draft.choice.split(":");
  const previous = qaManual.nodes;
  const kinds = Object.entries(qaState.data.factKinds).filter(([kind]) => kind !== "job_specific");
  const bind = (name, tag = "input", props = {}) => {
    const node = el(tag, { ...props, "data-qa": name }, tag === "textarea" ? draft[name] : null);
    if (tag !== "textarea") node.value = draft[name];
    node.addEventListener("input", () => {
      draft[name] = node.value;
      if (name === "reviewOn") draft.reviewTouched = true;
      if (name === "longAnswer") draft.longTouched = true;
      // Until the detailed answer is edited on its own, it follows the short one, so the two never disagree.
      if (name === "value" && !draft.longTouched) {
        draft.longAnswer = node.value;
        const long = node.closest(".qa-proposal")?.querySelector('[data-qa="longAnswer"]');
        if (long) long.value = node.value;
      }
    });
    return node;
  };
  const field = (label, node, hint) => el("label", { class: "field" }, el("span", {}, label), node, hint ? el("small", { class: "muted" }, hint) : null);
  const select = el("select", { "aria-label": t("处理方式") }, ...choices.map(([value, label]) => el("option", { value, selected: value === draft.choice }, label)));
  select.addEventListener("change", () => { draft.choice = select.value; renderQa(); });
  const kind = el("select", { "aria-label": t("事实类型") }, ...kinds.map(([value, info]) => el("option", { value, selected: value === draft.factKind }, t(info.label))));
  kind.addEventListener("change", () => {
    draft.factKind = kind.value;
    if (!draft.reviewTouched) draft.reviewOn = qaReviewDefault(draft.factKind);
    renderQa();
  });
  const days = qaState.data.factKinds[draft.factKind]?.days;
  const save = () => qaSend("/api/applications/qa/decide", { queueId: proposal.queueId, itemId: proposal.itemId, proposalId: proposal.proposalId,
    sha256: proposal.sha256, decision, entryId, edits: { value: draft.value, longAnswer: draft.longAnswer, category: draft.category,
      conditions: draft.conditions.split("\n").map(line => line.trim()).filter(Boolean), reviewOn: draft.reviewOn || null,
      countries: draft.countries.split(/[,\s]+/).filter(Boolean).map(code => code.toUpperCase()), factKind: draft.factKind } });
  const dismiss = () => qaSend("/api/applications/qa/decide", { queueId: proposal.queueId, itemId: proposal.itemId, proposalId: proposal.proposalId,
    sha256: proposal.sha256, decision: "dismiss" });
  return el("article", { class: "qa-proposal" },
    el("h3", {}, proposal.question),
    el("p", { class: "hint" }, t("来自 {0} · {1} · {2}　你的原话：", proposal.job.title, proposal.job.company, formatTime(proposal.createdAt)), el("q", {}, proposal.replyQuote)),
    el("p", { class: "hint" }, t("建议：{0}", proposal.suggestion.why)),
    field(t("处理方式"), select),
    decision === "dismiss" ? null : el("div", { class: "qa-grid" },
      field(t("答案（短）"), bind("value", "textarea", { rows: 2 })),
      field(t("详细答案"), bind("longAnswer", "textarea", { rows: 2 })),
      field(t("适用条件（每行一条）"), bind("conditions", "textarea", { rows: 2 })),
      field(t("类别"), bind("category", "input", { type: "text" })),
      field(t("适用地区（可选，如 US, CA）"), bind("countries", "input", { type: "text" })),
      field(t("事实类型"), kind, days ? t("{0} 天后需要重新确认", days) : t("不会自动过期")),
      field(days ? t("复核日期（必填）") : t("复核日期（可选）"), bind("reviewOn", "input", { type: "date" }), t("到期后这条答案会停用，Agent 会重新问你。"))),
    el("div", { class: "review-actions" },
      decision === "dismiss" ? el("button", { class: "secondary", disabled: qaState.busy, onclick: dismiss }, t("确认不保存"))
        : el("button", { class: "primary", disabled: qaState.busy || !usable, onclick: save }, t("保存到问答库")),
      decision === "dismiss" ? null : el("button", { class: "ghost", disabled: qaState.busy, onclick: dismiss }, t("不保存"))));
}
// ---- Adding a question and answer by hand -----------------------------------------------------
// Saving is this click too. The form is built once and updated in place, so the status polling never takes it from under the cursor.

const qaManual = { nodes: null, match: null, seq: 0, timer: 0, busy: false, reviewTouched: false };
function qaManualValues() {
  const n = qaManual.nodes;
  const exact = qaManual.match?.exact;
  return { question: n.question.value, value: n.value.value, longAnswer: n.longAnswer.value, category: n.category.value,
    conditions: n.conditions.value.split("\n").map(line => line.trim()).filter(Boolean),
    countries: n.countries.value.split(/[,\s]+/).filter(Boolean).map(code => code.toUpperCase()),
    factKind: n.factKind.value, reviewOn: n.reviewOn.value || null,
    replaceEntryId: exact && n.replace.checked ? exact.id : undefined };
}
function updateQaManual() {
  const n = qaManual.nodes, data = qaState.data, match = qaManual.match, exact = match?.exact;
  const days = data.factKinds[n.factKind.value]?.days;
  n.kindHint.textContent = days ? t("{0} 天后需要重新确认", days) : t("不会自动过期");
  n.reviewLabel.textContent = days ? t("复核日期（必填）") : t("复核日期（可选）");
  n.replaceBox.hidden = !exact;
  const related = !exact && match?.related?.length ? match.related : [];
  n.related.hidden = !related.length;
  n.related.textContent = t("相近的已有问法（不会被改动，仅供参考）：{0}", related.map(row => `「${row.questions[0]}」`).join("、"));
  n.notice.hidden = !(exact || match?.usable === false || !data.usable);
  n.notice.textContent = !data.usable || match?.usable === false ? t("问答库当前不可用：{0} 请先核对并更新问答库。", data.reason ?? match?.reason)
    : exact ? t("问答库已有这个问法：条目 {0}（{1} · {2}{3}）。保存会用下面的答案替换它。", exact.id, t(QA_BASIS[exact.origin] ?? "知识库"), t(QA_STATUS[exact.status]) ?? exact.status, exact.shortAnswer ? t("，现有答案：{0}", exact.shortAnswer.slice(0, 80)) : "") : "";
  const ready = data.usable && n.question.value.trim() && n.value.value.trim() && (!exact || n.replace.checked);
  n.save.disabled = qaManual.busy || !ready;
}
function queueQaMatch() {
  clearTimeout(qaManual.timer);
  const question = qaManual.nodes.question.value.trim();
  qaManual.match = null; qaManual.nodes.replace.checked = false; updateQaManual();
  if (!question) return;
  const seq = ++qaManual.seq;
  qaManual.timer = setTimeout(async () => {
    try {
      const match = await api(`/api/applications/qa/match?question=${encodeURIComponent(question)}`);
      if (seq === qaManual.seq) { qaManual.match = match; updateQaManual(); }
    } catch { /* the server checks again on save */ }
  }, 350);
}
function resetQaManual() {
  const n = qaManual.nodes;
  for (const name of ["question", "value", "longAnswer", "category", "conditions", "countries", "reviewOn"]) n[name].value = "";
  n.factKind.value = "stable"; n.replace.checked = false;
  qaManual.match = null; qaManual.reviewTouched = false; qaManual.seq++; clearTimeout(qaManual.timer);
  updateQaManual();
}
async function saveQaManual() {
  qaManual.busy = true; updateQaManual();
  try {
    const reply = await api("/api/applications/qa/add", { method: "POST", json: qaManualValues() });
    qaState.data = reply.qa; qaState.renderKey = JSON.stringify(reply.qa);
    toast(reply.result.action === "supersede" ? t("已替换这条答案，之后的职位会直接使用。") : t("已添加到问答库，之后的职位会直接使用。"));
    resetQaManual(); renderQa();
  } catch (error) { toast(error.message, "error"); }
  finally { qaManual.busy = false; updateQaManual(); }
}
function buildQaManual() {
  const previous = qaManual.nodes;
  const kinds = Object.entries(qaState.data.factKinds).filter(([kind]) => kind !== "job_specific");
  const field = (label, control, hint) => el("label", { class: "field" }, label, control, hint ?? null);
  const n = {
    question: el("input", { type: "text", maxlength: 1000, placeholder: t("表单里的问题原文，例如 Are you willing to relocate?") }),
    value: el("textarea", { rows: 2, placeholder: t("要填入表单的答案") }),
    longAnswer: el("textarea", { rows: 2, placeholder: t("留空则与短答案相同") }),
    conditions: el("textarea", { rows: 2, placeholder: t("留空则只在问题和选项与原文一致时使用") }),
    category: el("input", { type: "text", maxlength: 80, placeholder: t("例如 preferences；留空为 other") }),
    countries: el("input", { type: "text", placeholder: t("留空为不限，例如 US, CA") }),
    factKind: el("select", { "aria-label": t("事实类型") }, ...kinds.map(([kind, info]) => el("option", { value: kind }, t(info.label)))),
    reviewOn: el("input", { type: "date" }),
    kindHint: el("small", { class: "muted" }), reviewLabel: el("span"),
    replace: el("input", { type: "checkbox" }),
    notice: el("p", { class: "notice", hidden: true }), related: el("p", { class: "hint", hidden: true }),
    save: el("button", { class: "primary", type: "button", disabled: true }, t("添加到问答库")),
  };
  n.replaceBox = el("label", { class: "check" }, n.replace, t("确认替换这个条目的答案"));
  n.factKind.value = "stable";
  if (previous) {
    for (const name of ["question", "value", "longAnswer", "category", "conditions", "countries", "reviewOn", "factKind"]) {
      n[name].value = previous[name].value;
    }
    n.replace.checked = previous.replace.checked;
  }
  qaManual.nodes = n;
  n.question.addEventListener("input", queueQaMatch);
  n.factKind.addEventListener("change", () => {
    if (!qaManual.reviewTouched) n.reviewOn.value = qaReviewDefault(n.factKind.value);
    updateQaManual();
  });
  n.reviewOn.addEventListener("input", () => { qaManual.reviewTouched = true; });
  for (const name of ["value", "reviewOn"]) n[name].addEventListener("input", updateQaManual);
  n.replace.addEventListener("change", updateQaManual);
  n.save.addEventListener("click", saveQaManual);
  $("#qaManual").replaceChildren(el("article", { class: "qa-proposal" },
    el("p", { class: "hint" }, t("自己写一条问题和答案。点击「添加到问答库」就是你的确认，之后的职位和新队列会直接使用；密码、验证码、证件和银行卡号不能保存，职位专属的回答也不要放在这里。")),
    field(el("span", {}, t("问题")), n.question),
    n.notice, n.related, n.replaceBox,
    el("div", { class: "qa-grid" },
      field(el("span", {}, t("答案（短）")), n.value), field(el("span", {}, t("详细答案（可选）")), n.longAnswer),
      field(el("span", {}, t("适用条件（可选，每行一条）")), n.conditions),
      field(el("span", {}, t("类别（可选）")), n.category), field(el("span", {}, t("适用地区（可选）")), n.countries),
      field(el("span", {}, t("事实类型")), n.factKind, n.kindHint),
      field(n.reviewLabel, n.reviewOn, el("small", { class: "muted" }, t("到期后这条答案会停用，Agent 会重新问你。")))),
    el("div", { class: "review-actions" }, n.save)));
}

function renderQa() {
  const data = qaState.data;
  if (!data) return;
  if (!qaManual.nodes) buildQaManual();
  updateQaManual();
  $("#qaPending").replaceChildren(...[
    data.usable ? null : el("p", { class: "notice" }, t("问答库当前不可用：{0} 请先核对并更新问答库；在此之前只能选择「不保存」。", data.reason)),
    ...(data.pending.length ? data.pending.map(proposal => qaProposalCard(proposal, data.usable)) : [el("p", { class: "muted" }, t("暂无待确认的回答。"))]),
  ].filter(Boolean));
  $("#qaConfirmedSummary").textContent = t("已保存的回答（{0}）", data.confirmed.length);
  $("#qaConfirmed").replaceChildren(data.confirmed.length ? el("div", { class: "table-wrap" }, el("table", {},
    el("thead", {}, el("tr", {}, ...[t("问题"), t("答案"), t("状态"), t("复核日期"), t("地区"), ""].map(name => el("th", {}, name)))),
    el("tbody", {}, ...data.confirmed.map(row => el("tr", {},
      el("td", {}, row.questions[0], row.sensitive ? el("span", { class: "application-status" }, t("敏感")) : null),
      el("td", { class: "review-value" }, row.shortAnswer), el("td", {}, row.status === "ready" ? t("有效") : t("已过期或已停用 · 需重新确认")),
      el("td", {}, row.reviewOn ?? t("不过期")), el("td", {}, row.countries?.join(", ") ?? t("不限")),
      el("td", {}, row.status === "ready" ? el("button", { class: "ghost small", disabled: qaState.busy, onclick: () => {
        if (confirm(t("停用这条答案？Agent 下次遇到「{0}」会重新问你。", row.questions[0]))) qaSend("/api/applications/qa/expire", { entryId: row.id });
      } }, t("停用")) : el("button", { class: "ghost small", disabled: qaState.busy, onclick: () => {
        if (confirm(t("删除这条已停用的答案？它的所有问法（共 {0} 个）都不再被识别，Agent 遇到时会重新问你。账本里的历史记录会保留。", row.questions.length))) qaSend("/api/applications/qa/retire", { entryId: row.id });
      } }, t("删除"))))))))
    : el("p", { class: "muted" }, t("还没有保存过回答。账本只追加不改写；停用和删除都不会抹掉历史记录。")));
}

// ---- Profile ----------------------------------------------------------------------------------

const reference = { files: [], limits: null };

/** Initial matching requires a resume; reference files are used only after first-stage results are saved. */
async function refreshContextNotice() {
  try {
    const { hasContext } = await api("/api/state");
    $("#contextNotice").hidden = hasContext;
  } catch {
    // The notice is only a hint.
  }
}

/** Windows editors save Chinese .txt files as GBK, which reads as garbage under UTF-8. */
async function readTextFile(file) {
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  }
}

function applyReference(data) {
  reference.files = data.files;
  reference.limits = data.limits;
  renderReference();
  refreshContextNotice();
}

function renderReference() {
  const { files, limits } = reference;
  const used = files.reduce((sum, file) => sum + file.chars, 0);
  $("#referenceCount").textContent = t("（{0} 个）", files.length);
  $("#addReference").disabled = files.length >= limits.maxFiles;
  $("#referenceUsage").textContent =
    t("{0} / {1} 个文件 · {2} 字（不限字数）", files.length, limits.maxFiles, used.toLocaleString());
  $("#referenceList").replaceChildren(...files.map(referenceItem));
}

async function loadReference() {
  try {
    applyReference(await api("/api/reference"));
  } catch (error) {
    toast(error.message, "error");
  }
}

function referenceItem(file) {
  const preview = el("div", { class: "file-preview clamped" }, file.content);
  const toggle = el("button", { type: "button", class: "link" }, t("展开全部"));
  toggle.addEventListener("click", () => {
    const collapsed = preview.classList.toggle("clamped");
    toggle.textContent = collapsed ? t("展开全部") : t("收起");
  });
  return el(
    "li",
    {},
    el(
      "div",
      { class: "file-main" },
      el("div", { class: "file-name" }, file.name),
      preview,
      el("div", { class: "file-meta" }, t("{0} 字 · {1}", file.chars.toLocaleString(), formatTime(file.updatedAt)), toggle),
    ),
    el(
      "button",
      { type: "button", class: "ghost small", onclick: (event) => removeReference(event.currentTarget, file) },
      t("删除"),
    ),
  );
}

function removeReference(button, file) {
  if (!confirm(t("删除「{0}」？之后重新判断等步骤将无法再使用它。", file.name))) return;
  withButton(button, async () => {
    applyReference(await api(`/api/reference?name=${encodeURIComponent(file.name)}`, { method: "DELETE" }));
    toast(t("已删除。"));
  });
}

const referenceDialog = $("#referenceDialog");

function updateReferenceChars() {
  const length = $("#referenceContent").value.trim().length;
  const counter = $("#referenceChars");
  counter.textContent = t("{0} 字（不限字数）", length.toLocaleString());
  counter.classList.remove("over");
  $("#saveReference").disabled = length === 0;
}

// A modal dialog sits above the toast, so its errors are shown inside it.
function showReferenceError(message) {
  $("#referenceError").textContent = displayText(message) ?? "";
  $("#referenceError").hidden = !message;
}

$("#addReference").addEventListener("click", () => {
  $("#referenceFile").value = "";
  showSelectedFile($("#referenceFile"));
  $("#referenceName").value = "";
  $("#referenceContent").value = "";
  showReferenceError(null);
  updateReferenceChars();
  referenceDialog.showModal();
});

$("#cancelReference").addEventListener("click", () => referenceDialog.close());

$("#referenceContent").addEventListener("input", updateReferenceChars);

$("#referenceFile").addEventListener("change", async (event) => {
  const file = event.currentTarget.files[0];
  if (!file) return;
  showReferenceError(null);
  try {
    $("#referenceContent").value = await readTextFile(file);
    if (!$("#referenceName").value.trim()) $("#referenceName").value = file.name;
    updateReferenceChars();
  } catch {
    showReferenceError(t("这个文件读不出文字。"));
  }
});

$("#referenceForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#saveReference").disabled = true;
  showReferenceError(null);
  try {
    const data = await api("/api/reference", {
      method: "POST",
      json: { name: $("#referenceName").value.trim(), content: $("#referenceContent").value },
    });
    referenceDialog.close();
    applyReference(data);
    toast(t("已添加。"));
  } catch (error) {
    showReferenceError(error.message);
  } finally {
    updateReferenceChars();
  }
});

let resumeFiles;
function renderResumes(files) {
  resumeFiles = files;
  renderResumeList(files);
  refreshContextNotice();
}

function renderResumeList(files) {
  $("#resumeList").replaceChildren(
    ...files.map((file, index) =>
      el(
        "li",
        {},
        el("span", { class: "name" }, file.name),
        // The newest upload is the one the agent reads.
        index === 0 ? el("span", { class: "badge done" }, t("当前使用")) : null,
        el("span", { class: "muted" }, `${Math.max(1, Math.round(file.size / 1024))} KB · ${formatTime(file.updatedAt)}`),
        el(
          "button",
          { type: "button", class: "ghost small", onclick: (event) => removeResume(event.currentTarget, file) },
          t("删除"),
        ),
      ),
    ),
  );
}

async function loadResumes() {
  try {
    renderResumes((await api("/api/resumes")).files);
  } catch (error) {
    toast(error.message, "error");
  }
}

function removeResume(button, file) {
  if (!confirm(t("删除简历「{0}」？", file.name))) return;
  withButton(button, async () => {
    renderResumes((await api(`/api/resume?name=${encodeURIComponent(file.name)}`, { method: "DELETE" })).files);
    toast(t("已删除。"));
  });
}

$("#uploadResume").addEventListener("click", (event) => {
  const file = $("#resumeFile").files[0];
  if (!file) {
    toast(t("请先选择简历文件。"), "error");
    return;
  }
  withButton(event.currentTarget, async () => {
    const query = new URLSearchParams({ name: file.name });
    const { files } = await api(`/api/resume?${query}`, { method: "POST", body: file });
    $("#resumeFile").value = "";
    showSelectedFile($("#resumeFile"));
    renderResumes(files);
    toast(t("简历已上传，Agent 会读取最新的一份。"));
  });
});

// ---- Accounts and mailbox ---------------------------------------------------------------------

const accountState = { data: null, editing: null };

function renderAccounts(data, { keepDraft = false } = {}) {
  accountState.data = data;
  const { gmail, credentials, redirectUri, activity } = data;
  const status = $("#gmailStatus");
  status.textContent = gmail.connected ? t("已连接 {0} · {1}", gmail.email, gmail.canSend ? t("可发申请邮件") : t("只读（未授权发送）")) : gmail.clientId ? t("未连接") : t("未设置");
  status.className = `badge ${gmail.connected ? (gmail.lastError ? "bad" : "done") : "waiting"}`;
  $("#gmailError").textContent = gmail.lastError ? t("{0} ({1})", gmail.lastError.message, formatTime(gmail.lastError.at)) : "";
  $("#gmailError").hidden = !gmail.lastError;
  // A value the user is typing is kept across refreshes.
  if (!keepDraft && document.activeElement !== $("#gmailClientId")) $("#gmailClientId").value = gmail.clientId;
  $("#gmailClientSecret").placeholder = gmail.hasClientSecret ? t("已保存（留空则不修改）") : "";
  $("#gmailRedirect").value = redirectUri;
  $("#connectGmail").textContent = gmail.connected ? t("重新连接") : t("连接 Gmail");
  $("#connectGmail").disabled = !gmail.hasClientSecret;
  $("#testGmail").disabled = !gmail.connected;
  $("#disconnectGmail").disabled = !gmail.connected;

  renderTelegram(data.telegram);

  $("#credentialCount").textContent = t("（{0} 个）", credentials.length);
  $("#credentialList").replaceChildren(...credentials.map(credentialItem));
  $("#accountActivity").replaceChildren(...activity.map(row =>
    el("li", {}, `${formatTime(row.at)} · ${state.agentNames[row.agent] ?? row.agent} · ${row.text}`)));
}

async function loadAccounts() {
  try {
    renderAccounts(await api("/api/accounts"));
  } catch (error) {
    toast(error.message, "error");
  }
}

function credentialItem(credential) {
  const secret = el("div", { class: "file-meta secret" });
  secret.hidden = true;
  const reveal = el("button", { type: "button", class: "link" }, t("显示密码"));
  reveal.addEventListener("click", () => withButton(reveal, async () => {
    if (!secret.hidden) {
      secret.hidden = true;
      reveal.textContent = t("显示密码");
      return;
    }
    const { password, previousPasswords } = await api("/api/accounts/credentials/reveal", { method: "POST", json: { id: credential.id } });
    secret.replaceChildren(t("密码：{0}", password), ...previousPasswords.map((old, index) => el("div", { class: "muted" }, t("旧密码 {0}：{1}", index + 1, old))));
    secret.hidden = false;
    reveal.textContent = t("隐藏密码");
  }));
  const source = credential.source === "agent" ? el("span", { class: "badge collecting" }, t("Agent 创建")) : null;
  return el(
    "li",
    {},
    el(
      "div",
      { class: "file-main" },
      el("div", { class: "file-name" }, credential.scope === "default" ? t("default（默认账号）") : credential.scope, " ", source),
      el("div", {}, credential.email),
      credential.note ? el("div", { class: "muted" }, credential.note) : null,
      el("div", { class: "file-meta" }, t("更新于 {0}", formatTime(credential.updatedAt)),
        credential.previousCount ? t(" · 历史密码 {0} 个", credential.previousCount) : "", " ", reveal),
      secret,
    ),
    el(
      "div",
      { class: "credential-actions" },
      el("button", { type: "button", class: "ghost small", onclick: () => openCredentialDialog(credential) }, t("修改")),
      el("button", { type: "button", class: "ghost small danger", onclick: (event) => removeCredential(event.currentTarget, credential) }, t("删除")),
    ),
  );
}

function removeCredential(button, credential) {
  if (!confirm(t("删除 {0} 的账号（{1}）？保存的密码会一起删除，无法恢复。", credential.scope, credential.email))) return;
  withButton(button, async () => {
    renderAccounts(await api("/api/accounts/credentials/delete", { method: "POST", json: { id: credential.id } }));
    toast(t("已删除。"));
  });
}

const credentialDialog = $("#credentialDialog");

function showCredentialError(message) {
  $("#credentialError").textContent = displayText(message) ?? "";
  $("#credentialError").hidden = !message;
}

function openCredentialDialog(credential = null) {
  accountState.editing = credential;
  $("#credentialTitle").textContent = credential ? t("修改账号") : t("添加账号");
  $("#credentialScope").value = credential?.scope ?? "";
  $("#credentialEmail").value = credential?.email ?? accountState.data?.gmail.email ?? "";
  $("#credentialPassword").value = "";
  $("#credentialPassword").required = !credential;
  $("#credentialPasswordHint").textContent = credential ? t("留空则保留原密码；改了密码时旧密码会保留在历史里。") : "";
  $("#credentialNote").value = credential?.note ?? "";
  showCredentialError(null);
  credentialDialog.showModal();
}

$("#addCredential").addEventListener("click", () => openCredentialDialog());
$("#cancelCredential").addEventListener("click", () => credentialDialog.close());

$("#credentialForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#saveCredential").disabled = true;
  showCredentialError(null);
  try {
    const data = await api("/api/accounts/credentials", {
      method: "POST",
      json: {
        id: accountState.editing?.id,
        scope: $("#credentialScope").value,
        email: $("#credentialEmail").value,
        password: $("#credentialPassword").value,
        note: $("#credentialNote").value,
      },
    });
    credentialDialog.close();
    renderAccounts(data);
    toast(t("账号已保存。"));
  } catch (error) {
    showCredentialError(error.message);
  } finally {
    $("#saveCredential").disabled = false;
  }
});

$("#saveGmailClient").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/gmail/client", {
      method: "POST",
      json: { clientId: $("#gmailClientId").value, clientSecret: $("#gmailClientSecret").value },
    }));
    $("#gmailClientSecret").value = "";
    toast(t("OAuth 客户端已保存。"));
  }),
);

$("#connectGmail").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    const { authUrl } = await api("/api/accounts/gmail/connect", { method: "POST" });
    window.open(authUrl, "_blank", "noopener");
    toast(t("请在新打开的 Google 页面里同意授权，完成后回到这里。"));
    // The consent page lands on this server; pick up the new connection when it does.
    const until = Date.now() + 5 * 60 * 1000;
    const poll = async () => {
      const data = await api("/api/accounts").catch(() => null);
      if (data) renderAccounts(data);
      if (data?.gmail.connected && data.gmail.connectedAt !== accountState.connectedBefore) {
        toast(t("Gmail 已连接：{0}", data.gmail.email));
        return;
      }
      if (Date.now() < until) setTimeout(poll, 3000);
    };
    accountState.connectedBefore = accountState.data?.gmail.connectedAt ?? null;
    setTimeout(poll, 3000);
  }),
);

$("#testGmail").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    const data = await api("/api/accounts/gmail/test", { method: "POST" });
    renderAccounts(data);
    toast(t("连接正常：{0}（共 {1} 封邮件）", data.profile.email, data.profile.messagesTotal ?? "?"));
  }),
);

$("#disconnectGmail").addEventListener("click", (event) => {
  if (!confirm(t("断开 Gmail？Agent 将不能再自己读取验证码。OAuth 客户端会保留，之后可以重新连接。"))) return;
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/gmail/disconnect", { method: "POST" }));
    toast(t("已断开。"));
  });
});

// ---- Telegram ---------------------------------------------------------------------------------

function renderTelegram(telegram) {
  const status = $("#telegramStatus");
  const who = telegram.chat ? (telegram.chat.username ? `@${telegram.chat.username}` : telegram.chat.name ?? t("你的账号")) : null;
  status.textContent = !telegram.configured ? t("未设置") : !telegram.receiving ? t("未在接收") : who ? t("已绑定 {0}", who) : t("@{0} 未绑定", telegram.botUsername);
  status.className = `badge ${telegram.lastError ? "bad" : telegram.receiving && who ? "done" : "waiting"}`;
  $("#telegramError").textContent = telegram.lastError ? t("{0} ({1})", telegram.lastError.message, formatTime(telegram.lastError.at)) : "";
  $("#telegramError").hidden = !telegram.lastError;
  $("#telegramToken").placeholder = telegram.configured ? t("已保存 @{0} 的令牌（留空则不修改）", telegram.botUsername) : "123456789:AAH…";
  $("#pairTelegram").textContent = who ? t("重新绑定") : t("绑定 Telegram");
  $("#pairTelegram").disabled = !telegram.receiving;
  $("#testTelegram").disabled = !who;
  $("#unpairTelegram").disabled = !who;
  $("#removeTelegram").disabled = !telegram.configured;
  $("#telegramScreenshots").disabled = !telegram.configured;
  $("#telegramScreenshots").checked = telegram.sendScreenshots;
  const muted = Boolean(telegram.mute);
  $("#telegramMuteState").textContent = muted
    ? (telegram.mute.until ? t("通知已静音，到 {0} 自动恢复。", formatTime(telegram.mute.until)) : t("通知已静音，直到你点「恢复通知」。"))
    : t("通知正常发送。");
  $("#unmuteTelegram").hidden = !muted;
  for (const button of document.querySelectorAll("#telegramMuteActions [data-mute-minutes], #telegramMuteActions [data-mute-forever]")) {
    button.hidden = muted;
    button.disabled = !who;
  }
  for (const box of document.querySelectorAll("#telegramNotify [data-notify]")) {
    box.checked = telegram.notify[box.dataset.notify] !== false;
    box.disabled = !telegram.configured;
  }
  const pairing = $("#telegramPairing");
  pairing.hidden = !telegram.pairing;
  if (telegram.pairing) {
    pairing.replaceChildren(t("在手机或电脑上打开这个链接，在 Telegram 里点「开始」："), el("a", { href: telegram.pairing.link, target: "_blank", rel: "noopener noreferrer" }, telegram.pairing.link),
      t("；或者在机器人对话里发送 "), el("code", {}, telegram.pairing.command), t("。{0} 前有效，只能用一次。", formatTime(telegram.pairing.expiresAt)));
  }
}

$("#saveTelegramToken").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/telegram/bot", { method: "POST", json: { token: $("#telegramToken").value } }));
    $("#telegramToken").value = "";
    toast(t("已保存机器人 @{0}，下一步点「绑定 Telegram」。", accountState.data.telegram.botUsername));
  }),
);

$("#pairTelegram").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    const pairedBefore = accountState.data?.telegram.chat?.pairedAt ?? null;
    renderAccounts(await api("/api/accounts/telegram/pair", { method: "POST" }));
    // The bot takes the link's /start message itself; pick up the pairing when it does.
    const until = Date.now() + 10 * 60 * 1000;
    const poll = async () => {
      const data = await api("/api/accounts").catch(() => null);
      if (data) renderAccounts(data);
      if (data?.telegram.chat && data.telegram.chat.pairedAt !== pairedBefore) {
        toast(t("Telegram 已绑定，机器人已经给你发了说明。"));
        return;
      }
      if (Date.now() < until && data?.telegram.pairing) setTimeout(poll, 3000);
    };
    setTimeout(poll, 3000);
  }),
);

$("#testTelegram").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/telegram/test", { method: "POST" }));
    toast(t("测试消息已发出，请看 Telegram。"));
  }),
);

$("#telegramScreenshots").addEventListener("change", (event) => {
  const box = event.currentTarget;
  withButton(box, async () => {
    renderAccounts(await api("/api/accounts/telegram/settings", { method: "POST", json: { sendScreenshots: box.checked } }));
  });
});

for (const box of document.querySelectorAll("#telegramNotify [data-notify]")) {
  box.addEventListener("change", () => withButton(box, async () => {
    renderAccounts(await api("/api/accounts/telegram/settings", { method: "POST", json: { notify: { [box.dataset.notify]: box.checked } } }));
  }));
}

for (const button of document.querySelectorAll("#telegramMuteActions [data-mute-minutes], #telegramMuteActions [data-mute-forever]")) {
  button.addEventListener("click", (event) => withButton(event.currentTarget, async () => {
    const mute = button.dataset.muteMinutes ? { minutes: Number(button.dataset.muteMinutes) } : { forever: true };
    renderAccounts(await api("/api/accounts/telegram/settings", { method: "POST", json: { mute } }));
    toast(t("Telegram 通知已静音。"));
  }));
}

$("#unmuteTelegram").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/telegram/settings", { method: "POST", json: { mute: false } }));
    toast(t("已恢复 Telegram 通知。"));
  }),
);

$("#unpairTelegram").addEventListener("click", (event) => {
  if (!confirm(t("解除绑定？Auto_Job 将不再给这个 Telegram 账号发消息，也不再接受它的回复。机器人令牌会保留，之后可以重新绑定。"))) return;
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/telegram/unpair", { method: "POST" }));
    toast(t("已解除绑定。"));
  });
});

$("#removeTelegram").addEventListener("click", (event) => {
  if (!confirm(t("删除机器人？会删除保存的令牌和绑定。要彻底停用这个机器人，请再到 BotFather 里删除它。"))) return;
  withButton(event.currentTarget, async () => {
    renderAccounts(await api("/api/accounts/telegram/remove", { method: "POST" }));
    toast(t("已删除。"));
  });
});

// ---- CLI update -------------------------------------------------------------------------------

const UPDATE_POLL_MS = 1500;
let updateTimer;
let currentUpdate;

function updateSummary(update) {
  return update.results
    .map((result) => {
      const name = state.agentNames[result.agent] ?? result.agent;
      if (result.status === "updated") return `${name} ${result.before ?? t("未知")} → ${result.after ?? t("未知")}`;
      if (result.status === "unchanged") return t("{0} 版本未变化（{1}）", name, result.after ?? t("未知"));
      if (result.status === "failed") return t("{0} 更新失败", name);
      if (result.status === "manual") return t("{0} 需要手动更新", name);
      return t("{0} 未安装", name);
    })
    .join("；");
}

function renderUpdate(update) {
  currentUpdate = update;
  const running = update.status === "running";
  $("#updateAgents").disabled = running;
  $("#updateAgents").textContent = running ? t("更新中…") : t("更新 CLI");
}

/** Follows a running update until it ends, then reports the outcome once. */
async function watchUpdate() {
  clearTimeout(updateTimer);
  try {
    const update = await api("/api/agents/update");
    renderUpdate(update);
    if (update.status === "running") {
      updateTimer = setTimeout(watchUpdate, UPDATE_POLL_MS);
      return;
    }
    const failed = update.results.some((result) => result.status === "failed");
    const needsLook = failed || update.results.some((result) => result.status === "manual");
    toast(`${updateSummary(update)}${needsLook ? t("。详情见右侧终端。") : ""}`, failed ? "error" : "info");
    // A fresh install may now be found, and the new version applies to the next session.
    state.agents = (await api("/api/state")).agents;
    renderAgentPicker();
  } catch (error) {
    renderUpdate({ status: "idle" });
    toast(error.message, "error");
  }
}

$("#updateAgents").addEventListener("click", async () => {
  if (state.session.running || state.session.transitioning) {
    toast(t("请先点击右侧「停止」结束当前 Agent 会话，再更新。"), "error");
    return;
  }
  if (!confirm(t("更新已安装的 Agent CLI？\n\nCodex 通过 npm 更新项目内的版本，Claude Code 和 Google Antigravity 使用各自的更新命令。更新进度显示在右侧终端，期间暂停启动新会话。"))) return;
  try {
    renderUpdate(await api("/api/agents/update", { method: "POST", json: {} }));
    setCollapsed(false);
    watchUpdate();
  } catch (error) {
    toast(error.message, "error");
  }
});

// ---- Quit -------------------------------------------------------------------------------------

$("#quitApp").addEventListener("click", (event) =>
  withButton(event.currentTarget, async () => {
    const busy = state.session.running || state.session.transitioning;
    const warning = busy
      ? t("当前 Agent 会话会被结束；进行中的搜索不会自动交接，投递队列会暂停（之后可以继续）。\n\n")
      : "";
    if (!confirm(t("退出 Auto_Job？\n\n{0}将关闭后台服务。再次使用时双击「start-background.vbs」。", warning))) return;
    await api("/api/quit", { method: "POST" });
    quitting = true;
    $("#quitScreen").hidden = false;
  }),
);

// ---- Start ------------------------------------------------------------------------------------

function renderLanguage() {
  localizePage();
  const button = $("#toggleLanguage");
  const english = locale === ENGLISH;
  button.textContent = english ? "Chinese" : "English";
  button.lang = "en-US";
  button.title = english ? t("切换至中文") : t("切换至英文");
  for (const id of ["resumeFile", "referenceFile"]) showSelectedFile($(`#${id}`));
}

async function saveLanguage() {
  await api("/api/preferences/language", { method: "POST", json: { locale } });
}

$("#toggleLanguage").addEventListener("click", () => {
  setLocale(locale === "en-US" ? "zh-CN" : "en-US");
  save("language", locale);
  renderLanguage();
  redrawTerminal();
  $("#toast").hidden = true;
  void saveLanguage().catch(error => toast(error.message, "error"));

  // Redraw from loaded data while keeping the user's editable form inputs.
  renderAgentPicker();
  if (currentUpdate) renderUpdate(currentUpdate);
  setSession(state.session, sessionStatusMessage);
  setCollapsed($("#terminalPanel").classList.contains("collapsed"));
  const customOption = $("#board").querySelector(`option[value="${CUSTOM_BOARD}"]`);
  if (customOption) customOption.textContent = t("其他网站（填写网址）");
  renderQueryHistory();

  renderRunList();
  if (renderedRun?.id === state.selectedRun) renderRun(renderedRun);
  else if (!state.selectedRun) renderRunDetail();
  if (renderedExcludedKey) renderExcluded(state.excludedJobs);

  if (applicationRenderKey) {
    $("#applicationRunFilter").options[0].textContent = t("全部搜索记录");
    renderApplicationMaterials();
    renderApplicationCandidates();
    renderApplicationProgress();
    renderSubmittedApplications();
    renderFinishedApplications();
    void refreshApplications();
  }
  if (qaState.data) {
    buildQaManual();
    renderQa();
  }
  if (reference.limits) renderReference();
  if (resumeFiles) renderResumeList(resumeFiles);
  if (accountState.data) renderAccounts(accountState.data, { keepDraft: true });
  for (const id of ["referenceError", "credentialError"]) $(`#${id}`).textContent = displayText($(`#${id}`).textContent);
});

setLocale(load("language", null));

async function init() {
  const data = await api("/api/state");
  const storedLanguage = load("language", null);
  setLocale(storedLanguage ?? data.locale);
  renderLanguage();
  if (storedLanguage && data.locale !== locale) void saveLanguage().catch(error => toast(error.message, "error"));
  state.agents = data.agents;
  state.agentNames = data.agentNames;
  state.boards = data.boards;
  $("#contextNotice").hidden = data.hasContext;
  renderAgentPicker();
  renderUpdate(data.update);
  if (data.update.status === "running") watchUpdate();
  renderBoards();
  $("#query").value = load("query", "");
  renderQueryHistory();
  importPastQueries();
  $("#maxJobs").value = load("maxJobs", 30);
  $("#companyApplicationLimit").value = load("companyApplicationLimit", 0);
  const screeningLimit = $("#companyScreeningLimit");
  screeningLimit.value = load("companyScreeningLimit", screeningLimit.defaultValue);

  const width = load("terminalWidth", null);
  if (width) setTerminalWidth(width);
  setCollapsed(load("collapsed", false));
  showTab(load("tab", "search"));
  setSession(data.session);
  connect();

  if (!Object.values(state.agents).some(Boolean)) {
    toast(t("没有找到可用的 Agent CLI。请先安装其中一个，再重新打开界面。"), "error");
  }
}

init().catch((error) => { renderLanguage(); toast(error.message, "error"); });
