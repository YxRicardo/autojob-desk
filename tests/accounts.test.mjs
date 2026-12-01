import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { AccountStore, generatePassword, normalizeScope, scopeChain } from "../scripts/account-store.mjs";
import { extractCodes, GMAIL_SCOPE, GMAIL_SEND_SCOPE, Mailbox, matchVerification, parseGmailMessage, parseHints, siteBase } from "../scripts/mailbox.mjs";
import { runAccounts } from "../scripts/accounts.mjs";
import { applicationCommand, readApplicationJson, requestSubmit, writeApplicationJson } from "../scripts/applications.mjs";
import { agentArgs } from "../ui/agent.mjs";
import { createApp } from "../ui/server.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";

// Invented logins, a fixed test key and a local fake Google only: no real mailbox, site or DPAPI key is touched.
const root = resolve("runs", `.accounts-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let index = 0;
const freshStore = () => {
  const dir = join(root, `store-${++index}`);
  mkdirSync(dir, { recursive: true });
  return new AccountStore({ root: dir, key: randomBytes(32) });
};

test("logins are encrypted at rest and resolved from the most specific site to default", () => {
  const store = freshStore();
  store.saveCredential({ scope: "default", email: "fixture@example.invalid", password: "Default-Secret-1" });
  store.saveCredential({ scope: "https://www.myworkdayjobs.com/en-US", email: "workday@example.invalid", password: "Workday-Secret-2" });
  const disk = readFileSync(store.path, "utf8");
  assert.doesNotMatch(disk, /Default-Secret-1|Workday-Secret-2/);
  assert.equal(store.credentials().find(row => row.scope === "myworkdayjobs.com").email, "workday@example.invalid");
  assert.ok(store.credentials().every(row => !("password" in row)));
  assert.equal(store.resolve("fictional.wd5.myworkdayjobs.com").password, "Workday-Secret-2");
  assert.equal(store.resolve("boards.greenhouse.io").scope, "default");
  assert.throws(() => store.saveCredential({ scope: "myworkdayjobs.com", email: "x@example.invalid", password: "p" }), /已经保存过/);
  assert.throws(() => store.saveCredential({ scope: "not a host", email: "x@example.invalid", password: "p" }), /域名/);
  // Another key cannot read the file, and a tampered value is refused rather than misread.
  assert.throws(() => new AccountStore({ root: store.root, key: randomBytes(32) }).resolve("myworkdayjobs.com"), /无法解密/);
  assert.deepEqual(scopeChain("a.b.example.com"), ["a.b.example.com", "b.example.com", "example.com"]);
  assert.equal(normalizeScope("WWW.Example.COM."), "example.com");
});

test("register saves a generated password first; reset keeps the old ones and never replaces the default login", () => {
  const store = freshStore();
  assert.throws(() => store.register("fictional.wd1.myworkdayjobs.com"), /有效的登录邮箱/);
  store.saveCredential({ scope: "default", email: "fixture@example.invalid", password: "Default-Secret-1" });
  const created = store.register("fictional.wd1.myworkdayjobs.com", { length: 12, symbols: false });
  assert.equal(created.email, "fixture@example.invalid");
  assert.match(created.password, /^[A-Za-z0-9]{12}$/);
  assert.equal(store.resolve("fictional.wd1.myworkdayjobs.com").password, created.password);
  assert.equal(store.credentials().find(row => row.id === created.id).source, "agent");
  assert.throws(() => store.register("fictional.wd1.myworkdayjobs.com"), /已经保存过/);

  const reset = store.reset("fictional.wd1.myworkdayjobs.com");
  assert.equal(reset.id, created.id);
  assert.notEqual(reset.password, created.password);
  assert.deepEqual(store.revealPassword(created.id), { password: reset.password, previousPasswords: [created.password] });

  // The default login is shared by many sites: a reset for one site gets its own entry instead.
  const own = store.reset("boards.greenhouse.io");
  assert.equal(own.scope, "boards.greenhouse.io");
  assert.equal(store.resolve("example.org").password, "Default-Secret-1");
  assert.deepEqual(store.revealPassword(own.id).previousPasswords, ["Default-Secret-1"]);

  for (let i = 0; i < 20; i++) {
    const password = generatePassword();
    assert.match(password, /[a-z]/); assert.match(password, /[A-Z]/); assert.match(password, /\d/); assert.match(password, /[!@#$%*_-]/);
  }
  assert.throws(() => generatePassword({ length: 4 }), /8 到 64/);
});

test("a new Gmail client secret keeps the connection; a different client drops it", () => {
  const store = freshStore();
  assert.throws(() => store.saveGmailClient({ clientId: "nope", clientSecret: "s" }), /Client ID/);
  store.saveGmailClient({ clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-1" });
  store.saveGmailConnection({ email: "fixture@example.invalid", refreshToken: "refresh-1" });
  assert.doesNotMatch(readFileSync(store.path, "utf8"), /client-secret-1|refresh-1/);
  store.saveGmailClient({ clientId: "fixture.apps.googleusercontent.com", clientSecret: "" });
  assert.equal(store.gmailSecrets().refreshToken, "refresh-1");
  store.saveGmailClient({ clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-2" });
  assert.deepEqual(store.gmailSecrets(), { clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-2", refreshToken: "refresh-1", email: "fixture@example.invalid" });
  store.saveGmailClient({ clientId: "other.apps.googleusercontent.com", clientSecret: "client-secret-3" });
  assert.equal(store.gmailView().connected, false);
});

const encode = (text) => Buffer.from(text).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
function fakeMessage({ id = randomUUID(), from, subject, html, plain, at = Date.now() }) {
  const parts = [];
  if (plain) parts.push({ mimeType: "text/plain", body: { data: encode(plain) } });
  if (html) parts.push({ mimeType: "text/html", body: { data: encode(html) } });
  return { id, internalDate: String(at), payload: { mimeType: "multipart/alternative", headers: [{ name: "From", value: from }, { name: "Subject", value: subject }], parts } };
}

test("codes and same-site links are taken from mail about the hinted site; links elsewhere are never handed over", () => {
  assert.deepEqual(extractCodes("Your verification code is 482913.\nIt expires soon.\n© 2026 Fictional"), ["482913"]);
  assert.deepEqual(extractCodes("Enter this code to confirm you're a human:\nCfp9kXzR"), ["Cfp9kXzR"]);
  assert.deepEqual(extractCodes("Security code: 123 456"), ["123456"]);
  assert.deepEqual(extractCodes("Welcome to the newsletter"), []);
  assert.equal(siteBase("fictional.wd5.myworkdayjobs.com"), "myworkdayjobs.com");
  assert.equal(siteBase("jobs.example.co.uk"), "example.co.uk");

  const message = parseGmailMessage(fakeMessage({ from: "Fictional Labs <no-reply@greenhouse-mail.io>", subject: "Verify your email for Fictional Labs",
    html: `<p>Hi&nbsp;Fictional,</p><p>Your code: <b>551234</b></p><a href="https://boards.greenhouse.io/verify?t=1&amp;u=2">Verify email</a>
      <a href="https://evil.example/verify">Verify here instead</a><a href="https://boards.greenhouse.io/privacy">Privacy</a>` }));
  const match = matchVerification(message, parseHints(["boards.greenhouse.io"]));
  assert.deepEqual(match.codes, ["551234"]);
  assert.deepEqual(match.links, [{ url: "https://boards.greenhouse.io/verify?t=1&u=2", text: "Verify email" }]);
  // A company name finds mail sent from another domain; mail about other sites is left out.
  assert.ok(matchVerification(parseGmailMessage(fakeMessage({ from: "Workday <noreply@myworkday.com>", subject: "Fictional Labs account", plain: "Code 7788 99" })), parseHints(["fictional.wd5.myworkdayjobs.com", "Fictional Labs"])));
  assert.equal(matchVerification(parseGmailMessage(fakeMessage({ from: "Shop <deals@store.example>", subject: "Your code", plain: "Code 123456" })), parseHints(["boards.greenhouse.io"])), null);
  assert.throws(() => parseHints([]), /域名/);
});

test("agent CLIs receive the session token, and Claude may run accounts.mjs", () => {
  const token = randomUUID();
  const search = agentArgs("codex", resolve("."), { uiPort: 4321, sessionToken: token });
  assert.ok(search.includes(`shell_environment_policy.set.AUTO_JOB_SESSION_TOKEN='${token}'`));
  assert.ok(search.includes("shell_environment_policy.set.AUTO_JOB_UI_PORT='4321'"));
  assert.ok(search.includes("sandbox_workspace_write.network_access=true"));
  const worker = agentArgs("codex", resolve("."), { uiPort: 4321, sessionToken: token, applicationToken: randomUUID() });
  assert.ok(worker.includes("sandbox_workspace_write.network_access=true"));
  assert.equal(worker[worker.indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(worker[worker.indexOf("--ask-for-approval") + 1], "on-request");
  assert.ok(worker.includes("features.node_repl=false"));
  assert.throws(() => agentArgs("codex", resolve("."), { sessionToken: "x'; rm" }), /无效/);
  const claude = agentArgs("claude", join(root, "claude-config"), { uiPort: 4321 });
  assert.match(claude[claude.indexOf("--allowedTools") + 1], /Bash\(node scripts\/accounts\.mjs:\*\)/);
});

/** A local stand-in for Google's token endpoint and the Gmail API. */
async function fakeGoogle() {
  const state = { messages: [], revoked: false, tokenRequests: [], downloads: [] };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      state.tokenRequests.push(Object.fromEntries(form));
      if (form.get("grant_type") === "authorization_code" && form.get("code") === "good-code" && form.get("code_verifier")) {
        return send(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: `${GMAIL_SCOPE} openid` });
      }
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "refresh-1" && !state.revoked) {
        return send(200, { access_token: "access-2", expires_in: 3600, scope: GMAIL_SCOPE });
      }
      return send(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    }
    if (!["Bearer access-1", "Bearer access-2"].includes(req.headers.authorization)) return send(401, { error: { message: "unauthenticated" } });
    if (url.pathname === "/gmail/v1/users/me/profile") return send(200, { emailAddress: "fixture@example.invalid", messagesTotal: state.messages.length });
    if (url.pathname === "/gmail/v1/users/me/messages") return send(200, { messages: state.messages.map(({ id }) => ({ id })) });
    const one = state.messages.find(message => url.pathname === `/gmail/v1/users/me/messages/${message.id}`);
    if (one) state.downloads.push(one.id);
    return one ? send(200, one) : send(404, { error: { message: "not found" } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  return { state, server, endpoints: { authorize: `${base}/authorize`, token: `${base}/token`, gmail: `${base}/gmail/v1` } };
}

test("each mail is downloaded from Gmail once however often a worker asks for a code; a new client or mailbox reads it again", async () => {
  const google = await fakeGoogle();
  const store = { gmailSecrets: () => ({ clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-1", refreshToken: "refresh-1" }),
    gmailError() {}, gmailView: () => ({ email: "fixture@example.invalid" }), disconnectGmail() {} };
  const mailbox = new Mailbox({ store, endpoints: google.endpoints });
  const ask = async () => (await mailbox.findVerification({ hints: ["fictional.wd5.myworkdayjobs.com", "Fictional Labs"] })).messages.map(message => message.codes);
  try {
    google.state.messages.push(fakeMessage({ from: "Workday <noreply@myworkday.com>", subject: "Fictional Labs: verify your account",
      plain: "Your verification code is 904512.", at: Date.now() - 60000 }));
    assert.deepEqual(await ask(), [["904512"]]);
    assert.deepEqual(await ask(), [["904512"]]);
    assert.equal(google.state.downloads.length, 1);
    // Only the new mail is downloaded; the list itself is asked for every time.
    google.state.messages.push(fakeMessage({ from: "Workday <noreply@myworkday.com>", subject: "Fictional Labs: new code",
      plain: "Your verification code is 731864.", at: Date.now() - 1000 }));
    assert.deepEqual(await ask(), [["731864"], ["904512"]]);
    assert.equal(google.state.downloads.length, 2);
    mailbox.reset();
    assert.deepEqual(await ask(), [["731864"], ["904512"]]);
    assert.equal(google.state.downloads.length, 4);
  } finally {
    google.server.close();
  }
});

test("HTTP: Gmail connects through the local callback, and only the current agent session may use logins and codes", async () => {
  const google = await fakeGoogle();
  const f = seedApplicationFixtures(join(root, "server"));
  const launches = [];
  const app = createApp({ root: f.root, port: 4240, secretKey: randomBytes(32), mailbox: { endpoints: google.endpoints },
    applicationLaunch: async (...args) => launches.push(args) });
  if (!app.server.listening) await once(app.server, "listening");
  const base = "http://127.0.0.1:4240";
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  try {
    // The page's endpoints need its origin, like every other write.
    assert.equal((await post("/api/accounts/credentials", { scope: "default", email: "fixture@example.invalid", password: "Default-Secret-1" }, {})).status, 403);
    assert.equal((await post("/api/accounts/credentials", { scope: "default", email: "fixture@example.invalid", password: "Default-Secret-1" })).status, 200);
    const view = await (await fetch(`${base}/api/accounts`)).json();
    assert.equal(view.credentials.length, 1);
    assert.doesNotMatch(JSON.stringify(view), /Default-Secret-1/);
    assert.equal((await (await post("/api/accounts/credentials/reveal", { id: view.credentials[0].id })).json()).password, "Default-Secret-1");

    assert.equal((await post("/api/accounts/gmail/connect")).status, 409);
    assert.equal((await post("/api/accounts/gmail/client", { clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-1" })).status, 200);
    const { authUrl } = await (await post("/api/accounts/gmail/connect")).json();
    const consent = new URL(authUrl);
    assert.equal(consent.searchParams.get("client_id"), "fixture.apps.googleusercontent.com");
    assert.equal(consent.searchParams.get("redirect_uri"), `${base}/api/accounts/gmail/callback`);
    // Reading is required; sending is asked for in the same screen but may be left unticked.
    assert.equal(consent.searchParams.get("scope"), `${GMAIL_SCOPE} ${GMAIL_SEND_SCOPE}`);
    assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
    const forged = await fetch(`${base}/api/accounts/gmail/callback?code=good-code&state=forged`);
    assert.equal(forged.status, 400);
    const callback = await fetch(`${base}/api/accounts/gmail/callback?code=good-code&state=${consent.searchParams.get("state")}`);
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /fixture@example\.invalid/);
    // A consent link works once.
    assert.equal((await fetch(`${base}/api/accounts/gmail/callback?code=good-code&state=${consent.searchParams.get("state")}`)).status, 400);
    const connected = await (await fetch(`${base}/api/accounts`)).json();
    assert.equal(connected.gmail.connected, true);
    // This fake Google granted reading only, so application emails stay off.
    assert.equal(connected.gmail.canSend, false);
    assert.equal(connected.gmail.email, "fixture@example.invalid");
    assert.doesNotMatch(JSON.stringify(connected), /client-secret-1|refresh-1/);

    // No agent session yet: nothing can use the store.
    assert.equal((await post("/api/internal/accounts", { action: "resolve", site: "example.org", token: randomUUID() }, {})).status, 403);

    // A local fictitious application queue stands in for a worker session.
    const start = { selections: [{ runId: f.runId, key: "priority", fingerprint: (await (await fetch(`${base}/api/applications`)).json()).candidates.find(row => row.key === "priority").fingerprint }],
      agent: "codex", materials: applicationMaterials(f.root) };
    assert.equal((await post("/api/applications/start", start)).status, 200);
    const sessionToken = launches.at(-1)[2].authToken;
    const env = { AUTO_JOB_SESSION_TOKEN: sessionToken, AUTO_JOB_UI_PORT: "4240" };
    assert.equal((await post("/api/internal/accounts", { action: "resolve", site: "example.org", token: sessionToken }, { origin: "https://evil.example" })).status, 403);
    await assert.rejects(runAccounts(["resolve", "example.org"], { ...env, AUTO_JOB_SESSION_TOKEN: randomUUID() }), /授权/);
    await assert.rejects(runAccounts(["resolve", "example.org"], { AUTO_JOB_UI_PORT: "4240" }), /会话令牌/);

    const resolved = await runAccounts(["resolve", "fictional.wd5.myworkdayjobs.com"], env);
    const { scope, email, password } = resolved.credential;
    assert.deepEqual({ scope, email, password }, { scope: "default", email: "fixture@example.invalid", password: "Default-Secret-1" });
    const registered = await runAccounts(["register", "fictional.wd5.myworkdayjobs.com", "--length", "14"], env);
    assert.equal(registered.credential.password.length, 14);
    assert.equal((await runAccounts(["resolve", "fictional.wd5.myworkdayjobs.com"], env)).credential.password, registered.credential.password);

    google.state.messages.push(fakeMessage({ from: "Workday <noreply@myworkday.com>", subject: "Fictional Labs: verify your account",
      plain: "Your verification code is 904512.", at: Date.now() - 60000 }));
    google.state.messages.push(fakeMessage({ from: "Old <noreply@myworkday.com>", subject: "Fictional Labs: verify your account",
      plain: "Your verification code is 111111.", at: Date.now() - 3 * 3600 * 1000 }));
    const found = await runAccounts(["code", "fictional.wd5.myworkdayjobs.com", "Fictional Labs", "--wait", "0"], env);
    assert.equal(found.mailbox, "fixture@example.invalid");
    assert.deepEqual(found.messages.map(message => message.codes), [["904512"]]);
    assert.match(found.warning, /untrusted/);
    const activity = (await (await fetch(`${base}/api/accounts`)).json()).activity;
    assert.ok(activity.some(row => /注册/.test(row.text)) && activity.some(row => /验证邮件/.test(row.text)));
    assert.doesNotMatch(JSON.stringify(activity), new RegExp(registered.credential.password.replace(/[$*]/g, "\\$&")));

    // An expired Google authorization is reported to the agent and shown in the page.
    google.state.revoked = true;
    // Saving the client again drops the cached access token, so the next request has to refresh.
    await post("/api/accounts/gmail/client", { clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-1" });
    await assert.rejects(runAccounts(["code", "myworkdayjobs.com", "--wait", "0"], env), /重新连接/);
    assert.match((await (await fetch(`${base}/api/accounts`)).json()).gmail.lastError.message, /授权已失效/);
    google.state.revoked = false;
  } finally {
    await app.close();
    google.server.close();
  }
});

test("HTTP: after the final click, a mailbox code allows one more click only when read after the verification request", async () => {
  const google = await fakeGoogle();
  const f = seedApplicationFixtures(join(root, "verification"));
  const launches = [];
  const app = createApp({ root: f.root, port: 4241, secretKey: randomBytes(32), mailbox: { endpoints: google.endpoints },
    applicationLaunch: async (...args) => launches.push(args) });
  if (!app.server.listening) await once(app.server, "listening");
  const base = "http://127.0.0.1:4241";
  const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body ?? {}) });
  try {
    await post("/api/accounts/gmail/client", { clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-1" });
    const state = new URL((await (await post("/api/accounts/gmail/connect")).json()).authUrl).searchParams.get("state");
    assert.equal((await fetch(`${base}/api/accounts/gmail/callback?code=good-code&state=${state}`)).status, 200);
    const fingerprint = (await (await fetch(`${base}/api/applications`)).json()).candidates.find(row => row.key === "priority").fingerprint;
    assert.equal((await post("/api/applications/start", { selections: [{ runId: f.runId, key: "priority", fingerprint }], agent: "codex", materials: applicationMaterials(f.root) })).status, 200);
    const queue = app.applications.active; const item = queue.items[0];
    const dir = join(f.root, "runs", queue.id);
    const env = { AUTO_JOB_APPLICATION_TOKEN: item.token, AUTO_JOB_SESSION_TOKEN: launches.at(-1)[2].authToken, AUTO_JOB_UI_PORT: "4241" };
    prepareFixtureResume(dir, env);
    const { reviewSha256 } = prepareFixtureReview(dir, env);
    await app.applications.tick();
    assert.equal((await post("/api/applications/review", { decision: "approve", batchId: queue.id, itemId: item.id, reviewSha256 })).status, 200);
    assert.equal((await requestSubmit(dir, env)).status, "submitting");

    // A sign-in code mailed before the final click, still within the mailbox's look-back window.
    google.state.messages.push(fakeMessage({ from: "Fictional Labs <no-reply@greenhouse-mail.io>", subject: "Fictional Labs sign-in code",
      plain: "Your verification code is 482913.", at: Date.now() - 5 * 60000 }));
    // A code read before the site asked for one (before `verification`) does not allow a second click.
    await runAccounts(["code", "boards.greenhouse.io", "Fictional Labs", "--wait", "0"], env);
    await assert.rejects(requestSubmit(dir, env), /重复提交/);

    applicationCommand("verification", dir, "Site emailed a code after the final click.", env);
    // Read after `verification`, the earlier sign-in code is still not the one this page asks for.
    assert.deepEqual((await runAccounts(["code", "boards.greenhouse.io", "Fictional Labs", "--wait", "0"], env)).messages.map(message => message.codes), [["482913"]]);
    assert.equal(readApplicationJson(join(dir, "application-queue.json")).items[0].verification.mailboxAt, undefined);
    await assert.rejects(requestSubmit(dir, env), /重复提交/);

    google.state.messages.push(fakeMessage({ from: "Fictional Labs <no-reply@greenhouse-mail.io>", subject: "Fictional Labs security code",
      plain: "Enter this code to confirm you're a human:\nCfp9kXzR" }));
    const found = await runAccounts(["code", "boards.greenhouse.io", "Fictional Labs", "--wait", "0"], env);
    assert.deepEqual(found.messages[0].codes, ["Cfp9kXzR"]);
    assert.ok(readApplicationJson(join(dir, "application-queue.json")).items[0].verification.mailboxAt);
    assert.equal((await requestSubmit(dir, env)).afterVerification, true);
    // One code request allows one click.
    await assert.rejects(requestSubmit(dir, env), /重复提交/);
  } finally {
    await app.close();
    google.server.close();
  }
});
