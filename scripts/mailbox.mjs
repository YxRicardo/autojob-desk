// The connected Gmail mailbox. The UI server reads it to find the sign-in codes and verification links that sites email while
// an agent logs in, registers or applies (mail content is untrusted data), and, only when the user approved one exact
// application email in the page, sends that one message. No agent ever calls the send API.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { normalizeScope } from "./account-store.mjs";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
// Optional at connect time: without it the mailbox still reads codes, and an application that can only be made by email stops for the user.
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GOOGLE_ENDPOINTS = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  gmail: "https://gmail.googleapis.com/gmail/v1",
};
// How far back a code request looks by default, and at most.
export const DEFAULT_LOOKBACK_MINUTES = 15;
const MAX_LOOKBACK_MINUTES = 24 * 60;
const MAX_MESSAGES = 15;
const TEXT_LIMIT = 2000;
// A worker asks for a code every few seconds while it waits. A Gmail message never changes, so each is downloaded once and
// kept in memory (never on disk), up to this many.
const CACHED_MESSAGES = 100;

const base64url = (buffer) => buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A PKCE verifier and its S256 challenge. */
export function pkcePair() {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

export function authorizeUrl({ clientId, redirectUri, state, challenge }, endpoints = GOOGLE_ENDPOINTS) {
  const url = new URL(endpoints.authorize);
  url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: `${GMAIL_SCOPE} ${GMAIL_SEND_SCOPE}`,
    access_type: "offline", prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return url.href;
}

class MailboxError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

// ---- Writing a message ------------------------------------------------------------------------

const CRLF = "\r\n";
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const wrap64 = (buffer) => buffer.toString("base64").match(/.{1,76}/g)?.join(CRLF) ?? "";
const plainHeader = (value, label) => {
  const text = String(value ?? "");
  if (/[\r\n\0]/.test(text)) throw new MailboxError(`${label} 含有换行或控制字符，邮件头不能这样写。`, 400);
  return text;
};

/** A header value as MIME wants it: ASCII stays as it is, anything else becomes RFC 2047 encoded words of at most 45 bytes each. */
export function encodeHeader(value, label = "邮件头") {
  const text = plainHeader(value, label);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words = [];
  let chunk = [];
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 45) { words.push(Buffer.from(chunk.join("")).toString("base64")); chunk = []; bytes = 0; }
    chunk.push(character); bytes += size;
  }
  if (chunk.length) words.push(Buffer.from(chunk.join("")).toString("base64"));
  return words.map(word => `=?UTF-8?B?${word}?=`).join(`${CRLF} `);
}

const MAILBOX_ADDRESS = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
/** The one recipient address of an application email, lowercased; anything that is not a single plain address throws. */
export function singleAddress(value) {
  const address = String(value ?? "").trim();
  if (address.length > 254 || !MAILBOX_ADDRESS.test(address)) throw new MailboxError("收件人必须是一个普通邮箱地址（不含姓名、逗号、分号或空格）。", 400);
  return address.toLowerCase();
}

/**
 * A plain-text message with PDF attachments as one RFC 5322 string (CRLF line ends, base64 bodies). Every header value is
 * checked for line breaks first, so nothing in a subject or file name can add a recipient or a header.
 */
export function buildMimeMessage({ from, to, subject, text, attachments = [], date = new Date(), boundary = `autojob-${randomUUID()}` }) {
  const sender = singleAddress(from);
  const recipient = singleAddress(to);
  const total = attachments.reduce((sum, file) => sum + file.data.length, 0);
  if (total > MAX_ATTACHMENT_BYTES) throw new MailboxError("附件超过 5MB，没有发送。", 400);
  const body = Buffer.from(String(text ?? "").replace(/\r\n?|\n/g, CRLF), "utf8");
  const parts = [`--${boundary}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap64(body)];
  for (const file of attachments) {
    const name = plainHeader(file.filename, "附件名").replace(/[^\w.-]+/g, "_") || "attachment";
    parts.push(`--${boundary}`, `Content-Type: ${file.contentType ?? "application/octet-stream"}; name="${name}"`, "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${name}"`, "", wrap64(file.data));
  }
  parts.push(`--${boundary}--`, "");
  const headers = [`From: ${sender}`, `To: ${recipient}`, `Subject: ${encodeHeader(subject, "主题")}`, `Date: ${date.toUTCString()}`,
    `Message-ID: <${randomUUID()}@${sender.split("@")[1]}>`, "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${boundary}"`, ""];
  return [...headers, ...parts].join(CRLF);
}

// ---- Reading a message ------------------------------------------------------------------------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'" };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (whole, name) => {
    if (/^#x/i.test(name)) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (/^#\d+$/.test(name)) return String.fromCodePoint(Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// Marketing mail pads previews with invisible characters.
const tidy = (text) => text.replace(/[​-‏͏­⁠﻿]/g, "").split("\n")
  .map(line => line.replace(/[ \t ]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

const stripTags = (html) => decodeEntities(html.replace(/<[^>]*>/g, " "));

/** Visible text of an HTML mail body, and its links with their anchor text. */
export function htmlToText(html) {
  const body = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|head|title)\b[\s\S]*?<\/\1>/gi, "");
  const links = [...body.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi)]
    .map(match => ({ url: decodeEntities(match[2]).trim(), text: tidy(stripTags(match[3])).replace(/\n/g, " ") }));
  const text = body.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h[1-6]|table|td)>/gi, "\n");
  return { text: tidy(stripTags(text)), links };
}

const decodePart = (data) => Buffer.from(String(data).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

function collectParts(part, out) {
  if (!part) return out;
  const type = String(part.mimeType ?? "").toLowerCase();
  if (part.body?.data && !part.filename) {
    if (type === "text/plain") out.plain.push(decodePart(part.body.data));
    else if (type === "text/html") out.html.push(decodePart(part.body.data));
  }
  for (const child of part.parts ?? []) collectParts(child, out);
  return out;
}

const header = (headers, name) => headers?.find(row => row.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

/** A Gmail API message (format=full) as plain fields: sender, subject, text and links. */
export function parseGmailMessage(message) {
  const headers = message.payload?.headers ?? [];
  const { plain, html } = collectParts(message.payload, { plain: [], html: [] });
  const fromHtml = html.map(htmlToText);
  const plainText = tidy(plain.join("\n\n"));
  const text = plainText || fromHtml.map(part => part.text).join("\n\n");
  const bare = [...`${plainText}\n${text}`.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map(match => ({ url: match[0].replace(/[.,;:]+$/, ""), text: "" }));
  const from = header(headers, "From");
  const address = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
  return { id: message.id, receivedAt: new Date(Number(message.internalDate) || Date.now()).toISOString(), from, fromAddress: address,
    fromDomain: address.split("@")[1] ?? "", subject: header(headers, "Subject"), text,
    links: [...fromHtml.flatMap(part => part.links), ...bare] };
}

// ---- Finding codes and links ------------------------------------------------------------------

const CODE_WORDS = /\b(code|passcode|pin|otp|one[- ]time|verification|verify|security|confirm(?:ation)?|token|log ?in|sign ?in|password)\b/i;
const CANDIDATE = /(?<![\w-])(?:\d{3}[ -]\d{3}|\d{4,8}|(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{6,10})(?![\w-])/g;
const STANDALONE = /^(?:\d{3}[ -]\d{3}|\d{4,8}|(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{4,10})$/;
const YEAR = /^(19|20)\d{2}$/;

/** Likely one-time codes: tokens on or just after a line that talks about a code, else lines that are only a code. */
export function extractCodes(text) {
  const lines = String(text).split("\n").map(line => line.trim()).filter(Boolean);
  const found = [];
  const add = (raw) => {
    const code = raw.replace(/[ -]/g, "");
    if (!YEAR.test(code) && !found.includes(code)) found.push(code);
  };
  lines.forEach((line, index) => {
    if (!CODE_WORDS.test(line) || line.includes("©")) return;
    for (const candidate of [line, lines[index + 1] ?? "", lines[index + 2] ?? ""].join("\n").matchAll(CANDIDATE)) add(candidate[0]);
  });
  if (!found.length) for (const line of lines) if (STANDALONE.test(line)) add(line);
  return found.slice(0, 5);
}

const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu", "ne", "or"]);
/** The registrable part of a host, roughly: greenhouse.io for boards.greenhouse.io, example.co.uk for a.example.co.uk. */
export function siteBase(host) {
  const labels = String(host).toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  const keep = labels.length >= 3 && labels.at(-1).length === 2 && SECOND_LEVEL.has(labels.at(-2)) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

function hostOf(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Each hint is a site domain (matched on sender and links) or a word such as the company name (matched on sender and subject). */
export function parseHints(raw) {
  const hints = (Array.isArray(raw) ? raw : [raw]).map(value => String(value ?? "").trim()).filter(Boolean).slice(0, 6);
  if (!hints.length) throw new MailboxError("请写出要查找验证码的网站域名，例如 greenhouse.io，也可以再加公司名。", 400);
  return hints.map(hint => {
    if (hint.includes(".")) {
      const host = normalizeScope(hint);
      const base = siteBase(host);
      return { kind: "site", value: host, base, brand: base.split(".")[0] };
    }
    if (hint.length < 3) throw new MailboxError(`提示词太短：${hint}`, 400);
    return { kind: "word", value: hint.toLowerCase() };
  });
}

const VERIFY_LINK = /verif|confirm|activat|validat|magic|sign.?in|log.?in|reset|password|passcode|one.?time|token|account/i;

/** Whether a message concerns one of the hinted sites, and which of its codes and same-site links to hand over. */
export function matchVerification(message, hints) {
  const sites = hints.filter(hint => hint.kind === "site");
  const heading = `${message.from} ${message.subject}`.toLowerCase();
  const sameSite = (host) => Boolean(host) && sites.some(site => siteBase(host) === site.base);
  const linked = message.links.map(link => ({ ...link, host: hostOf(link.url) })).filter(link => link.host);
  const relevant = sameSite(message.fromDomain) || linked.some(link => sameSite(link.host))
    || sites.some(site => site.brand.length >= 4 && heading.includes(site.brand))
    || hints.some(hint => hint.kind === "word" && heading.includes(hint.value));
  if (!relevant) return null;
  // A link to any other site is never handed over: the agent opens these in its browser, so it could be phishing.
  const seen = new Set();
  const links = linked.filter(link => sameSite(link.host) && (VERIFY_LINK.test(link.url) || VERIFY_LINK.test(link.text)))
    .filter(link => !seen.has(link.url) && seen.add(link.url)).slice(0, 5).map(({ url, text }) => ({ url, text }));
  return { receivedAt: message.receivedAt, from: message.from, subject: message.subject, codes: extractCodes(`${message.subject}\n${message.text}`),
    links, text: message.text.length > TEXT_LIMIT ? `${message.text.slice(0, TEXT_LIMIT)}…` : message.text };
}

// ---- Gmail API --------------------------------------------------------------------------------

export class Mailbox {
  /** fetch and endpoints let tests stand in a local fake Google; nothing else ever reaches the network. */
  constructor({ store, endpoints = GOOGLE_ENDPOINTS, fetch: fetchImpl = globalThis.fetch }) {
    this.store = store;
    this.endpoints = endpoints;
    this.fetch = fetchImpl;
    this.access = null;
    this.messages = new Map();
  }
  /** Forgets the access token and the mail read with it: a new client or mailbox starts from nothing. */
  reset() {
    this.access = null;
    this.messages.clear();
  }
  async tokenRequest(params) {
    let response;
    try {
      response = await this.fetch(this.endpoints.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString() });
    } catch (error) {
      throw new MailboxError(`无法连接 Google：${error.message}`, 502);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new MailboxError(`Google 拒绝了请求：${data.error_description ?? data.error ?? `HTTP ${response.status}`}`, 502);
      error.code = data.error;
      throw error;
    }
    return data;
  }
  /** The consent screen sent the user back with a code: trade it for a refresh token and remember the mailbox. */
  async connect({ code, verifier, redirectUri }) {
    const secrets = this.store.gmailSecrets();
    if (!secrets) throw new MailboxError("请先保存 Gmail OAuth 客户端。");
    const data = await this.tokenRequest({ grant_type: "authorization_code", code, client_id: secrets.clientId,
      client_secret: secrets.clientSecret, redirect_uri: redirectUri, code_verifier: verifier });
    const granted = String(data.scope ?? "").split(/\s+/);
    if (!granted.includes(GMAIL_SCOPE)) {
      throw new MailboxError("授权时没有勾选「查看你的电子邮件」（gmail.readonly）。请重新连接并勾选它。");
    }
    if (!data.refresh_token) throw new MailboxError("Google 没有返回 refresh token。请在 Google 账号的「第三方访问」里移除这个应用后重新连接。");
    this.reset();
    this.access = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    const profile = await this.api("users/me/profile");
    this.store.saveGmailConnection({ email: profile.emailAddress, refreshToken: data.refresh_token, canSend: granted.includes(GMAIL_SEND_SCOPE) });
    return profile.emailAddress;
  }
  disconnect() {
    this.reset();
    this.store.disconnectGmail();
  }
  async accessToken() {
    if (this.access && this.access.expiresAt > Date.now() + 60000) return this.access.token;
    const secrets = this.store.gmailSecrets();
    if (!secrets?.refreshToken) throw new MailboxError("还没有连接 Gmail：请在「个人资料」里连接邮箱，或请用户把验证码告诉你。", 409);
    try {
      const data = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: secrets.refreshToken,
        client_id: secrets.clientId, client_secret: secrets.clientSecret });
      this.access = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
      this.store.gmailError(null);
      return this.access.token;
    } catch (error) {
      if (error.code === "invalid_grant") {
        // Testing-mode Google apps sign out after about a week.
        const message = "Gmail 授权已失效（测试模式的 Google 应用约每 7 天需要重新授权）。请在「个人资料」里点「重新连接」。";
        this.store.gmailError(message);
        throw new MailboxError(message);
      }
      throw error;
    }
  }
  /** init: { json } makes it a POST. A MailboxError with `uncertain` set means the request left but no answer came back. */
  async api(path, query = {}, retry = true, init = null) {
    const url = new URL(`${this.endpoints.gmail}/${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const token = await this.accessToken();
    const request = { headers: { authorization: `Bearer ${token}` } };
    if (init?.json !== undefined) {
      request.method = "POST";
      request.headers["content-type"] = "application/json";
      request.body = JSON.stringify(init.json);
    }
    let response;
    try {
      response = await this.fetch(url, request);
    } catch (error) {
      const failure = new MailboxError(`无法连接 Gmail：${error.message}`, 502);
      failure.uncertain = init?.json !== undefined;
      throw failure;
    }
    if (response.status === 401 && retry) {
      this.access = null;
      return this.api(path, query, false, init);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const reasons = data.error?.errors?.map(row => row.reason) ?? [];
      const message = reasons.includes("accessNotConfigured")
        ? "Google Cloud 项目里还没有启用 Gmail API：请在 API 库中启用后等一分钟再试。"
        : /insufficient/i.test(data.error?.message ?? "") && init?.json !== undefined
          ? "Gmail 授权里没有发送邮件的权限：请在「个人资料」点「重新连接」，并在 Google 页面勾选发送邮件。"
          : `Gmail 返回错误：${data.error?.message ?? `HTTP ${response.status}`}`;
      this.store.gmailError(message);
      throw new MailboxError(message, 502);
    }
    return data;
  }
  /** Whether an application email can be sent now, and if not, what the user has to do. */
  sendStatus() {
    const view = this.store.gmailView();
    if (!view.connected) return { available: false, from: null, reason: "还没有连接 Gmail：请在「个人资料」里连接邮箱（并勾选发送邮件）。" };
    if (!view.canSend) return { available: false, from: view.email, reason: "已连接的 Gmail 没有「发送邮件」权限：请在「个人资料」点「重新连接」，并在 Google 页面勾选发送邮件。" };
    return { available: true, from: view.email, reason: null };
  }
  /**
   * Sends one message from the connected mailbox. The caller (the controller's authorizeSend) has already checked the user's
   * approval; this only builds and posts it. A failure carries `uncertain` when the request may have reached Gmail.
   */
  async send({ to, subject, text, attachments = [] }) {
    const status = this.sendStatus();
    if (!status.available) throw new MailboxError(status.reason);
    const raw = base64url(Buffer.from(buildMimeMessage({ from: status.from, to, subject, text, attachments }), "utf8"));
    const data = await this.api("users/me/messages/send", {}, true, { json: { raw } });
    return { id: data.id ?? null, threadId: data.threadId ?? null, from: status.from, sentAt: new Date().toISOString() };
  }
  async profile() {
    const data = await this.api("users/me/profile");
    return { email: data.emailAddress, messagesTotal: data.messagesTotal };
  }
  /** Mail received since the given time, newest first, spam included: sign-in codes often land there. */
  async recent(since) {
    const list = await this.api("users/me/messages", { q: `after:${Math.floor(since / 1000)} in:anywhere -in:chats`, maxResults: String(MAX_MESSAGES) });
    const messages = [];
    for (const { id } of list.messages ?? []) {
      let parsed = this.messages.get(id);
      if (!parsed) {
        parsed = parseGmailMessage(await this.api(`users/me/messages/${encodeURIComponent(id)}`, { format: "full" }));
        this.messages.set(id, parsed);
        if (this.messages.size > CACHED_MESSAGES) this.messages.delete(this.messages.keys().next().value);
      }
      if (Date.parse(parsed.receivedAt) >= since) messages.push(parsed);
    }
    return messages.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  }
  /** Codes and same-site links from recent mail about the hinted sites. */
  async findVerification({ hints, minutes = DEFAULT_LOOKBACK_MINUTES }) {
    const parsedHints = parseHints(hints);
    const span = Number(minutes);
    if (!Number.isFinite(span) || span <= 0 || span > MAX_LOOKBACK_MINUTES) throw new MailboxError(`minutes 必须在 1 到 ${MAX_LOOKBACK_MINUTES} 之间。`, 400);
    const since = Date.now() - span * 60000;
    const recent = await this.recent(since);
    const messages = recent.map(message => matchVerification(message, parsedHints)).filter(Boolean);
    return { mailbox: this.store.gmailView().email, since: new Date(since).toISOString(), checked: recent.length, messages };
  }
}
