// Website logins and the Gmail connection, encrypted in secrets/accounts.json. Only the UI server opens this store;
// agents reach it through `accounts.mjs`, which asks the server over 127.0.0.1 with their session token.
import { createCipheriv, createDecipheriv, randomBytes, randomInt, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SECRETS_DIR = "secrets";
const STORE_FILE = "accounts.json";
const KEY_FILE = "master.key";
// A reset keeps the passwords it replaced, so a site that never took the new one can still be signed in to.
const PASSWORD_HISTORY = 3;

function writeAtomic(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

/** Windows DPAPI (CurrentUser) through Windows PowerShell; the bytes travel in an environment variable, never argv. */
function dpapi(direction, bytes) {
  const script = `Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String($env:AUTO_JOB_DPAPI_IN); `
    + `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${direction}($b, $null, 'CurrentUser'))`;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, AUTO_JOB_DPAPI_IN: bytes.toString("base64") }, windowsHide: true, encoding: "utf8", timeout: 30000,
  });
  return Buffer.from(output.trim(), "base64");
}

/**
 * The 32-byte key every secret is encrypted with. On Windows it is itself sealed with DPAPI, so the store is useless
 * when copied to another machine or user; elsewhere it is a file only its owner may read.
 */
export function loadMasterKey(root) {
  const dir = join(root, SECRETS_DIR);
  const path = join(dir, KEY_FILE);
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const key = saved.protection === "dpapi" ? dpapi("Unprotect", Buffer.from(saved.key, "base64")) : Buffer.from(saved.key, "base64");
    if (key.length !== 32) throw new Error("secrets/master.key 无效。");
    return key;
  }
  mkdirSync(dir, { recursive: true });
  const key = randomBytes(32);
  const windows = process.platform === "win32";
  writeAtomic(path, `${JSON.stringify({ version: 1, protection: windows ? "dpapi" : "file",
    key: (windows ? dpapi("Protect", key) : key).toString("base64") }, null, 2)}\n`);
  if (!windows) chmodSync(path, 0o600);
  return key;
}

export function encryptSecret(key, context, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

export function decryptSecret(key, context, sealed) {
  const [version, iv, tag, data] = String(sealed ?? "").split(":");
  if (version !== "v1" || !iv || !tag || data === undefined) throw new Error("保存的密钥格式无效。");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("无法解密保存的账号信息（密钥不匹配或文件被改动）。");
  }
}

/**
 * Where a login applies: "default", or a host name. Pasted URLs are reduced to their host and a leading www. is
 * dropped, since sites serve the same accounts with and without it.
 */
export function normalizeScope(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  if (text === "default") return "default";
  let host = "";
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`).hostname; } catch { /* Reported below. */ }
  host = host.replace(/^www\./, "").replace(/\.$/, "");
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host)) {
    throw new Error("网站请填写域名（例如 greenhouse.io 或 stripe.wd5.myworkdayjobs.com），或 default。");
  }
  return host;
}

/** The host and each parent domain with at least two labels, most specific first. */
export function scopeChain(host) {
  const labels = host.split(".");
  return labels.slice(0, -1).map((_, index) => labels.slice(index).join("."));
}

const LOWER = "abcdefghijkmnopqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%*-_";

/** A random password with every character class most sites ask for; options cover sites with stricter rules. */
export function generatePassword({ length = 16, symbols = true } = {}) {
  const size = Number(length);
  if (!Number.isInteger(size) || size < 8 || size > 64) throw new Error("密码长度必须是 8 到 64 之间的整数。");
  const sets = [LOWER, UPPER, DIGITS, ...(symbols ? [SYMBOLS] : [])];
  const all = sets.join("");
  const chars = sets.map(set => set[randomInt(set.length)]);
  while (chars.length < size) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/** What Auto_Job may tell the paired Telegram chat about; each kind can be switched off (all on until the user does). */
export const TELEGRAM_EVENTS = ["review", "permission", "question", "result", "queue"];

function telegramNotify(saved) {
  return Object.fromEntries(TELEGRAM_EVENTS.map(kind => [kind, saved?.[kind] !== false]));
}

/** A saved mute is { until: ISO } (ends by itself) or { until: null } (until the user lifts it). */
function telegramMute(saved) {
  return saved && typeof saved === "object" ? { until: typeof saved.until === "string" ? saved.until : null } : null;
}

function cleanEmail(raw) {
  const email = String(raw ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error("请填写有效的登录邮箱。");
  return email;
}

function cleanNote(raw) {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
}

export class AccountStore {
  /** key: a 32-byte Buffer (tests), or omitted to load secrets/master.key on first use. */
  constructor({ root, key }) {
    this.root = root;
    this.path = join(root, SECRETS_DIR, STORE_FILE);
    this.injectedKey = key ?? null;
    this.cachedKey = null;
  }
  key() {
    if (this.injectedKey) return this.injectedKey;
    this.cachedKey ??= loadMasterKey(this.root);
    return this.cachedKey;
  }
  read() {
    if (!existsSync(this.path)) return { version: 1, gmail: null, credentials: [] };
    const data = JSON.parse(readFileSync(this.path, "utf8").replace(/^﻿/, ""));
    if (data?.version !== 1 || !Array.isArray(data.credentials)) throw new Error("secrets/accounts.json 格式无效。");
    return data;
  }
  write(data) {
    mkdirSync(join(this.root, SECRETS_DIR), { recursive: true });
    writeAtomic(this.path, `${JSON.stringify(data, null, 2)}\n`);
  }
  seal(context, value) { return encryptSecret(this.key(), context, value); }
  open(context, value) { return decryptSecret(this.key(), context, value); }

  // ---- Website logins ------------------------------------------------------------------------

  /** For the page: never the password itself. */
  credentials() {
    return this.read().credentials.map(({ password, previousPasswords, ...row }) => ({ ...row, previousCount: previousPasswords?.length ?? 0 }))
      .sort((a, b) => (a.scope === "default" ? -1 : b.scope === "default" ? 1 : a.scope.localeCompare(b.scope)));
  }
  find(data, id) {
    const row = data.credentials.find(entry => entry.id === id);
    if (!row) throw new Error("找不到这个账号。");
    return row;
  }
  revealPassword(id) {
    const row = this.find(this.read(), id);
    return { password: this.open("credential.password", row.password),
      previousPasswords: (row.previousPasswords ?? []).map(sealed => this.open("credential.password", sealed)) };
  }
  /** Adds a login, or edits one by id; an edit without a password keeps the saved one. */
  saveCredential({ id, scope, email, password, note }, source = "user") {
    const data = this.read();
    const clean = { scope: normalizeScope(scope), email: cleanEmail(email), note: cleanNote(note) };
    const other = data.credentials.find(row => row.scope === clean.scope && row.id !== id);
    if (other) throw new Error(`已经保存过 ${clean.scope} 的账号，请直接修改那一条。`);
    const now = new Date().toISOString();
    if (id) {
      const row = this.find(data, id);
      if (typeof password === "string" && password !== "") {
        if (password !== this.open("credential.password", row.password)) {
          row.previousPasswords = [row.password, ...(row.previousPasswords ?? [])].slice(0, PASSWORD_HISTORY);
        }
        row.password = this.seal("credential.password", password);
      }
      Object.assign(row, clean, { updatedAt: now });
      this.write(data);
      return row.id;
    }
    if (typeof password !== "string" || !password) throw new Error("请填写密码。");
    const row = { id: randomUUID(), ...clean, password: this.seal("credential.password", password), previousPasswords: [],
      source, createdAt: now, updatedAt: now };
    data.credentials.push(row);
    this.write(data);
    return row.id;
  }
  deleteCredential(id) {
    const data = this.read();
    this.find(data, id);
    data.credentials = data.credentials.filter(row => row.id !== id);
    this.write(data);
  }
  /** The login for a site: the most specific saved host or parent domain, else "default"; null when none. */
  resolve(site) {
    const host = normalizeScope(site);
    if (host === "default") throw new Error("请写网站的域名。");
    const data = this.read();
    for (const scope of [...scopeChain(host), "default"]) {
      const row = data.credentials.find(entry => entry.scope === scope);
      if (row) return { id: row.id, scope, email: row.email, password: this.open("credential.password", row.password) };
    }
    return null;
  }
  /**
   * An agent is about to create an account on this exact host: a new password is generated and saved before the form
   * is sent, so the account is never left without its password on file. The email defaults to the default login's.
   */
  register(site, { email, length, symbols, note } = {}) {
    const scope = normalizeScope(site);
    if (scope === "default") throw new Error("请写要注册的网站域名。");
    const data = this.read();
    const existing = data.credentials.find(row => row.scope === scope);
    if (existing) throw new Error(`已经保存过 ${scope} 的账号（${existing.email}）：请先用 resolve 登录；密码不对时用 reset。`);
    const fallback = data.credentials.find(row => row.scope === "default")?.email ?? data.gmail?.email;
    const login = cleanEmail(email || fallback);
    const password = generatePassword({ length, symbols });
    const now = new Date().toISOString();
    const row = { id: randomUUID(), scope, email: login, note: cleanNote(note || "Agent 自动注册"), password: this.seal("credential.password", password),
      previousPasswords: [], source: "agent", createdAt: now, updatedAt: now };
    data.credentials.push(row);
    this.write(data);
    return { id: row.id, scope, email: login, password };
  }
  /**
   * A forgotten or rejected password is being reset on the site. Without a saved login for that exact host, the
   * default login's email gets its own entry, so the default password itself is never replaced by an agent.
   */
  reset(site, { length, symbols } = {}) {
    const scope = normalizeScope(site);
    if (scope === "default") throw new Error("请写要重设密码的网站域名。");
    const data = this.read();
    const password = generatePassword({ length, symbols });
    const now = new Date().toISOString();
    let row = scopeChain(scope).map(name => data.credentials.find(entry => entry.scope === name)).find(Boolean);
    if (row) {
      row.previousPasswords = [row.password, ...(row.previousPasswords ?? [])].slice(0, PASSWORD_HISTORY);
      row.password = this.seal("credential.password", password);
      row.updatedAt = now;
    } else {
      const fallback = data.credentials.find(entry => entry.scope === "default");
      if (!fallback) throw new Error(`没有 ${scope} 的账号，也没有默认账号，无法重设密码。`);
      row = { id: randomUUID(), scope, email: fallback.email, note: "Agent 重设密码（原为默认账号）", password: this.seal("credential.password", password),
        previousPasswords: [fallback.password], source: "agent", createdAt: now, updatedAt: now };
      data.credentials.push(row);
    }
    this.write(data);
    return { id: row.id, scope: row.scope, email: row.email, password };
  }

  // ---- Gmail ---------------------------------------------------------------------------------

  /** For the page: whether a client and a mailbox are set up, never their secrets. */
  gmailView() {
    const gmail = this.read().gmail;
    return { clientId: gmail?.clientId ?? "", hasClientSecret: Boolean(gmail?.clientSecret), connected: Boolean(gmail?.refreshToken),
      // Whether the user granted the send permission when connecting; a mailbox connected before it existed has not.
      canSend: Boolean(gmail?.refreshToken && gmail.canSend === true),
      email: gmail?.email ?? null, connectedAt: gmail?.connectedAt ?? null, lastError: gmail?.lastError ?? null };
  }
  /** Server only: the decrypted OAuth client and refresh token. */
  gmailSecrets() {
    const gmail = this.read().gmail;
    if (!gmail?.clientId || !gmail.clientSecret) return null;
    return { clientId: gmail.clientId, clientSecret: this.open("gmail.clientSecret", gmail.clientSecret),
      refreshToken: gmail.refreshToken ? this.open("gmail.refreshToken", gmail.refreshToken) : null, email: gmail.email ?? null };
  }
  /** A different client voids the connection, since its refresh token belongs to the old client; a new secret does not. */
  saveGmailClient({ clientId, clientSecret }) {
    const id = String(clientId ?? "").trim();
    const secret = String(clientSecret ?? "").trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) throw new Error("Client ID 应以 .apps.googleusercontent.com 结尾。");
    const data = this.read();
    const same = data.gmail?.clientId === id;
    if (!secret && !(same && data.gmail?.clientSecret)) throw new Error("请填写 Client secret。");
    const sealed = secret ? { clientSecret: this.seal("gmail.clientSecret", secret) } : {};
    data.gmail = same ? { ...data.gmail, ...sealed } : { clientId: id, ...sealed };
    this.write(data);
  }
  saveGmailConnection({ email, refreshToken, canSend = false }) {
    const data = this.read();
    if (!data.gmail?.clientId) throw new Error("请先保存 OAuth 客户端。");
    data.gmail = { ...data.gmail, email, refreshToken: this.seal("gmail.refreshToken", refreshToken), canSend: canSend === true,
      connectedAt: new Date().toISOString(), lastError: null };
    this.write(data);
  }
  gmailError(message) {
    const data = this.read();
    if (!data.gmail) return;
    data.gmail.lastError = message ? { message: String(message).slice(0, 500), at: new Date().toISOString() } : null;
    this.write(data);
  }
  disconnectGmail() {
    const data = this.read();
    if (data.gmail) {
      const { refreshToken, email, canSend, connectedAt, lastError, ...client } = data.gmail;
      data.gmail = client;
      this.write(data);
    }
  }

  // ---- Telegram ------------------------------------------------------------------------------

  /** For the page: the bot and the paired chat, never the bot token. */
  telegramView() {
    const telegram = this.read().telegram;
    return { configured: Boolean(telegram?.token), botUsername: telegram?.botUsername ?? null, chat: telegram?.chat ?? null,
      sendScreenshots: telegram?.sendScreenshots !== false, notify: telegramNotify(telegram?.notify), mute: telegramMute(telegram?.mute),
      lastError: telegram?.lastError ?? null };
  }
  /** Server only: the decrypted bot token and the paired chat. */
  telegramSecrets() {
    const telegram = this.read().telegram;
    if (!telegram?.token) return null;
    return { token: this.open("telegram.token", telegram.token), botUsername: telegram.botUsername, chat: telegram.chat ?? null,
      sendScreenshots: telegram.sendScreenshots !== false, notify: telegramNotify(telegram.notify), mute: telegramMute(telegram.mute) };
  }
  /** A different bot drops the paired chat: that chat talked to the old bot. */
  saveTelegramBot({ token, botId, botUsername }) {
    const data = this.read();
    const same = data.telegram?.botId === botId;
    data.telegram = { ...(same ? data.telegram : {}), token: this.seal("telegram.token", token), botId, botUsername, lastError: null };
    this.write(data);
  }
  saveTelegramChat(chat) {
    const data = this.read();
    if (!data.telegram?.token) throw new Error("请先保存 Telegram 机器人令牌。");
    data.telegram = { ...data.telegram, chat: chat ? { ...chat, pairedAt: new Date().toISOString() } : null };
    this.write(data);
  }
  /** Changes only what is given: notify is a partial { kind: boolean }, mute is { until: ISO | null } (null until: no end) or null to lift it. */
  saveTelegramSettings({ sendScreenshots, notify, mute }) {
    const data = this.read();
    if (!data.telegram?.token) throw new Error("请先保存 Telegram 机器人令牌。");
    const next = { ...data.telegram };
    if (sendScreenshots !== undefined) next.sendScreenshots = sendScreenshots !== false;
    if (notify !== undefined) {
      const changes = notify && typeof notify === "object" ? Object.entries(notify) : [];
      for (const [kind, on] of changes) {
        if (!TELEGRAM_EVENTS.includes(kind) || typeof on !== "boolean") throw new Error(`未知的通知设置：${kind}。`);
      }
      next.notify = telegramNotify({ ...next.notify, ...Object.fromEntries(changes) });
    }
    if (mute !== undefined) next.mute = mute ? { until: mute.until ?? null } : null;
    data.telegram = next;
    this.write(data);
  }
  telegramError(message) {
    const data = this.read();
    if (!data.telegram) return;
    const lastError = message ? { message: String(message).slice(0, 500), at: new Date().toISOString() } : null;
    // The poller reports the same failure on every retry; the file is written only when it changes.
    if ((data.telegram.lastError?.message ?? null) === (lastError?.message ?? null)) return;
    data.telegram.lastError = lastError;
    this.write(data);
  }
  removeTelegram() {
    const data = this.read();
    delete data.telegram;
    this.write(data);
  }
}
