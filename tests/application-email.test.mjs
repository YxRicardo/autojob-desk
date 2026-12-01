import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { ApplicationController, applicationCandidates, applicationCommand, readApplicationJson, recipientBelongsToEmployer, requestSubmit,
  writeApplicationJson } from "../scripts/applications.mjs";
import { buildMimeMessage, encodeHeader, GMAIL_SCOPE, GMAIL_SEND_SCOPE, singleAddress } from "../scripts/mailbox.mjs";
import { reviewText } from "../scripts/telegram.mjs";
import { createApp } from "../ui/server.mjs";
import { applicationMaterials } from "../scripts/application-resumes.mjs";
import { FIXTURE_PNG, prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";

// Fictitious jobs, an invented candidate and a local fake Google only: no real mailbox, posting or employer is touched.
const root = resolve("runs", `.application-email-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let index = 0;

/** A stand-in for the connected Gmail: records what the server would send and can be made to fail. */
function mockMail({ available = true } = {}) {
  const sent = [];
  const mail = { sent, available, failure: null,
    status: () => mail.available ? { available: true, from: "fixture@example.invalid", reason: null }
      : { available: false, from: null, reason: "还没有连接 Gmail：请在「个人资料」里连接邮箱。" },
    async send(message) {
      if (mail.failure) throw mail.failure;
      sent.push(message);
      return { id: "msg-1", threadId: "thr-1", from: "fixture@example.invalid", sentAt: new Date().toISOString() };
    } };
  return mail;
}
function fixture(mail = mockMail()) {
  const seeded = seedApplicationFixtures(join(root, String(++index)));
  const launches = []; const injected = []; const notes = [];
  const controller = new ApplicationController({ root: seeded.root, launch: async (...args) => { launches.push(args); }, stop: async () => {},
    inject: (token, text) => injected.push({ token, text }), notify: text => notes.push(text), mail });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  return { ...seeded, controller, launches, injected, notes, selection, mail };
}
const EVIDENCE = "Or email careers@fictionallabs.example directly.";
/** A worker that registered its resume and is ready to write an email review for the job. */
async function filled(f, options) {
  await f.controller.start(["priority"].map(f.selection), "codex", "", null, options);
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  prepareFixtureResume(dir, env);
  return worker(f, queue, dir, item, env);
}
function worker(f, queue, dir, item, env) {
  const input = applicationCommand("context", dir, null, env);
  const draft = (overrides = {}, email = {}) => {
    const shot = join(input.workDir, "browser", "application-route.png");
    mkdirSync(dirname(shot), { recursive: true });
    writeFileSync(shot, FIXTURE_PNG);
    const { addressEvidence, ...rest } = email;
    const path = join(input.workDir, `email-draft-${randomUUID()}.json`);
    writeApplicationJson(path, { employer: input.job.company, jobTitle: input.job.title, resumeVersion: input.tailoredResume?.version ?? "base",
      email: { to: "careers@fictionallabs.example", subject: "Application: Mock Software Engineer - Fictional Candidate",
        body: "Dear hiring team,\n\nI am Fictional Candidate and I would like to apply for the Mock Software Engineer role. My resume is attached.\n\nBest regards,\nFictional Candidate",
        ...rest, addressEvidence: { url: `${input.job.url}/contact`, text: EVIDENCE, screenshot: "browser/application-route.png", ...addressEvidence } },
      warnings: ["Local fictitious test data only."], ...overrides });
    return path;
  };
  const outcome = result => {
    const path = join(input.workDir, `outcome-${randomUUID()}.json`);
    writeApplicationJson(path, result);
    return applicationCommand("record", dir, path, env);
  };
  return { queue, dir, item, env, input, draft, outcome,
    review: (overrides, email) => applicationCommand("review", dir, draft(overrides, email), env),
    send: () => f.controller.authorizeSend(queue.id, env.AUTO_JOB_APPLICATION_TOKEN),
    disk: () => readApplicationJson(join(dir, "application-queue.json")).items[0] };
}

test("a message is built from one plain address, never from a line that could add recipients or headers", () => {
  assert.equal(singleAddress(" Careers@FictionalLabs.example "), "careers@fictionallabs.example");
  for (const bad of ["a@x.example, b@x.example", "A Person <a@x.example>", "a@x.example\nBcc: b@x.example", "a@x", "a b@x.example", "", "a@x.example;b@x.example"]) {
    assert.throws(() => singleAddress(bad), /收件人/, bad);
  }
  assert.equal(encodeHeader("Application: Engineer"), "Application: Engineer");
  assert.match(encodeHeader("申请：软件工程师 - A. Doe"), /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  assert.throws(() => encodeHeader("Hello\r\nBcc: evil@x.example"), /换行/);
  const pdf = Buffer.from("%PDF-1.4 fixture");
  const message = buildMimeMessage({ from: "me@example.invalid", to: "careers@fictionallabs.example", subject: "申请 Application", text: "Hello\n中文正文",
    attachments: [{ filename: "Candidate Resume.pdf", contentType: "application/pdf", data: pdf }], boundary: "b1", date: new Date("2026-10-18T12:00:00Z") });
  assert.match(message, /^From: me@example\.invalid\r\nTo: careers@fictionallabs\.example\r\nSubject: =\?UTF-8\?B\?/);
  assert.match(message, /Content-Type: multipart\/mixed; boundary="b1"/);
  assert.match(message, /Content-Disposition: attachment; filename="Candidate_Resume\.pdf"/);
  const body = /Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--b1/.exec(message)[1];
  assert.equal(Buffer.from(body, "base64").toString("utf8"), "Hello\r\n中文正文");
  assert.ok(message.includes(pdf.toString("base64")));
  assert.equal(message.split("\r\nTo:").length, 2);
  assert.throws(() => buildMimeMessage({ from: "me@example.invalid", to: "a@x.example", subject: "s", text: "t",
    attachments: [{ filename: "big.pdf", data: Buffer.alloc(6 * 1024 * 1024) }] }), /5MB/);
});

test("the recipient must belong to the employer before a fully automatic queue writes to it", () => {
  const item = { url: "https://boards.example/jobs/42", company: "Fictional Labs, Inc." };
  assert.ok(recipientBelongsToEmployer("careers@fictionallabs.example", item, "https://fictionallabs.example/careers"));
  assert.ok(recipientBelongsToEmployer("jobs@boards.example", item, "https://other.example/x"));
  assert.ok(recipientBelongsToEmployer("jobs@mail.fictionallabs.example", item, "https://other.example/x"));
  assert.ok(!recipientBelongsToEmployer("careers@gmail.example", item, "https://other.example/x"));
  assert.ok(recipientBelongsToEmployer("hr@lumiciq.example", { url: "https://boards.example/x", company: "Lumic IQ" }, "https://other.example/x"));
  assert.ok(recipientBelongsToEmployer("jobs@stripe.example", { url: "https://boards.example/x", company: "Stripe, Inc." }, "https://other.example/x"));
  // A word inside the company's name, or an unrelated company's domain, is not the employer's.
  assert.ok(!recipientBelongsToEmployer("hr@labs.example", item, "https://other.example/x"));
  assert.ok(!recipientBelongsToEmployer("fictional@evil.example", item, "https://other.example/x"));
  assert.ok(!recipientBelongsToEmployer("not-an-address", item, "https://other.example/x"));
});

test("an email review needs one address the page quotes, a fresh screenshot and bounded text", async () => {
  const f = fixture(); const w = await filled(f);
  assert.equal(w.input.emailSending.available, true);
  assert.match(w.input.emailApplyAdvice, /send-email/);
  const cases = [
    [{}, { to: "a@fictionallabs.example, b@fictionallabs.example" }, /收件人/],
    [{}, { to: "Careers <careers@fictionallabs.example>" }, /收件人/],
    [{}, { addressEvidence: { text: "Email our recruiting team." } }, /逐字包含/],
    [{}, { to: "other@fictionallabs.example" }, /逐字包含/],
    [{}, { addressEvidence: { screenshot: "browser/missing.png" } }, /截图不存在/],
    [{}, { addressEvidence: { screenshot: "../application-queue.json" } }, /当前任务目录/],
    [{}, { subject: "Hello\nBcc: x@y.example" }, /主题/],
    [{}, { subject: "" }, /主题/],
    [{}, { body: "too short" }, /正文/],
    [{}, { body: "x".repeat(6001) }, /正文/],
    [{ employer: "Another Company" }, {}, /雇主和职位/],
    [{ resumeVersion: 99 }, {}, /resumeVersion/],
    [{ steps: [] }, {}, /不要写 steps/],
  ];
  for (const [overrides, email, error] of cases) assert.throws(() => w.review(overrides, email), error, JSON.stringify([overrides, email]));
  assert.equal(w.disk().status, "filling");
  assert.equal(w.disk().channel, undefined);
  const saved = w.review();
  assert.equal(saved.status, "awaiting_review");
  assert.equal(saved.channel, "email");
  assert.match(saved.next, /send-email/);
  await f.controller.tick();
  assert.match(f.notes.at(-1), /申请邮件/);
  const view = f.controller.view().current.items[0];
  assert.equal(view.channel, "email");
  assert.equal(view.reviewData.email.to, "careers@fictionallabs.example");
  assert.deepEqual(view.reviewData.steps[0].fields.map(field => field.question), ["To", "Subject", "Message", "Attachment"]);
  assert.equal(view.reviewData.email.attachment, view.reviewData.resumeFile);
  // The worker cannot send or approve anything itself.
  assert.throws(() => applicationCommand("send-email", w.dir, null, w.env), /界面服务/);
  await assert.rejects(w.send(), /批准/);
  assert.equal(f.mail.sent.length, 0);
});

test("a domain that is not the employer's is flagged for the user to check", async () => {
  const f = fixture(); const w = await filled(f);
  w.review({}, { to: "recruiter@gmail.example", addressEvidence: { text: "Send your CV to recruiter@gmail.example" } });
  await f.controller.tick();
  const { reviewData } = f.controller.view().current.items[0];
  assert.match(reviewData.warnings[0], /gmail\.example.*对不上/);
});

test("nothing but the user's approval of the exact email lets the server send it, once, exactly as reviewed", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  await assert.rejects(w.send(), /批准/);
  // A worker writing "approved" into the queue file does not create an approval.
  const disk = readApplicationJson(join(w.dir, "application-queue.json"));
  disk.items[0].status = "approved"; writeApplicationJson(join(w.dir, "application-queue.json"), disk);
  await assert.rejects(w.send(), /批准/);
  assert.equal(f.controller.active.items[0].status, "awaiting_review");
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  assert.match(f.injected[0].text, /批准发送这封申请邮件.*send-email/);
  // A rewritten email after the approval voids it.
  const second = w.review({}, { subject: "Application: Mock Software Engineer (revised)" });
  await assert.rejects(w.send(), /批准/);
  f.controller.approve(w.queue.id, w.item.id, second.reviewSha256);
  await assert.rejects(f.controller.authorizeSend(w.queue.id, "forged-token"), /未获授权/);
  const reply = await w.send();
  assert.deepEqual([reply.status, reply.sent, reply.to], ["submitting", true, "careers@fictionallabs.example"]);
  // Exactly the reviewed subject and text, to the one address, with the job's registered resume and nothing else attached.
  assert.equal(f.mail.sent.length, 1);
  const [message] = f.mail.sent;
  assert.deepEqual([message.to, message.subject], ["careers@fictionallabs.example", "Application: Mock Software Engineer (revised)"]);
  assert.match(message.text, /^Dear hiring team,/);
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].filename, w.input.tailoredResume.pdfPath.split(/[\\/]/).pop());
  assert.deepEqual(message.attachments[0].data, readFileSync(w.input.tailoredResume.pdfPath));
  // One approval, one send.
  await assert.rejects(w.send(), /已经开始发送/);
  assert.equal(f.mail.sent.length, 1);
  assert.equal(w.disk().emailSent.to, "careers@fictionallabs.example");
  assert.equal(w.disk().emailSent.messageId, "msg-1");
  // Recording success needs the server's own record; an email has no confirmation page, so no url is asked for.
  assert.throws(() => w.outcome({ outcome: "failed", reason: "x", evidence: { text: "x" } }), /只能记录 applied/);
  w.outcome({ outcome: "applied", reason: "申请邮件已通过 Gmail 发给 careers@fictionallabs.example。", evidence: { text: "Gmail accepted the message to careers@fictionallabs.example." } });
  await f.controller.tick();
  const done = f.controller.active.items[0];
  assert.equal(done.status, "applied");
  assert.equal(done.emailSent.to, "careers@fictionallabs.example");
  assert.equal(done.submittedReview.reviewSha256, second.reviewSha256);
});

test("an applied record needs a successful send, and a refused or unanswered send is recorded as what it was", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  assert.throws(() => w.outcome({ outcome: "applied", reason: "x", evidence: { text: "x" } }), /send-email/);
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  // Gmail answered with a refusal: nothing was sent, the failure is recorded, and the approval is spent.
  f.mail.failure = Object.assign(new Error("Gmail 返回错误：Invalid To header"), { status: 502 });
  await assert.rejects(w.send(), /邮件没有发出.*failed/);
  assert.equal(w.disk().emailError.definitive, true);
  assert.equal(w.disk().emailSent, undefined);
  assert.throws(() => w.outcome({ outcome: "applied", reason: "x", evidence: { text: "x" } }), /send-email/);
  await assert.rejects(w.send(), /已经开始发送/);
  w.outcome({ outcome: "failed", reason: "Gmail 拒绝了这封邮件。", evidence: { text: "Gmail 返回错误：Invalid To header" } });
  await f.controller.tick();
  assert.equal(f.controller.active.items[0].status, "failed");

  // No answer at all: the message may have gone out, so "failed" is refused and nothing is retried.
  const g = fixture(); const x = await filled(g);
  g.controller.approve(x.queue.id, x.item.id, x.review().reviewSha256);
  g.mail.failure = Object.assign(new Error("无法连接 Gmail：socket hang up"), { uncertain: true });
  await assert.rejects(x.send(), /无法确认.*uncertain/);
  assert.equal(x.disk().emailError.definitive, false);
  assert.throws(() => x.outcome({ outcome: "failed", reason: "x", evidence: { text: "x" } }), /可能已经发出.*uncertain/);
  x.outcome({ outcome: "uncertain", reason: "无法确认邮件是否发出。", evidence: { text: "socket hang up" } });
  await g.controller.tick();
  assert.equal(g.controller.active.items[0].status, "uncertain");
});

test("without a connected Gmail that can send, the email is not offered for review", async () => {
  const f = fixture(mockMail({ available: false })); const w = await filled(f);
  assert.equal(w.input.emailSending.available, false);
  assert.match(w.input.emailApplyAdvice, /needs_user/);
  assert.throws(() => w.review(), /现在不能发送申请邮件.*needs_user/);
  assert.equal(w.disk().status, "filling");
  // Gmail connected after the worker started: the server still refuses at send time.
  const g = fixture(); const x = await filled(g);
  g.controller.approve(x.queue.id, x.item.id, x.review().reviewSha256);
  g.mail.available = false;
  await assert.rejects(x.send(), /现在不能发送申请邮件/);
  assert.equal(g.mail.sent.length, 0);
});

test("a form review cannot be sent as an email", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = prepareFixtureReview(w.dir, w.env);
  f.controller.approve(w.queue.id, w.item.id, reviewSha256);
  await assert.rejects(w.send(), /不是邮件申请/);
  assert.equal(f.mail.sent.length, 0);
});

test("a fully automatic queue sends once the review is saved, but only to the employer's own domain", async () => {
  const f = fixture(); const w = await filled(f, { autoSubmit: true });
  await assert.rejects(w.send(), /先运行 review/);
  assert.throws(() => w.review({}, { to: "recruiter@gmail.example", addressEvidence: { text: "Send your CV to recruiter@gmail.example" } }), /域名.*needs_user/);
  const saved = w.review();
  assert.equal(saved.autoSubmit, true);
  assert.match(saved.next, /send-email/);
  assert.equal((await w.send()).sent, true);
  assert.equal(f.mail.sent.length, 1);
  await assert.rejects(w.send(), /已经开始发送/);
});

test("a worker that exits after Gmail accepted the message leaves an applied job, not an uncertain one", async () => {
  const f = fixture(); const w = await filled(f);
  f.controller.approve(w.queue.id, w.item.id, w.review().reviewSha256);
  await w.send();
  await f.controller.pause();
  const item = f.controller.active.items[0];
  assert.equal(item.status, "applied");
  assert.match(item.evidence.text, /Gmail accepted the message to careers@fictionallabs\.example/);
  // A refusal that was answered before the worker vanished is a failure, not an unverified submission.
  const g = fixture(); const x = await filled(g);
  g.controller.approve(x.queue.id, x.item.id, x.review().reviewSha256);
  g.mail.failure = new Error("Gmail 返回错误：Invalid To header");
  await assert.rejects(x.send(), /邮件没有发出/);
  await g.controller.pause();
  assert.equal(g.controller.active.items[0].status, "failed");
});

test("declining and requesting changes speak about the email, not a form", async () => {
  const f = fixture(); const w = await filled(f);
  const { reviewSha256 } = w.review();
  f.controller.revise(w.queue.id, w.item.id, reviewSha256, "Shorten the message.");
  assert.match(f.injected.at(-1).text, /改写邮件/);
  const again = w.review();
  await f.controller.decline(w.queue.id, w.item.id, again.reviewSha256);
  assert.match(f.controller.active.items[0].reason, /邮件没有发送/);
  assert.equal(f.mail.sent.length, 0);
});

test("the review is read on a phone as the email itself", async () => {
  const f = fixture(); const w = await filled(f);
  w.review();
  await f.controller.tick();
  const { reviewData } = f.controller.view().current.items[0];
  const text = reviewText(reviewData, { title: "Mock Software Engineer", company: "Fictional Labs", url: reviewData.jobUrl });
  assert.match(text, /收件人：careers@fictionallabs\.example/);
  assert.match(text, /主题：Application: Mock Software Engineer/);
  assert.match(text, /Dear hiring team,/);
  assert.match(text, /Or email careers@fictionallabs\.example directly\./);
  assert.match(text, /发出后无法撤回/);
});

/** A local stand-in for Google's token endpoint and the Gmail send API. */
async function fakeGoogle() {
  const state = { sends: [], tokenRequests: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "POST" && url.pathname === "/token") {
      state.tokenRequests++;
      const form = new URLSearchParams(body);
      const scope = form.get("code") === "read-only-code" ? GMAIL_SCOPE : `${GMAIL_SCOPE} ${GMAIL_SEND_SCOPE}`;
      return send(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope });
    }
    if (req.headers.authorization !== "Bearer access-1") return send(401, { error: { message: "unauthenticated" } });
    if (url.pathname === "/gmail/v1/users/me/profile") return send(200, { emailAddress: "fixture@example.invalid", messagesTotal: 0 });
    if (req.method === "POST" && url.pathname === "/gmail/v1/users/me/messages/send") {
      state.sends.push(JSON.parse(body));
      return send(200, { id: "gmail-msg-1", threadId: "gmail-thread-1" });
    }
    return send(404, { error: { message: "not found" } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  return { state, server, endpoints: { authorize: `${base}/authorize`, token: `${base}/token`, gmail: `${base}/gmail/v1` } };
}

test("HTTP: the server sends the approved email through Gmail; the worker, a web page and a read-only Gmail cannot", async () => {
  const google = await fakeGoogle();
  const f = seedApplicationFixtures(join(root, "server"));
  const launches = [];
  const app = createApp({ root: f.root, port: 4252, secretKey: randomBytes(32), mailbox: { endpoints: google.endpoints },
    applicationLaunch: async (...args) => launches.push(args) });
  if (!app.server.listening) await once(app.server, "listening");
  const base = "http://127.0.0.1:4252";
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  const connect = async code => {
    const { authUrl } = await (await post("/api/accounts/gmail/connect")).json();
    const consent = new URL(authUrl);
    assert.deepEqual(consent.searchParams.get("scope").split(" "), [GMAIL_SCOPE, GMAIL_SEND_SCOPE]);
    const callback = await fetch(`${base}/api/accounts/gmail/callback?code=${code}&state=${consent.searchParams.get("state")}`);
    assert.equal(callback.status, 200);
    return { page: await callback.text(), gmail: (await (await fetch(`${base}/api/accounts`)).json()).gmail };
  };
  try {
    assert.equal((await post("/api/accounts/gmail/client", { clientId: "fixture.apps.googleusercontent.com", clientSecret: "client-secret-1" })).status, 200);
    // Connected without the send permission: reading codes works, sending does not, and the page says what to do.
    const readOnly = await connect("read-only-code");
    assert.equal(readOnly.gmail.connected, true);
    assert.equal(readOnly.gmail.canSend, false);
    assert.match(readOnly.page, /没有勾选发送邮件/);
    assert.equal(app.applications.mail.status().available, false);
    // Connecting again with the permission turns it on.
    const full = await connect("good-code");
    assert.equal(full.gmail.canSend, true);
    assert.match(full.page, /批准后会用这个邮箱发出/);

    const start = { selections: [{ runId: f.runId, key: "priority", fingerprint: (await (await fetch(`${base}/api/applications`)).json()).candidates.find(row => row.key === "priority").fingerprint }],
      agent: "codex", materials: applicationMaterials(f.root) };
    assert.equal((await post("/api/applications/start", start)).status, 200);
    const queue = app.applications.active; const item = queue.items[0];
    const dir = join(f.root, "runs", queue.id);
    const env = { AUTO_JOB_APPLICATION_TOKEN: item.token, AUTO_JOB_UI_PORT: "4252" };
    prepareFixtureResume(dir, env);
    const w = worker({ controller: app.applications }, queue, dir, item, env);
    assert.equal(w.input.emailSending.available, true);
    const { reviewSha256 } = w.review();
    await app.applications.tick();
    await assert.rejects(requestSubmit(dir, env, "send-email"), /批准/);
    assert.equal(google.state.sends.length, 0);
    const decision = { decision: "approve", batchId: queue.id, itemId: item.id, reviewSha256 };
    // The approval is for the page only; a web page of another site cannot reach the worker's send either.
    assert.equal((await post("/api/applications/review", decision, {})).status, 403);
    assert.equal((await post("/api/internal/applications/send-email", { batchId: queue.id, token: item.token }, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/applications/review", decision)).status, 200);
    await assert.rejects(requestSubmit(dir, { ...env, AUTO_JOB_APPLICATION_TOKEN: "forged" }, "send-email"), /未获授权/);
    assert.equal(google.state.sends.length, 0);
    const reply = await requestSubmit(dir, env, "send-email");
    assert.deepEqual([reply.sent, reply.to, reply.messageId], [true, "careers@fictionallabs.example", "gmail-msg-1"]);
    assert.equal(google.state.sends.length, 1);
    const raw = Buffer.from(google.state.sends[0].raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    assert.match(raw, /^From: fixture@example\.invalid\r\nTo: careers@fictionallabs\.example\r\nSubject: Application: Mock Software Engineer/);
    assert.match(raw, /Content-Type: application\/pdf; name="/);
    const resume = readFileSync(w.input.tailoredResume.pdfPath);
    assert.ok(raw.replace(/\r\n/g, "").includes(resume.toString("base64")));
    await assert.rejects(requestSubmit(dir, env, "send-email"), /已经开始发送/);
    assert.equal(google.state.sends.length, 1);
    assert.ok((await (await fetch(`${base}/api/accounts`)).json()).activity.some(row => /发出申请邮件：careers@fictionallabs\.example/.test(row.text)));
  } finally {
    await app.close();
    google.server.close();
  }
});
