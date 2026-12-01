// The Telegram Bot API, as the UI server uses it to tell the user what the agent is waiting for and to take their replies.
// Only the UI server calls it; agents never send messages. Everything sent goes to the one chat the user paired.

import { ENGLISH } from "../ui/public/language.js";
import { displayText } from "../ui/public/i18n.js";

export const TELEGRAM_ENDPOINT = "https://api.telegram.org";
// A message may hold 4096 characters; a little room is left for the part numbers added to long texts.
const MESSAGE_LIMIT = 3900;
const CAPTION_LIMIT = 1000;
// A media group holds at most 10 pictures.
const GROUP_LIMIT = 10;

export class TelegramError extends Error {
  constructor(message, { status = 502, code = null, retryAfter = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** A bot token as BotFather prints it: the bot's id, a colon and the secret. */
export function cleanBotToken(raw) {
  const token = String(raw ?? "").trim();
  if (!/^\d{5,15}:[\w-]{30,60}$/.test(token)) throw new TelegramError("机器人令牌格式不对：应类似 123456789:AAH…（在 BotFather 里创建机器人后给出）。", { status: 400 });
  return token;
}

export class TelegramApi {
  /** fetch and endpoint let tests stand in a local fake Telegram; nothing else ever reaches the network. */
  constructor({ token, endpoint = TELEGRAM_ENDPOINT, fetch: fetchImpl = globalThis.fetch }) {
    this.token = token;
    this.endpoint = endpoint;
    this.fetch = fetchImpl;
  }
  async call(method, params = {}, { signal, form = null } = {}) {
    const url = `${this.endpoint}/bot${this.token}/${method}`;
    let response;
    try {
      response = form
        ? await this.fetch(url, { method: "POST", body: form, signal })
        : await this.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new TelegramError(`无法连接 Telegram：${error.message}`);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) {
      const code = data.error_code ?? response.status;
      const description = data.description ?? `HTTP ${response.status}`;
      const message = code === 401 || code === 404 ? "机器人令牌无效或已被撤销：请在 BotFather 里重新获取，再保存。"
        : code === 409 ? "另一个程序正在用这个机器人接收消息（同一个令牌不能同时用在两处）。"
          : `Telegram 拒绝了请求：${description}`;
      throw new TelegramError(message, { code, retryAfter: data.parameters?.retry_after ?? null });
    }
    return data.result;
  }
  getMe() { return this.call("getMe"); }
  getUpdates({ offset, timeout }, signal) {
    return this.call("getUpdates", { offset, timeout, allowed_updates: ["message", "callback_query"] }, { signal });
  }
  /** Plain text only: no parse mode, so nothing in a job title or an agent's message needs escaping. */
  sendMessage(chatId, text, { buttons, replyTo, forceReply } = {}) {
    const params = { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
    if (buttons) params.reply_markup = { inline_keyboard: buttons };
    else if (forceReply) params.reply_markup = { force_reply: true, input_field_placeholder: forceReply };
    if (replyTo) params.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    return this.call("sendMessage", params);
  }
  setButtons(chatId, messageId, buttons) {
    return this.call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: buttons ?? [] } });
  }
  answerCallback(id, text) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text: text.slice(0, 190), show_alert: text.length > 60 } : {}) });
  }
  /**
   * Pictures as one album each 10. Telegram refuses photos that are very tall (full-page screenshots), so an album it
   * refuses is sent again as files, which keep every pixel.
   */
  async sendPictures(chatId, pictures) {
    for (let start = 0; start < pictures.length; start += GROUP_LIMIT) {
      const group = pictures.slice(start, start + GROUP_LIMIT);
      try { await this.sendGroup(chatId, group, "photo"); }
      catch (error) {
        if (error.code === 401 || error.code === 404) throw error;
        await this.sendGroup(chatId, group, "document");
      }
    }
  }
  sendGroup(chatId, group, type) {
    if (group.length === 1) {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append(type, new Blob([group[0].data], { type: group[0].type }), group[0].name);
      if (group[0].caption) form.append("caption", group[0].caption.slice(0, CAPTION_LIMIT));
      return this.call(type === "photo" ? "sendPhoto" : "sendDocument", {}, { form });
    }
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("media", JSON.stringify(group.map((picture, index) => ({ type, media: `attach://file${index}`,
      ...(picture.caption ? { caption: picture.caption.slice(0, CAPTION_LIMIT) } : {}) }))));
    group.forEach((picture, index) => form.append(`file${index}`, new Blob([picture.data], { type: picture.type }), picture.name));
    return this.call("sendMediaGroup", {}, { form });
  }
}

/** Splits a long text at line breaks into messages Telegram accepts, numbering the parts. */
export function chunkText(text, limit = MESSAGE_LIMIT) {
  const parts = [];
  let current = "";
  for (const line of String(text).split("\n")) {
    // A single line longer than a message is cut where it has to be.
    for (let rest = line; ; ) {
      const piece = rest.slice(0, limit);
      if (current && current.length + 1 + piece.length > limit) { parts.push(current); current = ""; }
      current = current ? `${current}\n${piece}` : piece;
      rest = rest.slice(limit);
      if (!rest) break;
    }
  }
  if (current || !parts.length) parts.push(current);
  return parts.length === 1 ? parts : parts.map((part, index) => `(${index + 1}/${parts.length})\n${part}`);
}

/** Text from an agent, shortened to what fits in one message beside a heading. */
export function clip(text, limit = 3000) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…（已截断，完整内容见终端）` : clean;
}

export const REVIEW_ORIGIN = { question_bank: "问答库", knowledge_base: "知识库", user_notes: "本次补充信息", user_reply: "你在终端的回复",
  generated: "Agent 撰写", resume_file: "专属简历", prefilled: "网站预填", left_blank: "留空", posting: "职位页" };
// The page highlights these: text the agent wrote and answers the user gave in the terminal deserve a second look.
const FLAGGED = new Set(["generated", "user_reply"]);

/**
 * The pre-submit review as the user reads it on the phone: every step, every field and where each answer came from.
 * baseResume: the queue uploads its base resume as it is, so there is no tailored version to name.
 */
export function reviewText(review, { title, company, url }, { baseResume = false, locale } = {}) {
  const link = url ?? review.jobUrl;
  if (locale === ENGLISH) return englishReviewText(review, { title, company, link }, baseResume);
  const resume = baseResume ? `上传简历：${review.resumeFile}（基础简历，本队列不定制）` : `专属简历：${review.resumeFile}（${review.resumeVersion}）`;
  if (review.email) return emailReviewText(review, { title, company, link }, baseResume);
  const lines = [`需要你审核：${title} · ${company}`, ...(link ? [link] : []), resume];
  if (review.warnings?.length) lines.push("", "提醒：", ...review.warnings.map(text => `- ${text}`));
  review.steps.forEach((step, index) => {
    lines.push("", `第 ${index + 1} 步：${step.title}`);
    for (const field of step.fields) {
      const flag = FLAGGED.has(field.origin) ? "【请留意】" : "";
      lines.push(`• ${field.question}${field.required ? "（必填）" : ""}`);
      lines.push(`  = ${field.value ?? "（留空）"}`);
      const origin = baseResume && field.origin === "resume_file" ? "基础简历" : REVIEW_ORIGIN[field.origin] ?? field.origin;
      lines.push(`  来源：${origin}${flag}`);
    }
  });
  lines.push("", "标【请留意】的是 Agent 撰写或来自你终端回复的内容。完整依据原文可在电脑上的「自动投递」页查看。");
  return lines.join("\n");
}

function englishReviewText(review, { title, company, link }, baseResume) {
  const show = value => displayText(value, ENGLISH);
  const lines = [`Review required: ${show(title)} · ${show(company)}`, ...(link ? [link] : []),
    `${baseResume ? "Base resume" : "Tailored resume"}: ${show(review.resumeFile)}`];
  if (review.warnings?.length) lines.push(...review.warnings.map(text => `Warning: ${show(text)}`));
  if (review.email) {
    lines.push("", `To: ${show(review.email.to)}`, `Subject: ${show(review.email.subject)}`,
      `Attachment: ${show(review.email.attachment)}`, "", show(review.email.body), "",
      "Review the email in AutoJob before approving. Gmail cannot recall a sent message.");
  } else {
    for (const [index, step] of review.steps.entries()) {
      lines.push("", `Step ${index + 1}: ${show(step.title)}`);
      for (const field of step.fields) {
        const origin = baseResume && field.origin === "resume_file" ? "Base resume" : show(REVIEW_ORIGIN[field.origin] ?? field.origin);
        lines.push(`• ${show(field.question)}${field.required ? " (required)" : ""}`,
          `  = ${show(field.value ?? "(blank)")}`, `  Source: ${origin}${FLAGGED.has(field.origin) ? " (check this answer)" : ""}`);
      }
    }
    lines.push("", "Review the full application and original screenshots in AutoJob before approving.");
  }
  return lines.join("\n");
}

/** An application email as the user reads it on the phone before approving that it is sent. */
function emailReviewText(review, { title, company, link }, baseResume) {
  const { email } = review;
  const lines = [`需要你审核这封申请邮件：${title} · ${company}`, ...(link ? [link] : []), "",
    `收件人：${email.to}`, `主题：${email.subject}`, `附件：${email.attachment}${baseResume ? "（基础简历，本队列不定制）" : `（专属简历 ${review.resumeVersion}）`}`, "", "正文：", email.body, "",
    `收件邮箱的来源（${email.addressEvidence.url}）：`, email.addressEvidence.text];
  if (review.warnings?.length) lines.push("", "提醒：", ...review.warnings.map(text => `- ${text}`));
  lines.push("", "批准后由 Auto_Job 通过你已连接的 Gmail 发出这封邮件，发出后无法撤回。正文和主题是 Agent 撰写的，请重点核对。");
  return lines.join("\n");
}

/** `/start CODE` (what a t.me/<bot>?start=CODE link sends), else null. */
export function startCode(text) {
  return /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{6,64})\s*$/.exec(String(text ?? "").trim())?.[1] ?? null;
}
