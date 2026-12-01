// The user's paired Telegram chat as a second place to answer the agent. The UI server, never an agent, sends what waits
// for the user (a question at the end of a turn, a permission prompt, a pre-submit review, an emailed code) and takes back
// replies, which are typed into the terminal like the user's own typing, and button presses, which do exactly what the
// page's buttons do. A text reply is never an approval: only the approve button, confirmed a second time, approves.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { BASE_RESUME_VERSION, verifiedReview } from "../scripts/applications.mjs";
import { chunkText, cleanBotToken, clip, reviewText, startCode, TelegramApi, TELEGRAM_ENDPOINT, TelegramError } from "../scripts/telegram.mjs";
import { AGENTS } from "./agent.mjs";
import { CHINESE, ENGLISH } from "./public/language.js";
import { displayText } from "./public/i18n.js";

// A pairing link shown in the page works once, for this long.
const PAIR_MS = 10 * 60 * 1000;
// An agent that ended its turn is reported only when nothing happened for this long after: a search hands over to the
// screening session, and a user at the computer answers in the terminal, within a few seconds.
const TURN_QUIET_MS = 6000;
const PERMISSION_QUIET_MS = 3000;
const BUTTON_MS = 24 * 60 * 60 * 1000;
const POLL_SECONDS = 50;
const REMEMBERED_MESSAGES = 200;

const PHASES = { initial: "搜索·初次匹配", screening: "二次筛选", application: "自动投递", manual: "手动会话" };
const QUEUE_STATUS = { running: "进行中", paused: "已暂停", complete: "已处理完成", cancelled: "已结束" };
const APPLY_STATUS = { queued: "排队中", tailoring: "定制简历中", checking: "简历复核中", filling: "填写中", waiting: "等待你处理",
  awaiting_review: "等待你审核", approved: "已批准 · 待提交", submitting: "提交确认中", applied: "已投递", failed: "失败", skipped: "已跳过",
  needs_user: "需补充信息", uncertain: "提交结果待核实", cancelled: "已取消", deferred: "稍后处理", manual: "手动填写中" };
const OUTCOMES = { applied: "已投递", failed: "投递失败", needs_user: "需要补充信息", uncertain: "提交结果待核实" };
// The kinds of notification the page can switch off (account-store TELEGRAM_EVENTS), and the longest temporary mute.
const EVENT_LABELS = { review: "申请审核稿", permission: "权限确认", question: "等你回复/处理/验证码", result: "每个职位的投递结果", queue: "队列和搜索结束" };
const MAX_MUTE_MINUTES = 7 * 24 * 60;

const HELP = [
  "Auto_Job 会在这里通知你：",
  "- Agent 停下来等你回复时：回复那条消息（或直接发消息），文字会输入到终端，和你在电脑上打字一样。",
  "- 申请表填好、等你审核时：发来每一步的字段和截图，用按钮批准、要求修改、稍后处理或不投递。批准需要再点一次确认。",
  "- 网站在最终提交后要求邮箱验证码、Agent 没能自己从邮箱读到时：在电脑的 Chrome 里输入后，点「我已输入验证码」。",
  "- 每个职位的投递结果、队列和搜索结束时也会通知。",
  "",
  "发 /status 查看当前状态。文字回复永远不算批准提交，只有批准按钮算。图形验证码和手机两步验证仍需要在电脑上（或用远程桌面）完成。",
  "通知可以在 Auto_Job「个人资料」的 Telegram 卡片里临时静音，或按类型关闭；静音和关闭只影响 Auto_Job 主动发来的通知，你的回复和已发出的按钮照常有效。",
].join("\n");
const ENGLISH_HELP = [
  "AutoJob sends agent questions, application reviews, verification prompts and workflow results here.",
  "Reply to send text to the current agent session. Approve or skip with the buttons and confirm your choice.",
  "Use /status for updates. Complete CAPTCHAs and two-step verification on the computer.",
  "Manage notification types and muting in the Telegram settings under Profile.",
].join("\n");

/** A mute holds while it has no end or its end is still ahead. */
export function muteActive(mute, now = Date.now()) {
  if (!mute) return false;
  if (mute.until === null) return true;
  const end = Date.parse(mute.until);
  return Number.isFinite(end) && now < end;
}

const sleep = (ms, signal) => new Promise(done => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});

/** What a Telegram reply may type into the terminal: one line, no control characters that a TUI would read as keys. */
export function terminalLine(text) {
  return String(text ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
}

/** Input from the page's terminal that the user typed, not a reply the terminal sends by itself (focus, cursor reports). */
export function isTyping(data) {
  return typeof data === "string" && data !== "" && !/^(?:\x1b\[[0-9;?]*[A-Za-z~]|\x1b\][^\x07]*\x07|\x1bO[A-Za-z])+$/.test(data);
}

export class TelegramBridge {
  /**
   * session(): the running agent session ({ id, agent, phase, application }) or null; typeInto and pressKey write to it
   * only while it is still that session. endpoint, fetch and the timings let tests use a local fake Telegram.
   */
  constructor({ store, root, applications, workflow, session, typeInto, pressKey, runSummary, endpoint = TELEGRAM_ENDPOINT, fetch = globalThis.fetch,
    pollSeconds = POLL_SECONDS, quietMs = TURN_QUIET_MS, permissionQuietMs = PERMISSION_QUIET_MS, log = error => console.error(error),
    locale = () => CHINESE }) {
    Object.assign(this, { store, root, applications, workflow, session, typeInto, pressKey, runSummary, endpoint, fetch, pollSeconds, quietMs, permissionQuietMs, log, locale });
    this.generation = 0;
    this.config = null;
    this.api = null;
    this.pairing = null;
    // Buttons and the replies they wait for live only in this process: a restart voids every pending approval anyway.
    this.buttons = new Map();
    this.prompts = new Map();
    this.messages = new Map();
    this.pending = null;
    this.permission = null;
    this.notified = null;
    this.lastInputAt = 0;
    this.seen = null;
    this.reviewsSent = new Set();
    this.openReviews = new Map();
  }

  label(text) {
    return displayText(text, this.locale(), "See AutoJob for details.");
  }

  localizedNotice(text) {
    if (this.locale() !== ENGLISH) return text;
    return text.split("\n").map(line => {
      const badge = line.match(/^【([^】]+)】(.*)$/);
      if (!badge) return this.label(line);
      const details = badge[2].split(" · ").map(part => this.label(part)).join(" · ");
      return `[${this.label(badge[1])}]${details ? ` ${details}` : ""}`;
    }).join("\n");
  }

  help() { return this.locale() === ENGLISH ? ENGLISH_HELP : HELP; }

  // ---- Setup from the page --------------------------------------------------------------------

  view() {
    const saved = this.store.telegramView();
    const pairing = this.pairing && Date.now() < this.pairing.expiresAt ? this.pairing : null;
    // An ended mute is shown as none: it was only a stored time.
    return { ...saved, mute: muteActive(saved.mute) ? saved.mute : null, receiving: Boolean(this.api),
      pairing: pairing && { link: `https://t.me/${saved.botUsername}?start=${pairing.code}`, command: `/start ${pairing.code}`, expiresAt: new Date(pairing.expiresAt).toISOString() } };
  }
  async saveToken(raw) {
    const token = cleanBotToken(raw);
    const me = await new TelegramApi({ token, endpoint: this.endpoint, fetch: this.fetch }).getMe();
    if (!me?.is_bot || !me.username) throw new TelegramError("这个令牌不属于机器人账号。", { status: 400 });
    this.store.saveTelegramBot({ token, botId: me.id, botUsername: me.username });
    this.pairing = null;
    this.start();
  }
  pair() {
    if (!this.api) throw new TelegramError(this.store.telegramView().lastError?.message ?? "请先保存机器人令牌。", { status: 409 });
    this.pairing = { code: randomBytes(12).toString("base64url"), expiresAt: Date.now() + PAIR_MS };
  }
  unpair() {
    this.store.saveTelegramChat(null);
    this.reload();
    this.seen = null;
  }
  /**
   * sendScreenshots, notify ({ kind: boolean }) and mute change only when given. mute: false lifts it, { minutes } mutes for that
   * long (up to a week), { forever: true } until it is lifted.
   */
  saveSettings({ sendScreenshots, notify, mute } = {}) {
    let saved;
    if (mute !== undefined) {
      if (mute === false || mute === null) saved = null;
      else if (mute?.forever === true) saved = { until: null };
      else if (Number.isInteger(mute?.minutes) && mute.minutes >= 1 && mute.minutes <= MAX_MUTE_MINUTES) {
        saved = { until: new Date(Date.now() + mute.minutes * 60000).toISOString() };
      } else throw new Error("静音时长不对：请选择 1 分钟到 7 天，或一直静音。");
    }
    this.store.saveTelegramSettings({ sendScreenshots, notify, mute: saved });
    this.reload();
  }
  /** Whether Auto_Job may start a message of this kind now. Replies, button answers and the test message are never held back. */
  allows(kind) {
    return Boolean(this.chat()) && !muteActive(this.config.mute) && this.config.notify[kind] !== false;
  }
  remove() {
    this.stop();
    this.pairing = null;
    this.store.removeTelegram();
    this.config = null;
  }
  async test() {
    if (!this.chat()) throw new TelegramError("还没有绑定你的 Telegram 账号：请先点「绑定 Telegram」。", { status: 409 });
    await this.send(`${this.locale() === ENGLISH ? "Test message: AutoJob can send you notifications." : "测试消息：Auto_Job 可以给你发消息了。"}\n\n${this.help()}`);
  }

  // ---- Receiving --------------------------------------------------------------------------------

  /** Begins (or begins again, with the saved token) taking messages from Telegram. Only the server that owns the data root calls it. */
  start() {
    this.stop();
    this.reload();
    if (!this.config) return;
    const generation = ++this.generation;
    this.api = new TelegramApi({ token: this.config.token, endpoint: this.endpoint, fetch: this.fetch });
    this.abort = new AbortController();
    void this.poll(generation, this.abort.signal);
    this.timer = setInterval(() => void this.tick().catch(this.log), 1000);
    this.timer.unref?.();
  }
  stop() {
    this.generation++;
    this.api = null;
    this.abort?.abort();
    clearInterval(this.timer);
    clearTimeout(this.pending?.timer);
    this.pending = null;
  }
  reload() {
    this.config = this.store.telegramSecrets();
  }
  chat() {
    return this.config?.chat ?? null;
  }
  async poll(generation, signal) {
    // Messages sent while this server was not running are not acted on: the session they answered is gone.
    const since = Math.floor(Date.now() / 1000);
    const api = this.api;
    let offset;
    let failures = 0;
    let healthy = false;
    // getUpdates is refused while a webhook is set on the bot.
    try { await api.call("deleteWebhook", {}, { signal }); } catch { /* getUpdates reports any real problem. */ }
    while (generation === this.generation) {
      try {
        const updates = await api.getUpdates({ offset, timeout: this.pollSeconds }, signal);
        if (generation !== this.generation) return;
        if (!healthy) { healthy = true; failures = 0; this.store.telegramError(null); }
        for (const update of updates) {
          offset = update.update_id + 1;
          try { await this.handle(update, since); } catch (error) { this.log(error); }
        }
        if (!updates.length && this.pollSeconds === 0) await sleep(50, signal);
      } catch (error) {
        if (generation !== this.generation || error.name === "AbortError") return;
        healthy = false;
        failures++;
        this.store.telegramError(error.message);
        if (error.code === 401 || error.code === 404) { if (generation === this.generation) this.api = null; return; }
        await sleep(error.retryAfter ? error.retryAfter * 1000 : Math.min(60000, 1000 * 2 ** Math.min(failures, 6)), signal);
      }
    }
  }
  async handle(update, since) {
    if (update.callback_query) return this.onButton(update.callback_query);
    const message = update.message;
    if (message?.chat?.type !== "private") return;
    const text = String(message.text ?? "").trim();
    const code = startCode(text);
    if (code) return this.onPair(message, code);
    const chat = this.chat();
    if (!chat) return this.api?.sendMessage(message.chat.id, this.label("还没有绑定：请在 Auto_Job「个人资料」的 Telegram 卡片里点「绑定 Telegram」，再打开显示的链接。"));
    // Anyone else who finds the bot is ignored.
    if (message.chat.id !== chat.id || message.from?.id !== chat.userId) return;
    const replyTo = message.message_id;
    if (message.date < since) return this.send("这条消息是在 Auto_Job 没有运行（或重启）时发的，没有输入到终端。需要的话请重新发送。", { replyTo });
    if (!text) return this.send("只能处理文字消息。", { replyTo });
    if (/^\/status(?:@\w+)?$/i.test(text)) return this.send(this.statusText());
    if (/^\/(help|start)(?:@\w+)?$/i.test(text)) return this.send(this.help());
    const prompt = this.prompts.get(message.reply_to_message?.message_id);
    if (prompt) {
      this.prompts.delete(message.reply_to_message.message_id);
      return this.answerPrompt(prompt, text, replyTo);
    }
    return this.typeReply(text, message.reply_to_message?.message_id, replyTo);
  }
  async onPair(message, code) {
    const pairing = this.pairing;
    if (!pairing || pairing.code !== code || Date.now() > pairing.expiresAt) {
      return this.api.sendMessage(message.chat.id, this.label("这个绑定链接已失效：请在 Auto_Job 里重新点「绑定 Telegram」。"));
    }
    this.pairing = null;
    const from = message.from ?? {};
    this.store.saveTelegramChat({ id: message.chat.id, userId: from.id, name: [from.first_name, from.last_name].filter(Boolean).join(" ") || null,
      username: from.username ?? null });
    this.reload();
    // Queue and search changes from before the pairing are not news.
    this.seen = null;
    await this.send(`已绑定，以后 Auto_Job 只和这个账号通信。\n\n${this.help()}`);
  }
  async typeReply(text, repliedTo, replyTo) {
    const current = this.session();
    if (!current) return this.send("现在没有运行中的 Agent 会话，消息没有输入到终端。", { replyTo });
    const target = this.messages.get(repliedTo);
    if (target && target.sessionId !== current.id) {
      return this.send("你回复的那条消息所属的 Agent 会话已经结束，没有输入。要对现在的会话说，请直接发消息（不要回复旧消息）。", { replyTo });
    }
    if (this.permission?.sessionId === current.id && this.permission.at > this.lastInputAt) {
      return this.send(this.permission.silent
        ? "终端正在等你确认权限。权限通知已静音或关闭，所以没有按钮：请回到电脑上确认，或先恢复通知。"
        : "终端正在等你确认权限，请用那条消息下面的按钮回答；确认之后再发文字。", { replyTo });
    }
    const line = terminalLine(text);
    if (!line || !this.typeInto(current.id, line)) return this.send("没有输入：会话刚刚结束。", { replyTo });
    this.noteInput();
    return this.send("已输入终端。", { replyTo });
  }
  async answerPrompt(prompt, text, replyTo) {
    try {
      this.applications.revise(prompt.batchId, prompt.itemId, prompt.sha, text, { via: "telegram" });
      await this.closeReview(prompt.sha);
      await this.send("已把修改要求交给 Agent：改完后会重新发来审核稿。", { replyTo });
    } catch (error) {
      await this.send(`没有交给 Agent：${error.message}`, { replyTo });
    }
  }

  // ---- Buttons ---------------------------------------------------------------------------------

  button(text, action) {
    const now = Date.now();
    for (const [id, saved] of this.buttons) if (now - saved.createdAt > BUTTON_MS) this.buttons.delete(id);
    const id = randomBytes(9).toString("base64url");
    this.buttons.set(id, { ...action, createdAt: now });
    return { text: this.label(text), callback_data: id };
  }
  reviewButtons(review) {
    return [[this.button(review.email ? "批准发送" : "批准提交", { type: "approve", review }), this.button("要求修改", { type: "revise", review })],
      [this.button("稍后处理", { type: "defer", review }), this.button("不投递", { type: "decline", review })]];
  }
  async onButton(query) {
    const chat = this.chat();
    if (!chat || query.from?.id !== chat.userId || query.message?.chat?.id !== chat.id) return this.api.answerCallback(query.id, this.label("只有绑定的账号可以操作。"));
    const action = this.buttons.get(query.data);
    const messageId = query.message.message_id;
    if (!action) {
      await this.api.answerCallback(query.id, this.label("这个按钮已失效（可能已处理，或 Auto_Job 重启过）。"));
      return this.api.setButtons(chat.id, messageId, []).catch(() => {});
    }
    let toast;
    try { toast = await this.press(action, query.data, messageId); }
    catch (error) { toast = error.message; }
    await this.api.answerCallback(query.id, this.label(toast)).catch(() => {});
  }
  /** Does what the page's button of the same name does; returns the short notice Telegram shows. */
  async press(action, id, messageId) {
    const chat = this.chat();
    const { review } = action;
    const close = async () => { this.buttons.delete(id); await this.api.setButtons(chat.id, messageId, []).catch(() => {}); };
    if (action.type === "approve" || action.type === "decline") {
      const approve = action.type === "approve";
      const verb = review.email ? "发送" : "提交";
      await this.api.setButtons(chat.id, messageId, [[
        this.button(approve ? `确认批准${verb}` : "确认不投递", { type: approve ? "approveConfirmed" : "declineConfirmed", review }),
        this.button("取消", { type: "back", review }),
      ]]);
      return approve ? `请再点「确认批准${verb}」：${verb}后无法撤回。` : "请再点「确认不投递」。";
    }
    if (action.type === "back") {
      await this.api.setButtons(chat.id, messageId, this.reviewButtons(review));
      return "已取消。";
    }
    if (action.type === "approveConfirmed") {
      this.applications.approve(review.batchId, review.itemId, review.sha, { via: "telegram" });
      await close();
      this.openReviews.delete(review.sha);
      await this.send(review.email ? `已批准：${review.title}\nAuto_Job 会通过你的 Gmail 发出这封邮件，发出后会告诉你结果。`
        : `已批准：${review.title}\nAgent 会重新核对页面，一致后点击一次最终提交。`);
      return "已批准。";
    }
    if (action.type === "declineConfirmed") {
      await this.applications.decline(review.batchId, review.itemId, review.sha);
      await close();
      this.openReviews.delete(review.sha);
      await this.send(`已跳过：${review.title}\n${review.email ? "邮件没有发送" : "表单没有提交"}，队列继续下一个职位。`);
      return "已跳过。";
    }
    if (action.type === "revise") {
      const sent = await this.send(`要求修改：${review.title}\n请回复这条消息，写明需要修改的内容。`, { forceReply: "需要修改的内容" });
      this.prompts.set(sent.message_id, review);
      return "请回复修改内容。";
    }
    if (action.type === "defer") {
      await this.applications.defer(review.batchId, review.itemId);
      await close();
      this.openReviews.delete(review.sha);
      await this.send(`已稍后处理：${review.title}\n浏览器已关闭、表单没有提交，队列先处理后面的职位；之后在电脑上点「继续投递队列」会重新填写并再次审核。`);
      return "已稍后处理。";
    }
    if (action.type === "code") {
      this.applications.confirmCode(review.batchId, review.itemId, { via: "telegram" });
      await close();
      await this.send("已通知 Agent：它会核对页面上的验证码后再点击一次提交。");
      return "已通知 Agent。";
    }
    if (action.type === "allow" || action.type === "deny") {
      const current = this.session();
      if (current?.id !== action.sessionId || this.lastInputAt > action.at) {
        await close();
        return "终端已经有新的输入，这个按钮已失效。";
      }
      // Claude Code's permission prompt: 1 is "Yes" (this time only), Esc declines.
      this.pressKey(current.id, action.type === "allow" ? "1" : "\x1b");
      this.noteInput();
      await close();
      return action.type === "allow" ? "已允许这一次。" : "已拒绝。";
    }
    throw new Error("未知的按钮。");
  }

  // ---- What the agent is waiting for ------------------------------------------------------------

  /** The page's terminal (or a relayed decision) typed into the session: a turn reported before this is answered. */
  noteInput() {
    this.lastInputAt = Date.now();
    this.permission = null;
    if (this.pending) { clearTimeout(this.pending.timer); this.pending = null; }
  }
  /** The agent CLI ended a turn (kind "stop"), sat idle after one ("idle") or asked for a permission ("permission"). */
  agentTurn({ sessionId, kind, text }) {
    if (!this.chat() || !["stop", "idle", "permission"].includes(kind)) return;
    if (kind === "idle" && (this.pending?.sessionId === sessionId || (this.notified?.sessionId === sessionId && this.notified.at > this.lastInputAt))) return;
    clearTimeout(this.pending?.timer);
    const pending = { sessionId, kind, text: kind === "idle" ? "" : text, at: Date.now() };
    pending.timer = setTimeout(() => void this.report(pending).catch(this.log), kind === "permission" ? this.permissionQuietMs : this.quietMs);
    pending.timer.unref?.();
    this.pending = pending;
  }
  async report(pending) {
    if (this.pending !== pending) return;
    this.pending = null;
    const current = this.session();
    if (current?.id !== pending.sessionId || this.lastInputAt > pending.at) return;
    const queue = current.application ? this.applications.active : null;
    const item = queue && queue.id === current.application.batchId ? queue.items.find(row => row.id === current.application.itemId) : null;
    const job = item ? ` · ${item.title} · ${item.company}` : "";
    const said = pending.text ? `\n\nAgent 说：\n${clip(pending.text)}` : "";
    const remember = sent => { this.rememberMessage(sent, current.id); return sent; };
    if (pending.kind === "permission") {
      // Even unannounced, a permission prompt is open in the terminal: a text reply must not land in it.
      const silent = !this.allows("permission");
      this.permission = { sessionId: current.id, at: Date.now(), silent };
      if (silent) return;
      const at = this.permission.at;
      return remember(await this.send(`【需要权限确认】${PHASES[current.phase] ?? current.phase}${job}\n${pending.text || "Agent 想执行一个需要你确认的操作。"}\n\n允许只放行这一次；要看具体命令请到电脑上的终端。`, {
        buttons: [[this.button("允许这一次", { type: "allow", sessionId: current.id, at }), this.button("拒绝", { type: "deny", sessionId: current.id, at })]] }));
    }
    // The agent was stopped on purpose because the user is filling the form by hand: it is not waiting for an answer.
    if (item?.status === "manual") return;
    // A review asks with its own message and buttons.
    const reviewing =item?.status === "awaiting_review" && queue.autoSubmit !== true;
    if (!reviewing && !this.allows("question")) return;
    this.notified = { sessionId: current.id, at: Date.now() };
    if (reviewing) return;
    const ref = item && { batchId: queue.id, itemId: item.id, title: `${item.title} · ${item.company}` };
    if (item?.status === "submitting" && item.verification && !item.verification.confirmedAt && !item.verification.submittedAt) {
      return remember(await this.send(`【输入验证码】${ref.title}\n网站在最终提交后要求输入邮箱收到的验证码，Agent 没能从邮箱自动读到。请在电脑上已打开的 Chrome 里输入验证码（不要点页面上的提交按钮），再点下面的「我已输入验证码」。期间不要关闭浏览器。${said}`, {
        buttons: [[this.button("我已输入验证码", { type: "code", review: ref })]] }));
    }
    if (item?.status === "waiting") {
      return remember(await this.send(`【等你处理】${ref.title}\n${item.reason ?? ""}${said}\n\n回复这条消息即可输入到终端。图形验证码、两步验证需要在电脑上（或远程桌面）完成后再回复。`, {
        buttons: [[this.button("稍后处理", { type: "defer", review: ref })]] }));
    }
    return remember(await this.send(`【等你回复】${PHASES[current.phase] ?? current.phase}${job}${said || "\n\nAgent 停下来了，可能在等你回答问题。"}\n\n回复这条消息即可输入到终端，和你在电脑上打字一样。`));
  }
  rememberMessage(sent, sessionId) {
    if (!sent?.message_id) return;
    this.messages.set(sent.message_id, { sessionId });
    if (this.messages.size > REMEMBERED_MESSAGES) this.messages.delete(this.messages.keys().next().value);
  }

  // ---- Queue and search events ------------------------------------------------------------------

  /** Compares the queue and the search with what it saw a second ago and reports what changed. */
  async tick() {
    if (this.ticking || !this.api || !this.chat()) return;
    this.ticking = true;
    try { for (const event of this.observe()) await event(); }
    finally { this.ticking = false; }
  }
  observe() {
    const queue = this.applications.active;
    const flow = this.workflow.active;
    const seen = { queueId: queue?.id ?? null, queueStatus: queue?.status ?? null, items: new Map((queue?.items ?? []).map(item => [item.id, item.status])),
      flow: flow ? `${flow.token}:${flow.status}` : null };
    const before = this.seen;
    this.seen = seen;
    const events = [];
    const previous = before?.queueId === seen.queueId ? before : null;
    if (queue && previous) {
      for (const item of queue.items) {
        const was = previous.items.get(item.id);
        if (was && was !== item.status && OUTCOMES[item.status] && this.allows("result")) {
          events.push(() => this.send(`【${OUTCOMES[item.status]}】${item.title} · ${item.company}${item.reason ? `\n${item.reason}` : ""}`));
        }
      }
      if (previous.queueStatus === "running" && queue.status !== "running" && this.allows("queue")) {
        const applied = queue.items.filter(item => item.status === "applied").length;
        const deferred = queue.items.filter(item => item.status === "deferred").length;
        if (queue.status === "complete") events.push(() => this.send(`【投递队列已处理完成】已投递 ${applied}/${queue.items.length} 个职位。`));
        else if (queue.status === "paused" && queue.error) events.push(() => this.send(`【投递已暂停】${queue.error}`));
        else if (queue.status === "paused" && deferred && !queue.items.some(item => item.status === "needs_user")) {
          events.push(() => this.send(`【投递队列】其余职位已处理完，还有 ${deferred} 个稍后处理的职位等你回来：在电脑上点「继续投递队列」会重新填写并再次审核。`));
        }
      }
    }
    // A review is sent even on the first look: one already waiting when the chat was paired still needs an answer.
    // While it is muted or switched off it stays unsent, so lifting that sends it; other events pass and are not repeated.
    const current = queue?.status === "running" ? queue.items.find(item => item.id === queue.currentId) : null;
    const awaiting = current?.status === "awaiting_review" && queue.autoSubmit !== true ? current.review?.sha256 : null;
    if (awaiting && !this.reviewsSent.has(awaiting) && this.allows("review")) {
      this.reviewsSent.add(awaiting);
      events.push(() => this.sendReview(queue, current));
    }
    // A review answered in the page (or replaced by a new one) loses its buttons in the chat.
    for (const sha of this.openReviews.keys()) if (sha !== awaiting) events.push(() => this.closeReview(sha));
    if (flow && before && before.flow !== seen.flow && ["complete", "needs_reference", "failed"].includes(flow.status) && this.allows("queue")) {
      events.push(() => this.send(this.flowText(flow)));
    }
    return events;
  }
  flowText(flow) {
    if (this.locale() === ENGLISH && flow.status === "failed") {
      return `[Search stopped] ${this.label(flow.error ?? "The workflow stopped.")} Saved results are still available.`;
    }
    if (flow.status === "failed") return `【搜索停止】${flow.error ?? "流程中断"}。已保存的结果仍保留。`;
    let summary = null;
    try { summary = this.runSummary(flow.runId); } catch { /* The message goes without counts. */ }
    if (this.locale() === ENGLISH) {
      const name = this.label(summary?.query ?? flow.runId);
      if (flow.status === "needs_reference") return `[Search] ${name}. Initial matches are saved. Add reference files in Profile to finish screening.`;
      const counts = summary?.applicationCounts;
      const verdicts = counts ? ` Priority: ${counts.priority_apply}. Try applying: ${counts.try_apply}. Cannot apply: ${counts.cannot_apply}.` : "";
      return `[Search finished] ${name}. ${summary?.total ?? "?"} jobs.${verdicts} Open Applications to select jobs.`;
    }
    if (flow.status === "needs_reference") return `【搜索】${summary?.query ?? flow.runId}：初次匹配已保存，但缺少参考文件，二次筛选没有完成。请在电脑上的「个人资料」添加参考文件后重新判断。`;
    const counts = summary?.applicationCounts;
    return `【搜索完成】${summary?.query ?? flow.runId}：共 ${summary?.total ?? "?"} 个职位${counts ? `；二筛 优先投递 ${counts.priority_apply} · 尝试投递 ${counts.try_apply} · 不可投递 ${counts.cannot_apply}` : ""}。可在电脑上的「自动投递」页勾选投递。`;
  }
  async closeReview(sha) {
    const messageId = this.openReviews.get(sha);
    const chat = this.chat();
    this.openReviews.delete(sha);
    if (messageId && chat) await this.api?.setButtons(chat.id, messageId, []).catch(() => {});
  }
  async sendReview(queue, item) {
    const workDir = join(this.root, "runs", queue.id, item.id);
    const title = `${item.title} · ${item.company}`;
    let review;
    try { review = verifiedReview(item, workDir); }
    catch (error) { return this.send(`【需要审核】${title}\n审核稿无法读取：${error.message}。请在电脑上的「自动投递」页查看。`); }
    for (const part of chunkText(reviewText(review, item, { baseResume: review.resumeVersion === BASE_RESUME_VERSION, locale: this.locale() }))) await this.send(part);
    if (this.config.sendScreenshots && this.locale() !== ENGLISH) {
      try {
        await this.api.sendPictures(this.chat().id, review.steps.map((step, index) => {
          const extension = extname(step.screenshot).toLowerCase();
          return { data: readFileSync(join(workDir, step.screenshot)), type: extension === ".png" ? "image/png" : "image/jpeg",
            name: `step-${index + 1}${extension}`, caption: `第 ${index + 1} 步：${step.title}` };
        }));
      } catch (error) {
        await this.send(`截图没有发出：${error.message}。可以在电脑上的「自动投递」页查看。`);
      }
    }
    const ref = { batchId: queue.id, itemId: item.id, sha: item.review.sha256, title, email: Boolean(review.email) };
    const sent = await this.send(review.email ? `【需要审核】${title}\n批准后 Auto_Job 会通过你的 Gmail 发出上面这封邮件，发出后无法撤回。`
      : `【需要审核】${title}\n批准后 Agent 会重新核对页面，一致才点击一次最终提交。`, { buttons: this.reviewButtons(ref) });
    this.openReviews.set(ref.sha, sent.message_id);
  }

  // ---- Sending ---------------------------------------------------------------------------------

  async send(text, options = {}) {
    const chat = this.chat();
    if (!this.api || !chat) return null;
    try {
      const forceReply = options.forceReply ? this.label(options.forceReply) : undefined;
      return await this.api.sendMessage(chat.id, this.localizedNotice(text), { ...options, forceReply });
    }
    catch (error) { this.store.telegramError(error.message); throw error; }
  }
  statusText() {
    if (this.locale() === ENGLISH) return this.englishStatus();
    const lines = ["【状态】"];
    const current = this.session();
    lines.push(current ? `Agent：${AGENTS[current.agent] ?? current.agent} · ${PHASES[current.phase] ?? current.phase} · 运行中` : "Agent：没有运行中的会话");
    const flow = this.workflow.active;
    if (["running", "switching"].includes(flow?.status)) lines.push(`搜索：${flow.runId} · ${flow.phase === "initial" ? "初次匹配" : "二次筛选"}中`);
    const queue = this.applications.active;
    if (["running", "paused"].includes(queue?.status)) {
      const applied = queue.items.filter(item => item.status === "applied").length;
      lines.push(`投递队列：${QUEUE_STATUS[queue.status]} · 已投递 ${applied}/${queue.items.length}${queue.error ? ` · ${queue.error}` : ""}`);
      const item = queue.items.find(row => row.id === queue.currentId);
      if (item) lines.push(`当前：${item.title} · ${item.company} — ${APPLY_STATUS[item.status] ?? item.status}${item.reason ? `：${item.reason}` : ""}`);
    }
    const off = Object.keys(EVENT_LABELS).filter(kind => this.config?.notify[kind] === false).map(kind => EVENT_LABELS[kind]);
    if (muteActive(this.config?.mute)) {
      const until = this.config.mute.until;
      lines.push(`通知：已静音${until ? `，到 ${new Date(until).toLocaleString("zh-CN", { hour12: false })}` : "，直到你在电脑上恢复"}`);
    }
    if (off.length) lines.push(`已关闭的通知：${off.join("、")}`);
    return lines.join("\n");
  }

  englishStatus() {
    const lines = ["[Status]"];
    const current = this.session();
    lines.push(current ? `Agent: ${AGENTS[current.agent] ?? current.agent} · ${this.label(PHASES[current.phase] ?? current.phase)} · Running`
      : "Agent: No running session");
    const flow = this.workflow.active;
    if (["running", "switching"].includes(flow?.status)) lines.push(`Search: ${flow.runId} · ${this.label(PHASES[flow.phase])}`);
    const queue = this.applications.active;
    if (["running", "paused"].includes(queue?.status)) {
      const applied = queue.items.filter(item => item.status === "applied").length;
      lines.push(`Applications: ${this.label(QUEUE_STATUS[queue.status])} · ${applied}/${queue.items.length} submitted`);
      if (queue.error) lines.push(this.label(queue.error));
      const item = queue.items.find(row => row.id === queue.currentId);
      if (item) lines.push(`Current job: ${this.label(item.title)} · ${this.label(item.company)} · ${this.label(APPLY_STATUS[item.status] ?? item.status)}`);
    }
    if (muteActive(this.config?.mute)) {
      const until = this.config.mute.until;
      lines.push(until ? `Notifications muted until ${new Date(until).toLocaleString(ENGLISH)}` : "Notifications muted until you turn them back on.");
    }
    const off = Object.keys(EVENT_LABELS).filter(kind => this.config?.notify[kind] === false).map(kind => this.label(EVENT_LABELS[kind]));
    if (off.length) lines.push(`Disabled notifications: ${off.join(", ")}`);
    return lines.join("\n");
  }
}
