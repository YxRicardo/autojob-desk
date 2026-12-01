import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { AccountStore } from "../scripts/account-store.mjs";
import { chunkText, cleanBotToken, reviewText, startCode } from "../scripts/telegram.mjs";
import { lastAssistantText, turnEvent } from "../scripts/agent-turn.mjs";
import { readApplicationJson, requestSubmit, writeApplicationJson } from "../scripts/applications.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { agentArgs } from "../ui/agent.mjs";
import { createApp } from "../ui/server.mjs";
import { isTyping, TelegramBridge, terminalLine } from "../ui/telegram-bridge.mjs";
import { prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";

// A local fake Telegram and invented chats only: no real bot, chat or job is touched.
const root = resolve("runs", `.telegram-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });

const TOKEN = "123456789:" + "A".repeat(39);
const USER = 5550001;
const STRANGER = 5550002;

async function fakeTelegram() {
  const state = { updates: [], nextUpdate: 1, messageId: 100, sent: [], buttons: [], answers: [], media: [], calls: [] };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const reply = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url, "http://fake").pathname);
    if (!match || match[1] !== TOKEN) return reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
    const method = match[2];
    let params = {};
    if (String(req.headers["content-type"]).startsWith("application/json")) params = JSON.parse(body.toString("utf8") || "{}");
    else if (body.length) {
      const form = await new Response(body, { headers: { "content-type": req.headers["content-type"] } }).formData();
      params = Object.fromEntries([...form.keys()].map(key => [key, form.get(key)]));
    }
    state.calls.push(method);
    const ok = result => reply(200, { ok: true, result });
    if (method === "getMe") return ok({ id: 4242, is_bot: true, username: "fixture_bot" });
    if (method === "deleteWebhook") return ok(true);
    if (method === "getUpdates") {
      state.updates = state.updates.filter(update => update.update_id >= (params.offset ?? 0));
      return ok(state.updates);
    }
    if (method === "sendMessage") {
      const message = { message_id: ++state.messageId, chat: { id: params.chat_id }, text: params.text, reply_markup: params.reply_markup,
        reply_parameters: params.reply_parameters };
      state.sent.push(message);
      return ok(message);
    }
    if (method === "editMessageReplyMarkup") { state.buttons.push(params); return ok(true); }
    if (method === "answerCallbackQuery") { state.answers.push(params); return ok(true); }
    if (["sendMediaGroup", "sendPhoto", "sendDocument"].includes(method)) {
      state.media.push({ method, media: params.media ? JSON.parse(params.media) : null, file: params.file0 ?? params.photo ?? params.document });
      return ok([]);
    }
    return reply(400, { ok: false, error_code: 400, description: `unknown method ${method}` });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const push = update => state.updates.push({ update_id: state.nextUpdate++, ...update });
  const message = (from, text, extra = {}) => {
    const sent = { message_id: ++state.messageId, date: Math.floor(Date.now() / 1000), chat: { id: from, type: "private" },
      from: { id: from, first_name: "Fixture", username: from === USER ? "fixture_user" : "someone_else" }, text, ...extra };
    push({ message: sent });
    return sent;
  };
  const press = (from, data, messageId) => push({ callback_query: { id: `cb-${state.nextUpdate}`, from: { id: from },
    message: { message_id: messageId, chat: { id: from } }, data } });
  return { state, server, push, message, press, endpoint: `http://127.0.0.1:${server.address().port}` };
}

async function waitFor(check, what, ms = 4000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, 20));
  }
}
const lastText = telegram => telegram.state.sent.at(-1)?.text ?? "";
const buttonData = (message, label) => message.reply_markup.inline_keyboard.flat().find(button => button.text === label).callback_data;

test("helpers: token format, /start codes, long texts and the review as read on a phone", () => {
  assert.equal(cleanBotToken(` ${TOKEN} `), TOKEN);
  assert.throws(() => cleanBotToken("not-a-token"), /格式不对/);
  assert.equal(startCode("/start AbC_12-xyz"), "AbC_12-xyz");
  assert.equal(startCode("/start@fixture_bot AbC_12-xyz"), "AbC_12-xyz");
  assert.equal(startCode("/start"), null);
  const parts = chunkText(Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(100)}`).join("\n"), 1000);
  assert.ok(parts.length > 1 && parts.every(part => part.length <= 1020));
  assert.match(parts[0], /^\(1\/\d+\)\n/);
  assert.deepEqual(chunkText("short"), ["short"]);
  const text = reviewText({ resumeFile: "resume.pdf", resumeVersion: "v1", warnings: ["Check the salary."], steps: [{ title: "Basics", fields: [
    { question: "Why us?", required: true, value: "Invented motivation", origin: "generated" },
    { question: "Name", required: true, value: "Fictional Candidate", origin: "question_bank" },
    { question: "Gender", required: false, value: null, origin: "left_blank" }] }] }, { title: "Engineer", company: "Fictional Labs", url: "https://example.invalid/job" });
  assert.match(text, /需要你审核：Engineer · Fictional Labs/);
  assert.match(text, /Why us\?（必填）\n {2}= Invented motivation\n {2}来源：Agent 撰写【请留意】/);
  assert.match(text, /来源：问答库\n/);
  assert.match(text, /= （留空）/);
  assert.match(text, /- Check the salary\./);
  assert.match(text, /专属简历：resume\.pdf（v1）/);
  // A queue that does not tailor uploads its base resume: there is no tailored version to name.
  const base = reviewText({ resumeFile: "Resume.pdf", resumeVersion: "base", steps: [{ title: "Upload", fields: [
    { question: "Resume", required: true, value: "Resume.pdf", origin: "resume_file" }] }] }, { title: "Engineer", company: "Fictional Labs" }, { baseResume: true });
  assert.match(base, /上传简历：Resume\.pdf（基础简历，本队列不定制）/);
  assert.match(base, /来源：基础简历\n/);
  assert.doesNotMatch(base, /专属简历|（base）/);
  // A reply goes into the terminal as one line, without keys a TUI would act on.
  assert.equal(terminalLine("first line\nsecond\x1b[A line\t end"), "first line second [A line end");
  assert.equal(isTyping("\x1b[I"), false);
  assert.equal(isTyping("\x1b[12;40R"), false);
  assert.equal(isTyping("y"), true);
  assert.equal(isTyping("\r"), true);
});

test("the turn hook reads the final reply from Claude's transcript or Codex's notify payload", () => {
  const transcript = [
    { type: "user", message: { content: "Search for jobs" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash" }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "Which city do you prefer?" }] } },
    { type: "system", subtype: "stop_hook_summary" },
  ].map(row => JSON.stringify(row)).join("\n");
  assert.equal(lastAssistantText(transcript), "Which city do you prefer?");
  const path = join(root, "transcript.jsonl");
  writeFileSync(path, transcript);
  assert.deepEqual(turnEvent("claude", "stop", { transcript_path: path }), { kind: "stop", text: "Which city do you prefer?" });
  assert.deepEqual(turnEvent("claude", "stop", { last_assistant_message: "Done.", transcript_path: path }), { kind: "stop", text: "Done." });
  assert.deepEqual(turnEvent("claude", "notification", { message: "Claude needs your permission to use Bash", notification_type: "permission_prompt" }),
    { kind: "permission", text: "Claude needs your permission to use Bash" });
  assert.equal(turnEvent("claude", "notification", { message: "Authenticated", notification_type: "auth_success" }), null);
  assert.deepEqual(turnEvent("codex", "turn", { type: "agent-turn-complete", "last-assistant-message": "Need your salary." }), { kind: "stop", text: "Need your salary." });
  assert.equal(turnEvent("codex", "turn", { type: "something-else" }), null);
});

test("agent launches carry the turn hook: Claude through --settings, Codex through notify", () => {
  const dir = join(root, "launch");
  mkdirSync(dir, { recursive: true });
  const token = randomUUID();
  const claude = agentArgs("claude", dir, { browser: false, uiPort: 4321, notifyToken: token });
  const settings = JSON.parse(readFileSync(claude[claude.indexOf("--settings") + 1], "utf8"));
  assert.match(settings.hooks.Stop[0].hooks[0].command, new RegExp(`agent-turn\\.mjs" claude stop 4321 ${token}$`));
  assert.match(settings.hooks.Notification[0].hooks[0].command, /claude notification 4321/);
  // A variadic flag must still be followed by a single-value one, and the prompt goes last.
  assert.equal(claude.at(-2), "--permission-mode");
  const codex = agentArgs("codex", dir, { browser: true, uiPort: 4321, notifyToken: token });
  assert.ok(codex.some(arg => arg.startsWith("notify=[") && arg.includes("agent-turn.mjs") && arg.endsWith(`'4321','${token}']`)));
  assert.ok(agentArgs("codex", dir, { browser: false, notifyToken: token }).some(arg => arg.startsWith("notify=[")));
  assert.ok(!agentArgs("claude", dir, { browser: false }).includes("--settings"));
  assert.throws(() => agentArgs("codex", dir, { notifyToken: "not-a-uuid" }), /授权/);
});

test("bridge: a finished turn reaches the paired chat, and the reply is typed into that session only", async () => {
  const telegram = await fakeTelegram();
  const dir = join(root, "bridge");
  mkdirSync(dir, { recursive: true });
  const store = new AccountStore({ root: dir, key: randomBytes(32) });
  let current = { id: "session-1", agent: "codex", phase: "manual" };
  const typed = [];
  const keys = [];
  const bridge = new TelegramBridge({ store, root: dir, applications: { active: null }, workflow: { active: null }, runSummary: () => null,
    session: () => current, typeInto: (id, text) => current?.id === id && typed.push([id, text]) > 0, pressKey: (id, key) => keys.push([id, key]),
    endpoint: telegram.endpoint, pollSeconds: 0, quietMs: 60, permissionQuietMs: 30, log: error => console.error("BRIDGE", error) });
  try {
    await bridge.saveToken(TOKEN);
    assert.equal(store.telegramView().botUsername, "fixture_bot");
    assert.doesNotMatch(readFileSync(store.path, "utf8"), /AAFixture/);
    // Before pairing, nobody is answered beyond a hint, and a made-up code does nothing.
    telegram.message(STRANGER, "hello");
    await waitFor(() => /还没有绑定/.test(lastText(telegram)), "pairing hint");
    bridge.pair();
    const code = bridge.view().pairing.command.split(" ")[1];
    telegram.message(STRANGER, "/start wrong-code-123");
    await waitFor(() => /已失效/.test(lastText(telegram)), "refused code");
    telegram.message(USER, `/start ${code}`);
    await waitFor(() => store.telegramView().chat?.userId === USER, "pairing");
    assert.equal(bridge.view().pairing, null);
    // The link works once: someone else using it later is refused.
    // The refusal of the wrong code above already says 已失效, so wait for a new message, not for that text alone: on a busy
    // machine the reply to this one can arrive after the count below was taken.
    const repliesBefore = telegram.state.sent.length;
    telegram.message(STRANGER, `/start ${code}`);
    await waitFor(() => telegram.state.sent.length > repliesBefore && /已失效/.test(lastText(telegram)), "used code");
    assert.equal(store.telegramView().chat.userId, USER);
    const sentBefore = telegram.state.sent.length;
    telegram.message(STRANGER, "type this into the terminal");
    await new Promise(done => setTimeout(done, 200));
    assert.equal(telegram.state.sent.length, sentBefore);
    assert.deepEqual(typed, []);

    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Which city do you prefer?" });
    const question = await waitFor(() => telegram.state.sent.find(message => /【等你回复】/.test(message.text)), "turn report");
    assert.match(question.text, /Which city do you prefer\?/);
    telegram.message(USER, "Austin,\nTexas", { reply_to_message: { message_id: question.message_id } });
    await waitFor(() => typed.length === 1, "typed reply");
    assert.deepEqual(typed[0], ["session-1", "Austin, Texas"]);
    await waitFor(() => /已输入终端/.test(lastText(telegram)), "acknowledgement");

    // Typing at the computer within the quiet time, or a new session, means nothing is sent.
    const reports = () => telegram.state.sent.filter(message => /【等你回复】/.test(message.text)).length;
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Second question" });
    bridge.noteInput();
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Third question" });
    current = { id: "session-2", agent: "claude", phase: "screening" };
    await new Promise(done => setTimeout(done, 200));
    assert.equal(reports(), 1);
    // A reply to the old session's message is not typed into the new one.
    telegram.message(USER, "Austin again", { reply_to_message: { message_id: question.message_id } });
    await waitFor(() => /已经结束/.test(lastText(telegram)), "stale reply refusal");
    assert.equal(typed.length, 1);

    // A permission prompt is answered with its buttons; a text reply would land in the dialog, so it is refused.
    bridge.agentTurn({ sessionId: "session-2", kind: "permission", text: "Claude needs your permission to use Bash" });
    const prompt = await waitFor(() => telegram.state.sent.find(message => /【需要权限确认】/.test(message.text)), "permission prompt");
    telegram.message(USER, "yes");
    await waitFor(() => /请用那条消息下面的按钮/.test(lastText(telegram)), "text refused during permission");
    telegram.press(STRANGER, buttonData(prompt, "允许这一次"), prompt.message_id);
    await waitFor(() => telegram.state.answers.some(answer => /只有绑定的账号/.test(answer.text)), "stranger button refused");
    assert.deepEqual(keys, []);
    telegram.press(USER, buttonData(prompt, "允许这一次"), prompt.message_id);
    await waitFor(() => keys.length === 1, "key press");
    assert.deepEqual(keys[0], ["session-2", "1"]);
    // Each button works once.
    telegram.press(USER, buttonData(prompt, "允许这一次"), prompt.message_id);
    await waitFor(() => telegram.state.answers.some(answer => /已失效/.test(answer.text)), "used button");
    assert.equal(keys.length, 1);

    telegram.message(USER, "/status");
    await waitFor(() => /【状态】\nAgent：Claude Code · 二次筛选/.test(lastText(telegram)), "status");
    telegram.message(USER, "written while the server was down", { date: Math.floor(Date.now() / 1000) - 3600 });
    await waitFor(() => /没有运行（或重启）时发的/.test(lastText(telegram)), "old message refusal");
    current = null;
    telegram.message(USER, "anyone there?");
    await waitFor(() => /现在没有运行中的 Agent 会话/.test(lastText(telegram)), "no session");
    assert.equal(typed.length, 1);
  } finally {
    bridge.stop();
    telegram.server.close();
  }
});

test("bridge: a mute or a switched-off kind holds back what Auto_Job starts, never the user's replies", async () => {
  const telegram = await fakeTelegram();
  const dir = join(root, "mute");
  mkdirSync(dir, { recursive: true });
  const store = new AccountStore({ root: dir, key: randomBytes(32) });
  const freshQueue = () => ({ id: "q1", status: "running", autoSubmit: false, currentId: "i1", items: [
    { id: "i1", title: "First role", company: "Fictional Labs", status: "filling" },
    { id: "i2", title: "Second role", company: "Fictional Labs", status: "filling" }] });
  const applications = { active: freshQueue() };
  const current = { id: "session-1", agent: "codex", phase: "manual" };
  const typed = [];
  const bridge = new TelegramBridge({ store, root: dir, applications, workflow: { active: null }, runSummary: () => null,
    session: () => current, typeInto: (id, text) => typed.push([id, text]) > 0, pressKey: () => {},
    endpoint: telegram.endpoint, pollSeconds: 0, quietMs: 60, permissionQuietMs: 30, log: error => console.error("BRIDGE", error) });
  const count = pattern => telegram.state.sent.filter(message => pattern.test(message.text)).length;
  const settle = () => new Promise(done => setTimeout(done, 250));
  try {
    await bridge.saveToken(TOKEN);
    bridge.pair();
    telegram.message(USER, `/start ${bridge.view().pairing.command.split(" ")[1]}`);
    await waitFor(() => store.telegramView().chat?.userId === USER, "pairing");
    // The test drives the once-a-second look at the queue itself, so no event depends on when that timer fires.
    clearInterval(bridge.timer);
    await bridge.tick();

    // Everything is on until the user turns something off, and one setting does not reset another.
    assert.deepEqual(store.telegramView().notify, { review: true, permission: true, question: true, result: true, queue: true });
    assert.equal(store.telegramView().mute, null);
    assert.throws(() => bridge.saveSettings({ notify: { bogus: false } }), /未知的通知设置/);
    assert.throws(() => bridge.saveSettings({ notify: { result: "no" } }), /未知的通知设置/);
    for (const mute of [{ minutes: 0 }, { minutes: 1.5 }, { minutes: 8 * 24 * 60 }, {}, "yes"]) assert.throws(() => bridge.saveSettings({ mute }), /静音时长/);
    bridge.saveSettings({ sendScreenshots: false });
    bridge.saveSettings({ notify: { result: false } });
    bridge.saveSettings({ notify: { result: true } });
    assert.equal(store.telegramView().sendScreenshots, false);
    assert.equal(store.telegramView().notify.result, true);

    // Muted: a finished turn and a job result are not sent.
    bridge.saveSettings({ mute: { minutes: 60 } });
    assert.ok(Date.parse(bridge.view().mute.until) > Date.now() + 59 * 60000);
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Muted question" });
    applications.active.items[0].status = "applied";
    await bridge.tick();
    await settle();
    assert.equal(count(/【等你回复】|【已投递】/), 0);
    // A text reply is still typed, /status says why it is quiet, and the test message still goes out.
    telegram.message(USER, "typed while muted");
    await waitFor(() => typed.length === 1, "reply while muted");
    telegram.message(USER, "/status");
    await waitFor(() => /通知：已静音，到 /.test(lastText(telegram)), "status while muted");
    await bridge.test();
    assert.match(lastText(telegram), /测试消息/);

    // A prompt that was not announced is still open in the terminal: a text reply must not land in it.
    bridge.agentTurn({ sessionId: "session-1", kind: "permission", text: "Claude needs your permission to use Bash" });
    await settle();
    assert.equal(count(/【需要权限确认】/), 0);
    telegram.message(USER, "yes");
    await waitFor(() => /权限通知已静音或关闭/.test(lastText(telegram)), "reply refused during a silent permission prompt");
    assert.equal(typed.length, 1);
    bridge.noteInput();

    // Lifting the mute resumes notifications. What was dropped while muted is not sent afterwards.
    bridge.saveSettings({ mute: false });
    assert.equal(bridge.view().mute, null);
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Unmuted question" });
    applications.active.items[1].status = "applied";
    await bridge.tick();
    await waitFor(() => count(/【等你回复】/) === 1 && count(/【已投递】/) === 1, "notifications after the mute");
    assert.equal(count(/【已投递】First role/), 0);
    assert.match(telegram.state.sent.find(message => /【已投递】/.test(message.text)).text, /Second role/);

    // A mute that has run out is no mute.
    store.saveTelegramSettings({ mute: { until: new Date(Date.now() - 1000).toISOString() } });
    bridge.reload();
    assert.equal(bridge.view().mute, null);
    assert.equal(bridge.allows("question"), true);

    // Each kind has its own switch: the question kind off does not silence the others.
    bridge.saveSettings({ notify: { question: false } });
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Question while off" });
    await settle();
    assert.equal(count(/Question while off/), 0);
    telegram.message(USER, "/status");
    await waitFor(() => /已关闭的通知：等你回复\/处理\/验证码/.test(lastText(telegram)), "status lists the switched-off kind");
    bridge.agentTurn({ sessionId: "session-1", kind: "permission", text: "Claude needs your permission to use Bash" });
    await waitFor(() => count(/【需要权限确认】/) === 1, "permission prompt with its own switch on");
    bridge.noteInput();
    bridge.saveSettings({ notify: { question: true, permission: false } });
    bridge.agentTurn({ sessionId: "session-1", kind: "permission", text: "Second prompt" });
    await settle();
    assert.equal(count(/【需要权限确认】/), 1);
    bridge.noteInput();
    bridge.saveSettings({ notify: { permission: true } });

    // A review waiting while its kind is off is sent once the kind is on again; the queue's end follows its own switch.
    applications.active = freshQueue();
    Object.assign(applications.active.items[0], { status: "awaiting_review", review: { sha256: "a".repeat(64) } });
    bridge.saveSettings({ notify: { review: false, queue: false } });
    await bridge.tick();
    await settle();
    assert.equal(count(/【需要审核】/), 0);
    assert.equal(bridge.reviewsSent.size, 0);
    applications.active.status = "complete";
    await bridge.tick();
    await settle();
    assert.equal(count(/【投递队列已处理完成】/), 0);
    applications.active.status = "running";
    bridge.saveSettings({ notify: { review: true } });
    await bridge.tick();
    await waitFor(() => count(/【需要审核】/) === 1, "review after its kind is back on");
  } finally {
    bridge.stop();
    telegram.server.close();
  }
});

test("HTTP: a review is sent to the paired chat, and only its confirmed approve button allows the submit", async () => {
  const telegram = await fakeTelegram();
  const f = seedApplicationFixtures(join(root, "server"));
  const launches = [];
  const app = createApp({ root: f.root, port: 4243, secretKey: randomBytes(32), applicationLaunch: async (...args) => launches.push(args),
    telegram: { endpoint: telegram.endpoint, pollSeconds: 0, quietMs: 50 } });
  if (!app.server.listening) await once(app.server, "listening");
  const base = "http://127.0.0.1:4243";
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  try {
    assert.equal((await post("/api/accounts/telegram/bot", { token: TOKEN }, {})).status, 403);
    assert.equal((await post("/api/accounts/telegram/bot", { token: "nonsense" })).status, 409);
    assert.equal((await post("/api/accounts/telegram/pair")).status, 409);
    const saved = await (await post("/api/accounts/telegram/bot", { token: TOKEN })).json();
    assert.equal(saved.telegram.botUsername, "fixture_bot");
    assert.doesNotMatch(JSON.stringify(saved), /AAFixture/);
    const paired = await (await post("/api/accounts/telegram/pair")).json();
    assert.match(paired.telegram.pairing.link, /^https:\/\/t\.me\/fixture_bot\?start=/);
    telegram.message(USER, paired.telegram.pairing.command);
    await waitFor(() => /已绑定/.test(lastText(telegram)), "paired");
    assert.equal((await (await fetch(`${base}/api/accounts`)).json()).telegram.chat.userId, USER);
    assert.equal((await post("/api/accounts/telegram/test")).status, 200);
    assert.match(lastText(telegram), /测试消息/);

    // The CLI's turn report needs the current session's token; there is no session yet.
    assert.equal((await post("/api/internal/agent-turn", { token: randomUUID(), kind: "stop", text: "x" }, {})).status, 403);
    assert.equal((await post("/api/internal/agent-turn", { token: randomUUID(), kind: "stop", text: "x" }, { origin: "https://evil.example" })).status, 403);

    const fingerprint = (await (await fetch(`${base}/api/applications`)).json()).candidates.find(row => row.key === "priority").fingerprint;
    assert.equal((await post("/api/applications/start", { selections: [{ runId: f.runId, key: "priority", fingerprint }], agent: "codex",
      materials: applicationMaterials(f.root) })).status, 200);
    const queue = app.applications.active; const item = queue.items[0];
    const dir = join(f.root, "runs", queue.id);
    const env = { AUTO_JOB_APPLICATION_TOKEN: item.token, AUTO_JOB_SESSION_TOKEN: launches.at(-1)[2].authToken, AUTO_JOB_UI_PORT: "4243" };
    prepareFixtureResume(dir, env);
    const { reviewSha256 } = prepareFixtureReview(dir, env);
    await app.applications.tick();
    const card = await waitFor(() => telegram.state.sent.find(message => /^【需要审核】/.test(message.text)), "review buttons");
    assert.ok(telegram.state.sent.some(message => /Full name（必填）\n {2}= Fictional Candidate/.test(message.text)));
    await waitFor(() => telegram.state.media.length === 1, "screenshot");
    assert.equal(telegram.state.media[0].method, "sendPhoto");
    // Not approved yet: the worker cannot submit.
    await assert.rejects(requestSubmit(dir, env), /尚未在自动投递界面获得用户对当前审核稿的批准/);

    // Someone else pressing the button does nothing.
    telegram.press(STRANGER, buttonData(card, "批准提交"), card.message_id);
    await waitFor(() => telegram.state.answers.some(answer => /只有绑定的账号/.test(answer.text)), "stranger refused");
    // The first press only asks for confirmation; cancel brings the four buttons back.
    telegram.press(USER, buttonData(card, "批准提交"), card.message_id);
    const confirm = await waitFor(() => telegram.state.buttons.at(-1)?.reply_markup.inline_keyboard.flat().find(button => button.text === "确认批准提交"), "confirm button");
    assert.equal(app.applications.active.items[0].status, "awaiting_review");
    await assert.rejects(requestSubmit(dir, env), /尚未/);
    telegram.press(USER, confirm.callback_data, card.message_id);
    await waitFor(() => app.applications.active.items[0].status === "approved", "approval");
    await waitFor(() => /^已批准/.test(lastText(telegram)), "approval notice");
    assert.equal(app.applications.active.items[0].review.sha256, reviewSha256);
    assert.equal((await requestSubmit(dir, env)).status, "submitting");
    assert.equal(readApplicationJson(join(dir, "application-queue.json")).items[0].status, "submitting");
    // The used confirmation cannot approve again.
    telegram.press(USER, confirm.callback_data, card.message_id);
    await waitFor(() => telegram.state.answers.filter(answer => /已失效/.test(answer.text)).length === 1, "used confirmation");
  } finally {
    await app.close();
    telegram.server.close();
  }
});

test("bridge: the agent stopped on purpose for a hand-filled job is not reported as waiting for an answer", async () => {
  const telegram = await fakeTelegram();
  const dir = join(root, "manual");
  mkdirSync(dir, { recursive: true });
  const store = new AccountStore({ root: dir, key: randomBytes(32) });
  const applications = { active: { id: "q1", status: "running", autoSubmit: false, currentId: "i1", items: [
    { id: "i1", title: "First role", company: "Fictional Labs", status: "manual", reason: "你已接管" }] } };
  const current = { id: "session-1", agent: "codex", phase: "application", application: { batchId: "q1", itemId: "i1" } };
  const bridge = new TelegramBridge({ store, root: dir, applications, workflow: { active: null }, runSummary: () => null,
    session: () => current, typeInto: () => true, pressKey: () => {},
    endpoint: telegram.endpoint, pollSeconds: 0, quietMs: 60, permissionQuietMs: 30, log: error => console.error("BRIDGE", error) });
  const count = pattern => telegram.state.sent.filter(message => pattern.test(message.text)).length;
  try {
    await bridge.saveToken(TOKEN);
    bridge.pair();
    telegram.message(USER, `/start ${bridge.view().pairing.command.split(" ")[1]}`);
    await waitFor(() => store.telegramView().chat?.userId === USER, "pairing");
    clearInterval(bridge.timer);
    // The agent's last turn ends (it was interrupted and told to stay away): the user is working in the browser, nobody is asked.
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "已停止" });
    bridge.agentTurn({ sessionId: "session-1", kind: "idle", text: "" });
    await new Promise(done => setTimeout(done, 300));
    assert.equal(count(/【等你回复】/), 0);
    // Once the user has said how it went and the next job's agent stops for a question, the chat hears about it again.
    applications.active.items[0].status = "filling";
    bridge.agentTurn({ sessionId: "session-1", kind: "stop", text: "Which city do you prefer?" });
    await waitFor(() => count(/【等你回复】/) === 1, "report for an ordinary job");
    telegram.message(USER, "/status");
    await waitFor(() => /填写中/.test(lastText(telegram)), "status");
    applications.active.items[0].status = "manual";
    telegram.message(USER, "/status");
    await waitFor(() => /手动填写中/.test(lastText(telegram)), "status of a hand-filled job");
  } finally {
    bridge.stop();
    telegram.server.close();
  }
});
