// Durable application queues. Only saved, completed second-stage decisions can enter a queue.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { requiresEnglish } from "./reply-language.mjs";
import { listReference } from "./context.mjs";
import { applicationIdentity } from "./job-identity.mjs";
import { excludeJobs, excludedOrigin, jobIndex, readExcludedJobs } from "./excluded-jobs.mjs";
import { validateInitialSnapshot } from "./screening.mjs";
import { FileCache, folderFiles } from "./file-cache.mjs";
import { isBlankPng } from "./screenshot-check.mjs";
import { siteBase, singleAddress } from "./mailbox.mjs";
import { applicationMaterials, applicationMaterialsSources, assertFrozenMaterials, fileDigest, freezeResumeMaterials, insideFile, postingContentHash,
  renderResumeArtifact, reuseRegisteredResume, usableDraft, verifiedResume, verifyResumeArtifact } from "./application-resumes.mjs";
import { APPLICATION_QA_LEDGER, applicationQaDate, ledgerTail, lookupApplicationQa, normalizeQaProposal, qaProposalHash, questionKey, readApplicationQa,
  readQaLedgerFile } from "./application-qa.mjs";

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEVELS = new Set(["priority_apply", "try_apply"]);
// "previewing" only appears in old read-only preview queues, which can no longer run.
// "manual" is the job the user took over: the agent was stopped but its browser stays open for the user to fill and submit by hand.
const LIVE = new Set(["queued", "tailoring", "checking", "filling", "previewing", "waiting", "awaiting_review", "approved", "submitting", "manual"]);
const OUTCOMES = new Set(["applied", "failed", "skipped", "needs_user", "uncertain"]);
// "deferred" is a job the user set aside while it waited for them (review, login, missing facts). It has no worker, so it is
// not LIVE, but it still belongs to its unfinished queue: it blocks re-selection and is picked up again only by resume.
const DEFERRABLE = new Set(["awaiting_review", "waiting"]);
// A job the user may skip: the one being worked on until its final click starts, or one that is not being worked on. Of the
// latter, needs_user is still waiting for the user (resuming would put it back in line) and queued/deferred have not finished.
const SKIPPABLE_WORKING = new Set(["tailoring", "checking", "filling", "waiting", "awaiting_review", "approved"]);
const SKIPPABLE_IDLE = new Set(["queued", "deferred", "needs_user"]);
// Jobs a paused queue would still pick up when it resumes.
const UNFINISHED = new Set([...LIVE, "deferred", "needs_user"]);
// The user may take over the job being worked on until its final click starts; after that its outcome is unknown, as for skipping.
const MANUAL_FILLABLE = new Set(["tailoring", "checking", "filling", "waiting", "awaiting_review", "approved", "submitting"]);
// What the user can say after filling by hand. Only "submitted" is an application: the user's own word is the record, with no page evidence.
const MANUAL_OUTCOMES = {
  submitted: { status: "applied", reason: "你手动填写并提交了这份申请，在界面确认提交成功（按你的确认记录，没有页面证据）。" },
  not_submitted: { status: "failed", reason: "你手动填写后确认这份申请没有提交成功。" },
  unsure: { status: "uncertain", reason: "你手动填写后无法确定是否提交成功，不会自动重试，请到招聘网站的申请记录里核实。" },
};
// Jobs in these states keep other queues from applying to the same posting again.
const SUBMISSION_RECORDS = new Set(["applied", "uncertain", "submitting"]);
// Only the UI server sets these, after the user approves in the page; a worker's queue write cannot.
const SERVER_ONLY = new Set(["approved", "submitting"]);
// A wizard's middle step can take the final click (its button says Next or Continue, and the worker may not be able to tell it from the
// last one). When the site only shows the next form page, `next-step` takes the job back to filling and the whole form is reviewed
// again. This bounds how often one job may do that, so a page that keeps producing "another step" cannot loop forever.
const NEXT_STEP_LIMIT = 8;
// How often one job may return to filling because the approved click did nothing (a disabled button, a validation message).
const BLOCKED_CLICK_LIMIT = 4;
// Wording only a confirmation page has: a page that says this is not "another form step", whatever the worker calls it.
const CONFIRMATION_TEXT = /\b(?:application|candidature)\s+(?:has\s+been\s+|was\s+|is\s+)?(?:successfully\s+)?(?:submitted|received|sent|completed?)\b|thank\s+you\s+for\s+(?:applying|your\s+application|submitting)|successfully\s+(?:submitted|applied)/i;
const REVIEW_ORIGINS = new Set(["question_bank", "knowledge_base", "user_notes", "user_reply", "generated", "resume_file", "prefilled", "left_blank"]);
// Answers the user supplied during one job: the worker's proposals and the UI server's decisions are separate files.
export const QA_PROPOSALS = "qa-proposals.json";
export const QA_DECISIONS = "qa-decisions.json";
// Answers confirmed after this queue froze its copy of the bank, mirrored from the shared ledger by the UI server.
export const QA_OVERLAY = "qa-overlay.jsonl";
// Each filled form step of one job, saved by its worker so a later session can refill instead of starting over.
export const FILL_PROGRESS = "fill-progress.json";
// Gmail's clock and this computer's may differ a little; an emailed code is compared with the submit click allowing this much.
const MAIL_CLOCK_SLACK_MS = 60_000;
const NOT_AUTHORIZED = "本次投递已暂停或当前会话未获授权。";
// Where the user gave a decision the UI server relays to the worker: the page, or the button in their paired Telegram chat.
const where = via => via === "telegram" ? "已绑定的 Telegram 中" : "自动投递界面";
const NO_TOKEN = "这条命令没有收到本次投递的会话令牌（AUTO_JOB_APPLICATION_TOKEN）；队列仍在运行，并没有暂停。令牌只会传给 shell 命令（exec_command），通过 node_repl 等其他工具运行 applications.mjs 拿不到它。请改用 shell 命令重新运行；shell 无法启动时不要换通道，也不要停止，请把原因告诉用户。";
/** Queues made before the option existed, and every queue the user did not switch it off for, tailor a resume per job. */
export const tailorsResume = queue => queue?.tailorResume !== false;
// The review's resumeVersion for a queue that uploads the frozen base resume as it is.
export const BASE_RESUME_VERSION = "base";
/** The resume this job uploads: its registered tailored version, or the queue's frozen base resume when tailoring is off. */
function activeResume(queue, item) {
  if (tailorsResume(queue)) return verifiedResume(queue, item);
  assertFrozenMaterials(queue.frozen);
  return { version: BASE_RESUME_VERSION, pdfPath: queue.resumePath };
}
/**
 * A worker that is gone while its email job says "submitting": the server's own record of the Gmail call settles it, so a sent
 * email is not left as "uncertain" and one Gmail refused is not mistaken for a sent one. Returns false when nothing was recorded
 * (the call never finished or its answer was lost), which stays uncertain.
 */
function settleEmail(item) {
  if (item.channel !== "email") return false;
  if (item.emailSent) {
    Object.assign(item, { status: "applied", finishedAt: now(), reason: `申请邮件已通过 Gmail 发给 ${item.emailSent.to}（Gmail 已接受）；Agent 在记录结果前退出，系统按发送记录登记。`,
      evidence: { text: `Gmail accepted the message to ${item.emailSent.to} at ${item.emailSent.sentAt}${item.emailSent.messageId ? ` (message id ${item.emailSent.messageId})` : ""}.` } });
    return true;
  }
  if (item.emailError?.definitive === true) {
    Object.assign(item, { status: "failed", finishedAt: now(), reason: item.reason, evidence: { text: item.emailError.message } });
    return true;
  }
  return false;
}
/** What context tells a worker about the posting whose only application route is an email address. */
const emailApplyAdvice = sending => sending?.available === true
  ? `如果这个职位唯一的申请入口是一个邮箱地址（mailto 链接，或「把简历发到 xxx@」）：不要点击 mailto 链接，也不要自己发信。按 APPLY.md「Applying by email」：在 review 草稿里写 email（收件人、主题、正文，以及页面上逐字写着该邮箱的原文和截图），用户批准后运行 send-email，由界面服务通过已连接的 Gmail（${sending.from}）发出，附带本职位已登记的简历。`
  : `如果这个职位唯一的申请入口是一个邮箱地址：现在不能发信（${sending?.reason ?? "没有可用的 Gmail 发送权限"}）。不要点击 mailto 链接，也不要自己发信；记录 needs_user，说明只能邮件申请及需要的 Gmail 授权。`;
// An application that can only be made by email is prepared like a form (a review the user approves) but sent by the UI server
// through the connected Gmail, never by the agent. These bound what an agent may propose; the server rechecks at send time.
const EMAIL_SUBJECT_MAX = 200;
const EMAIL_BODY_MIN = 40;
const EMAIL_BODY_MAX = 6000;
const hostBase = url => { try { return siteBase(new URL(url).hostname); } catch { return null; } };
const squash = text => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
/**
 * Whether a recipient's mail domain plausibly belongs to the employer: the same site as the posting or the page that showed the
 * address, or a domain whose name is the company's ("careers@fictionallabs.example" for "Fictional Labs"). A posting that tells applicants to
 * mail an address elsewhere is the kind of redirect a fully automatic queue must not follow on its own.
 */
export function recipientBelongsToEmployer(to, item, evidenceUrl) {
  const base = siteBase(String(to).split("@")[1] ?? "");
  if (!base) return false;
  if ([item.url, evidenceUrl].some(url => hostBase(url) === base)) return true;
  const brand = squash(base.split(".")[0]);
  const company = squash(item.company);
  // The domain's name and the company's start the same way ("fictionallabs.example" for "Fictional Labs, Inc."), so
  // a word inside the company's name ("labs.example" for "Fictional Labs") is not enough.
  return brand.length >= 4 && company.length >= 4 && (company.startsWith(brand) || brand.startsWith(company));
}
/** The host a resume was uploaded to, whatever form the worker wrote it in ("LinkedIn.com", "https://www.linkedin.com/jobs/"). */
function siteHost(value) {
  const text = String(value ?? "").trim().toLowerCase();
  try { return new URL(text.includes("://") ? text : `https://${text}`).hostname.replace(/^www\./, "") || null; } catch { return null; }
}
/**
 * Job sites keep the resumes an account uploaded and offer them again in the next application (LinkedIn lists them as
 * "name (date)"). An unchanged base resume is picked from that list instead of uploaded again, which would add one more
 * copy per job. An edited base resume can have the same name, so matching uses the file hash.
 * Only queues that upload the base resume record uploads; a tailored resume is a different file for every job.
 * Every line this file was recorded under is returned (newest first), not only the latest: the account's list keeps older
 * copies, and the newest recorded line may no longer be shown while an older recorded one still is.
 */
function siteResumes(root, queue) {
  const sha256 = queue.frozen.materials.resume.sha256;
  const records = queues(root).filter(row => !tailorsResume(row)).flatMap(row => row.items.flatMap(item =>
    [...(item.siteResumeLog ?? []), ...Object.entries(item.siteResumes ?? {}).map(([site, record]) => ({ site, ...record }))]
      .map(record => ({ ...record, queueId: row.id, company: item.company, title: item.title }))))
    .sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)));
  const lines = new Map();
  for (const record of records) if (record.sha256 === sha256 && !lines.has(`${record.site}\n${record.listedAs}`)) lines.set(`${record.site}\n${record.listedAs}`, record);
  return [...lines.values()].map(({ site, listedAs, action, recordedAt, queueId, company, title }) => {
    // The same list line for a different file (the base resume was edited and uploaded again that day): cannot tell them apart.
    const clash = records.some(other => other.site === site && other.sha256 !== sha256 && other.listedAs === listedAs);
    return { site, listedAs, reusable: !clash, ...(clash && { reason: "同一天上传过内容不同的同名简历，列表里分不出哪一份，请重新上传。" }),
      action, recordedAt, queueId, job: `${title} @ ${company}` };
  });
}
export function applicationMode(queue) {
  // Old queues are real applications; old preview queues stay readable but can never run or submit.
  if (queue.version === 3 && queue.mode !== "preview") throw new Error("预演队列缺少有效模式，禁止继续。");
  const mode = queue.mode === undefined ? "apply" : queue.mode;
  if (!["apply", "preview"].includes(mode)) throw new Error("无效的投递模式。");
  return mode;
}
/**
 * Command output reaches the agent through its shell. Windows PowerShell decodes a child process's stdout with the
 * console code page (GBK here), so UTF-8 Chinese or punctuation such as § arrives as garbage that the agent then copies
 * into review evidence. ASCII survives every code page; JSON.parse and any JSON file the agent writes turn the escapes
 * back into the real characters.
 */
export const asciiSafe = (text) => String(text).replace(/[^\x00-\x7f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
/**
 * The way back, for text the agent writes into progress and review. Passing an escaped quote through a shell or a script
 * often adds a backslash, so the file holds the escape itself instead of the character. Repairing that by hand means
 * writing long runs of backslashes and hex digits, which can send the model into repeating them until its reply is cut
 * off (max_output_tokens). Any leftover escape, however many backslashes deep, becomes the character again here instead.
 */
export const unescapeText = (text) => typeof text === "string"
  ? text.replace(/\\+u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))) : text;
const unescapeField = (field) => field && { ...field, question: unescapeText(field.question), value: unescapeText(field.value),
  evidence: unescapeText(field.evidence) };
/**
 * The other way Chinese gets lost, on the way in. A script piped to node through Windows PowerShell 5.1
 * (`@'…'@ | node -`) is encoded as ASCII, so every Chinese character in it reaches the file as `?` and the UI shows
 * "LinkedIn ?????????? Cobalt?" as a job's result. The file looks valid, so only a run of question marks (or U+FFFD)
 * gives it away. Three in a row is not something a result, review or answer says on purpose.
 */
export const LOST_TEXT = /\?{3,}|\uFFFD/;
export function assertTextIntact(value, label) {
  const lost = (node) => typeof node === "string" ? !/^https?:\/\//i.test(node) && LOST_TEXT.test(node)
    : Array.isArray(node) ? node.some(lost) : node && typeof node === "object" ? Object.values(node).some(lost) : false;
  // Command errors reach the agent ASCII-escaped, so the English half is the part it reads without decoding.
  if (lost(value)) throw new Error(`${label} 里的文字已经丢失：出现连续的问号或替换字符，中文被写成了 ?。` +
    " Text was lost before it reached this file: it holds runs of question marks, which is what Chinese becomes when a script is piped to node through" +
    " PowerShell (@'...'@ | node -), redirected, or saved with Set-Content. Do not write the file that way. Write the JSON again as UTF-8 with your" +
    " file-writing tool (apply_patch in Codex, Write in Claude Code), keeping the Chinese characters, then run this command again.");
  return value;
}
/** readApplicationJson for files the agent wrote: text the shell already destroyed is refused instead of saved. */
const readAgentJson = (path, label) => assertTextIntact(readApplicationJson(path), label);
const now = () => new Date().toISOString();
/** YYYYMMDD-HHMMSS in local time: the start of every folder name in runs/, so searches and queues read alike. */
export function localTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function readApplicationJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); }
  catch { return null; }
}
export function writeApplicationJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}
function directories(root) {
  const dir = join(root, "runs");
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [];
}
export { applicationIdentity };
function queues(root) {
  return directories(root).map(id => readApplicationJson(join(root, "runs", id, "application-queue.json")))
    .filter(q => [1, 2, 3].includes(q?.version) && Array.isArray(q.items)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export const applicationQueues = queues;
/**
 * Every job an application queue submitted successfully (status "applied"), newest first, across all queues. Later searches
 * leave these out. Unverified submissions ("uncertain") are not here: nobody knows yet whether they went through.
 * A deleted queue takes its record with it, so its jobs are no longer known as applied.
 */
export function appliedJobs(root) {
  const applied = [];
  for (const queue of queues(root)) {
    try { if (applicationMode(queue) !== "apply") continue; } catch { continue; }
    for (const item of queue.items) {
      if (item.status === "applied") applied.push({ title: item.title, company: item.company, location: item.location, url: item.url, board: item.board,
        queueId: queue.id, appliedAt: item.finishedAt ?? queue.createdAt });
    }
  }
  return applied;
}
function eligibleInRun(root, runId) {
  if (!/^[\w.-]+$/.test(runId)) return [];
  const dir = join(root, "runs", runId);
  const flow = readApplicationJson(join(dir, "workflow.json"));
  if (["running", "switching"].includes(flow?.status)) return [];
  try {
    const { initial, state } = validateInitialSnapshot(dir);
    if (state.status !== "complete") return [];
    const decisions = readApplicationJson(join(dir, "screening.json"));
    const results = readApplicationJson(join(dir, "results.json"));
    if (!Array.isArray(results)) return [];
    const meta = readApplicationJson(join(dir, "run.json")) ?? {};
    return initial.flatMap(job => {
      const decision = decisions?.[job.key];
      const exported = results.find(row => row.key === job.key);
      if (job.skipReason || !["high", "medium"].includes(job.priority) || !LEVELS.has(decision?.applicationLevel)
        || !decision.screeningReason?.trim() || exported?.screeningStatus !== "complete"
        || exported.applicationLevel !== decision.applicationLevel || exported.screeningReason !== decision.screeningReason
        || exported.url !== job.url) return [];
      try { applicationIdentity(job.url); } catch { return []; }
      const { key, title, company, location, url, board, brief } = job;
      return [{ runId, key, title, company, location, url, board, brief,
        applicationLevel: decision.applicationLevel, screeningReason: decision.screeningReason,
        screeningMatches: exported.screeningMatches ?? [], screeningGaps: exported.screeningGaps ?? [],
        sourceQuery: meta.query ?? runId, fingerprint: hash({ job, decision, initialHash: state.initialHash }) }];
    });
  } catch { return []; }
}
/** With a cache (the page's polling) each search's jobs are reused while its folder is unchanged; starting a queue reads afresh. */
export function applicationCandidates(root, cache = null) {
  const inRun = (id) => cache ? cache.get(`run:${join(root, "runs", id)}`, folderFiles(join(root, "runs", id)), () => eligibleInRun(root, id))
    : eligibleInRun(root, id);
  const attempts = queues(root).filter(queue => applicationMode(queue) === "apply")
    .flatMap(queue => queue.items.map(item => ({ ...item, batchId: queue.id, batchStatus: queue.status })));
  // Jobs the user excluded by hand are never candidates, whatever their screening says. Read after the cache so that an
  // exclusion (or its restore) shows on the next poll; a list that cannot be read stops this call instead of letting them in.
  const excluded = jobIndex(readExcludedJobs(root));
  return directories(root).flatMap(inRun).filter(job => !excluded.find(job)).map(job => {
    const identity = applicationIdentity(job.url);
    const matches = attempts.filter(item => item.identity === identity);
    // An older success or unknown submission must not be hidden by a later failed attempt.
    const blocking = matches.find(item => ["applied", "uncertain", "submitting"].includes(item.status))
      ?? matches.find(item => (LIVE.has(item.status) || item.status === "deferred") && ["running", "paused"].includes(item.batchStatus));
    const latest = blocking ?? matches[0];
    return { ...job, identity, selectable: !blocking, applicationStatus: latest?.status ?? "not_started",
      applicationReason: latest?.reason ?? "", lastBatchId: latest?.batchId ?? null };
  }).sort((a, b) => (a.applicationLevel === "priority_apply" ? 0 : 1) - (b.applicationLevel === "priority_apply" ? 0 : 1));
}
export function applicationResumeFile(root, batchId, itemId, kind) {
  const queue = queues(root).find(row => row.id === batchId);
  const item = queue?.items.find(row => row.id === itemId);
  const resume = item?.tailoredResume;
  if (!resume || !["pdf", "source"].includes(kind)) throw new Error("该职位尚无已登记的专属简历。");
  const path = insideFile(join(root, "runs", queue.id, item.id), kind === "pdf" ? resume.pdfPath : resume.sourcePath);
  if (resume.files.find(file => file.path === path)?.sha256 !== fileDigest(path)) throw new Error("简历文件已变化，请重新检查。");
  return path;
}
export function applicationPreviewReport(root, batchId, itemId) {
  const queue = queues(root).find(row => row.id === batchId);
  const item = queue?.items.find(row => row.id === itemId);
  if (!queue || applicationMode(queue) !== "preview" || !item?.previewReport) throw new Error("该职位尚无预演报告。");
  const path = insideFile(join(root, "runs", queue.id, item.id), item.previewReport.path);
  if (fileDigest(path) !== item.previewReport.sha256) throw new Error("预演报告文件已变化。");
  return path;
}
/** A screenshot named relative to the job's work directory, which it must not leave. */
function reviewFile(workDir, path) {
  try { return insideFile(workDir, resolve(workDir, path)); }
  catch (error) { throw new Error(error.code === "ENOENT" ? `审核截图不存在：${path}` : error.message); }
}
/** The saved pre-submit review, after checking that it and its screenshots are exactly what the worker saved. */
export function verifiedReview(item, workDir) {
  const record = item.review;
  if (!record?.path) throw new Error("当前职位还没有提交前审核稿。");
  const path = insideFile(workDir, record.path);
  if (fileDigest(path) !== record.sha256) throw new Error("审核稿已变化，请让 Agent 重新提交审核。");
  const review = readApplicationJson(path);
  for (const step of review?.steps ?? []) {
    if (fileDigest(reviewFile(workDir, step.screenshot)) !== step.screenshotSha256) throw new Error("审核截图已变化，请让 Agent 重新提交审核。");
  }
  return review;
}
/** archived: a screenshot of the review saved when the final click was allowed, instead of the latest review. */
export function applicationReviewShot(root, batchId, itemId, index, { archived = false } = {}) {
  const queue = queues(root).find(row => row.id === batchId);
  const item = queue?.items.find(row => row.id === itemId);
  const record = archived ? item?.submittedReview : item?.review;
  if (!queue || !record) throw new Error(archived ? "该职位没有提交时保存的审核稿。" : "该职位尚无提交前审核稿。");
  const workDir = join(root, "runs", queue.id, item.id);
  const step = verifiedReview({ review: record }, workDir).steps[Number(index)];
  if (!/^\d+$/.test(String(index)) || !step) throw new Error("没有这张审核截图。");
  return reviewFile(workDir, step.screenshot);
}
// The review that was submitted, with its screenshots, is copied into a folder of its own when the final click is allowed:
// the worker may later save another screenshot under the same name, which would spoil the latest review's record.
function archiveSubmittedReview(item, workDir) {
  const review = verifiedReview(item, workDir);
  // A fresh folder each time, so a file another program still holds open never blocks the copy.
  const dir = join(workDir, `submitted-review-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(dir, "screenshots"), { recursive: true });
  const steps = review.steps.map((step, index) => {
    const copy = join(dir, "screenshots", `step-${index + 1}${extname(step.screenshot).toLowerCase()}`);
    copyFileSync(reviewFile(workDir, step.screenshot), copy);
    return { ...step, screenshot: relative(workDir, copy) };
  });
  const path = join(dir, "review.json");
  writeApplicationJson(path, { ...review, steps, archivedFrom: item.review.sha256 });
  const record = { path, sha256: fileDigest(path), reviewSha256: item.review.sha256, archivedAt: now() };
  verifiedReview({ review: record }, workDir);
  return record;
}
/** Saves the submitted review unless it is already saved; a failure is noted but never blocks the submit or the result. */
function keepSubmittedReview(item, workDir) {
  if (!item.review || item.submittedReview?.reviewSha256 === item.review.sha256) return;
  try { item.submittedReview = archiveSubmittedReview(item, workDir); delete item.submittedReviewError; }
  catch (error) { item.submittedReviewError = `提交时的审核稿未能存档：${error.message}`; }
}
function queuedItem(root, batchId, itemId) {
  const queue = queues(root).find(row => row.id === batchId);
  const item = queue?.items.find(row => row.id === itemId);
  if (!queue || !item) throw new Error("找不到这个投递职位。");
  return { queue, item, workDir: join(root, "runs", queue.id, item.id) };
}
/** The user excludes the job of a skipped queue item: later searches leave it out and it leaves the candidate list. */
export function excludeSkippedItem(root, batchId, itemId) {
  const { queue, item } = queuedItem(root, batchId, itemId);
  if (item.status !== "skipped" || applicationMode(queue) !== "apply") throw new Error("只有已跳过的职位可以在这里排除。");
  const { title, company, location, url, board, runId, key } = item;
  return excludeJobs(root, [{ title, company, location, url, board, runId, key, queueId: queue.id, origin: "manual", reason: item.reason }]);
}
/** Marks each skipped job of a queue summary with the excluded-list record it matches, so the page can offer 排除 or 恢复. */
function withExclusions(queueSummary, excluded) {
  return queueSummary && { ...queueSummary, items: queueSummary.items.map(item => {
    if (item.status !== "skipped") return item;
    const record = excluded.find(item);
    return { ...item, excludedId: record?.id ?? null, excludedOrigin: record ? excludedOrigin(record) : null };
  }) };
}
const RESUME_PAGE = /[\\/]page-(\d+)\.png$/;
const SCREENSHOT_NAME = /^[\w.-]+\.(png|jpe?g)$/i;
const SCREENSHOT_LIMIT = 60;
/** One section of the file view: a file that changed or went missing only spoils its own section. */
function fileSection(read) {
  try { return { value: read() }; } catch (error) { return { error: error.message }; }
}
function registeredResumePages(item) {
  return (item.tailoredResume?.files ?? []).map(file => ({ file, number: Number(RESUME_PAGE.exec(file.path)?.[1]) }))
    .filter(page => page.number).sort((a, b) => a.number - b.number).map(page => page.file);
}
/**
 * What one job left behind that the page may show: the saved posting text, the pre-submit review the user saw (fields,
 * sources, screenshots), the copy of it saved when the form was submitted, the registered tailored resume and the browser screenshots. Posting, review and resume are
 * shown only while they still match the digest the queue recorded. Nothing else in the job folder is listed: result.json
 * holds the worker's token, and input.json, progress files, console logs and page snapshots are working files.
 */
export function applicationItemFiles(root, batchId, itemId) {
  const { item, workDir } = queuedItem(root, batchId, itemId);
  const posting = item.posting?.path ? fileSection(() => {
    const path = insideFile(workDir, item.posting.path);
    if (fileDigest(path) !== item.posting.sha256) throw new Error("职位描述文件已变化，不再显示。");
    const saved = readApplicationJson(path);
    return { title: saved?.title ?? item.title, company: saved?.company ?? item.company, sourceUrl: saved?.sourceUrl ?? null, description: String(saved?.description ?? "") };
  }) : null;
  const review = item.review?.path ? fileSection(() => ({ data: verifiedReview(item, workDir), sha256: item.review.sha256 })) : null;
  const submittedReview = item.submittedReview ? fileSection(() => ({ data: verifiedReview({ review: item.submittedReview }, workDir),
    sha256: item.submittedReview.sha256, reviewSha256: item.submittedReview.reviewSha256, archivedAt: item.submittedReview.archivedAt }))
    : item.submittedReviewError ? { error: item.submittedReviewError } : null;
  const resume = item.tailoredResume ? fileSection(() => {
    applicationResumeFile(root, batchId, itemId, "pdf");
    return { version: item.tailoredResume.version, pages: registeredResumePages(item).length };
  }) : null;
  let screenshots = [];
  try {
    screenshots = readdirSync(join(workDir, "browser"), { withFileTypes: true })
      .filter(entry => entry.isFile() && SCREENSHOT_NAME.test(entry.name))
      .map(entry => ({ name: entry.name, modifiedAt: statSync(join(workDir, "browser", entry.name)).mtime.toISOString() }))
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, SCREENSHOT_LIMIT);
  } catch { /* A job that never opened the browser has no screenshots. */ }
  return { posting, review, submittedReview, resume, screenshots };
}
/** A page of the registered tailored resume as an image (page-1.png, ...), checked against the digest recorded at registration. */
export function applicationResumePage(root, batchId, itemId, index) {
  const { item, workDir } = queuedItem(root, batchId, itemId);
  const entry = /^\d+$/.test(String(index)) ? registeredResumePages(item)[Number(index)] : null;
  if (!entry) throw new Error("没有这一页简历预览。");
  const path = insideFile(workDir, entry.path);
  if (entry.sha256 !== fileDigest(path)) throw new Error("简历预览文件已变化，请重新检查。");
  return path;
}
/** A screenshot the worker's browser saved for this job; only plain image names inside its browser folder. */
export function applicationScreenshot(root, batchId, itemId, name) {
  const { workDir } = queuedItem(root, batchId, itemId);
  if (!SCREENSHOT_NAME.test(name ?? "")) throw new Error("没有这张截图。");
  try { return insideFile(join(workDir, "browser"), join(workDir, "browser", name)); }
  catch { throw new Error("没有这张截图。"); }
}
function summary(queue, root) {
  if (!queue) return null;
  // Worker tokens stay on disk and in the CLI environment, never in the browser UI.
  return { id: queue.id, version: queue.version, mode: applicationMode(queue), status: queue.status, agent: queue.agent, createdAt: queue.createdAt,
    updatedAt: queue.updatedAt, resumeName: queue.resumeName, knowledgeBaseName: queue.frozen?.materials.knowledgeBase.name,
    questionBank: queue.frozen?.materials.questionBank ?? null, notes: queue.notes ?? "", error: queue.error ?? null, autoSubmit: queue.autoSubmit === true, tailorResume: tailorsResume(queue),
    items: queue.items.map(({ token, fingerprint, ...item }) => {
      if (!["awaiting_review", "approved"].includes(item.status) || !item.review) return item;
      try { return { ...item, reviewData: verifiedReview(item, join(root, "runs", queue.id, item.id)) }; }
      catch (error) { return { ...item, reviewError: error.message }; }
    }) };
}

export class ApplicationController {
  /**
   * recover: false leaves the queue files alone until recover() is called. The UI server passes it, because a second
   * copy (a relaunch that finds the UI already running, or a test server) must never pause the live server's queue.
   */
  constructor({ root, launch, stop, notify = () => {}, inject = () => {}, interrupt = () => false, mail = null, recover = true }) {
    this.root = root; this.launch = launch; this.stop = stop; this.notify = notify; this.inject = inject; this.busy = false;
    // interrupt(token, text) ends the worker's current turn without closing its session, so the browser it opened stays; it then types text.
    this.interrupt = interrupt;
    // The connected Gmail ({ status(), send(message) }); only authorizeSend, after the user's approval, ever calls send.
    this.mail = mail;
    // The user's submit approvals live only in this process: a restart or a worker's file write cannot create one.
    this.approvals = new Map();
    // Likewise the user's "I entered the emailed code" confirmations, each allowing one more click for one code request.
    this.codeConfirmations = new Map();
    // The page asks for view() every few seconds; what it reads from unchanged files is not hashed and validated again.
    this.cache = new FileCache();
    if (recover) this.recover();
    else { const saved = queues(root); this.active = saved.find(q => q.status === "paused") ?? saved[0] ?? null; }
  }
  /** A queue still marked running had its server stop under it: pause it so the user decides when it goes on. */
  recover() {
    for (const queue of queues(this.root)) {
      // Jobs submitted before submitted reviews were saved get theirs now, while their latest review still verifies.
      let archived = false;
      for (const item of queue.items) {
        // A job the user filled by hand was not submitted from its review, so that review is not what was sent.
        if (!["applied", "uncertain"].includes(item.status) || item.submittedReview || item.submittedReviewError || !item.review || item.manual) continue;
        try { item.submittedReview = archiveSubmittedReview(item, join(this.path(queue), item.id)); archived = true; } catch { /* Left as it was. */ }
      }
      if (archived && queue.status !== "running") writeApplicationJson(join(this.path(queue), "application-queue.json"), queue);
      if (queue.status !== "running") continue;
      queue.status = "paused";
      for (const item of queue.items) {
        item.token = null;
        delete item.verification;
        // The user may have submitted by hand before the server stopped; only they can say, so it is never retried.
        if (item.status === "manual") Object.assign(item, { status: "uncertain", reason: "服务中断时你正在手动填写，是否已提交无法确认，请到招聘网站的申请记录里核实。", manual: { ...item.manual, outcome: "interrupted" } });
        else if (item.status === "submitting") { if (!settleEmail(item)) { item.status = "uncertain"; item.reason = "服务中断，提交结果待人工核实。"; } }
        else if (LIVE.has(item.status)) { item.status = "queued"; item.reason = "服务中断，继续后重新核实职位、填写并再次提交审核。"; }
      }
      queue.currentId = null; this.save(queue);
    }
    const saved = queues(this.root);
    this.active = saved.find(q => q.status === "paused") ?? saved[0] ?? null;
  }
  path(queue) { return join(this.root, "runs", queue.id); }
  /** True while an unfinished queue still has jobs from this search that it may open or submit. */
  usesRun(runId) {
    const queue = this.active;
    return ["running", "paused"].includes(queue?.status)
      && queue.items.some(item => item.runId === runId && !["applied", "previewed", "failed", "skipped", "uncertain", "cancelled"].includes(item.status));
  }
  save(queue) { queue.updatedAt = now(); writeApplicationJson(join(this.path(queue), "application-queue.json"), queue); }
  /**
   * Lets the running queue's `answer` command see what the user confirmed after the queue froze its copy of the bank.
   * The overlay is rebuilt from the shared ledger, so it is safe to call at any time; it is deliberately outside the
   * frozen files, the materials fingerprint and the notes, which resume reuse is keyed on.
   */
  syncQaOverlay(queue = this.active) {
    if (!queue?.frozen || !["running", "paused"].includes(queue.status)) return false;
    try {
      const frozen = queue.frozen.applicationQaLedgerPath ? readQaLedgerFile(queue.frozen.applicationQaLedgerPath) : [];
      const tail = ledgerTail(frozen);
      const shared = readQaLedgerFile(join(this.root, APPLICATION_QA_LEDGER));
      // A shared ledger that no longer continues this queue's copy is left alone; the worker simply sees fewer answers.
      if (shared.length < tail.seq || (tail.seq && shared[tail.seq - 1].hash !== tail.hash)) return false;
      const newer = shared.slice(tail.seq);
      if (!newer.length) return false;
      const path = join(this.path(queue), QA_OVERLAY);
      const temporary = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, newer.map(record => `${JSON.stringify(record)}\n`).join(""), "utf8");
      renameSync(temporary, path);
      return true;
    } catch { return false; }
  }
  /**
   * Permanently removes one finished queue: its record, every job's work files and the tailored resumes (PDF and editable
   * source) inside its folder. Search runs, the base resume, the knowledge base and the shared question bank and ledger live
   * elsewhere and are untouched. Applied or unverified jobs stop counting for de-duplication, so the caller must pass
   * acknowledgeSubmitted, which the page does only after the user confirmed that.
   */
  deleteQueue(batchId, { acknowledgeSubmitted = false } = {}) {
    if (typeof batchId !== "string" || !/^[\w.-]+$/.test(batchId) || batchId.startsWith(".")) throw new Error("找不到这条投递记录。");
    if (this.busy) throw new Error("投递队列正在切换，请稍后再试。");
    const dir = join(this.root, "runs", batchId);
    const saved = readApplicationJson(join(dir, "application-queue.json"));
    if (saved?.id !== batchId || ![1, 2, 3].includes(saved.version) || !Array.isArray(saved.items)) throw new Error("找不到这条投递记录。");
    const queue = this.active?.id === batchId ? this.active : saved;
    if (["running", "paused"].includes(queue.status)) throw new Error("这条投递队列还没有结束，请先点击「结束队列」，再删除。");
    if (!acknowledgeSubmitted && queue.items.some(item => SUBMISSION_RECORDS.has(item.status))) {
      throw new Error("这条队列里有已投递或结果待核实的职位。删除后系统将不再认得它们已经投过，可能被重复投递，以后的搜索也不再把它们排除；请在确认框中确认后再删除。");
    }
    const options = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };
    try {
      // The record goes last: if a file is still open somewhere, the record stays and the delete can be retried.
      for (const name of readdirSync(dir)) {
        if (!["application-queue.json", "run.json"].includes(name)) rmSync(join(dir, name), options);
      }
      rmSync(dir, options);
    } catch (error) {
      if (["EBUSY", "EPERM", "EACCES"].includes(error.code)) {
        throw new Error("文件正被其他程序占用（例如打开着的简历 PDF 或截图），请关闭后重试；投递记录仍然保留。");
      }
      throw error;
    }
    // The deleted queue's place stays empty: promoting an older queue would show what looks like the same record again
    // (several queues often hold the same job), and the user could not tell that the delete worked. Older queues remain
    // in the history list.
    if (this.active?.id === batchId) this.active = queues(this.root).find(q => q.status === "paused") ?? null;
  }
  view() {
    const saved = queues(this.root);
    // `finished` is every ended queue (complete, cancelled, old previews), newest first. The page shows only the running or
    // paused queue as the live one and lists these apart from it; the files stay in runs/ because de-duplication, resume
    // reuse and deletion all read them there. Materials depend on the date too: question bank answers expire.
    const materials = this.cache.get(`materials:${applicationQaDate()}`, applicationMaterialsSources(this.root), () => applicationMaterials(this.root));
    const excluded = jobIndex(readExcludedJobs(this.root));
    return { candidates: applicationCandidates(this.root, this.cache), materials, current: withExclusions(summary(this.active, this.root), excluded),
      finished: saved.filter(queue => !["running", "paused"].includes(queue.status)).map(queue => withExclusions(summary(queue, this.root), excluded)) };
  }
  /**
   * autoSubmit skips the user's per-job review; the caller must already have had the user confirm that.
   * tailorResume: false uploads the frozen base resume for every job instead of a resume tailored to it.
   */
  async start(selections, agent, notes = "", expectedMaterials = null, { autoSubmit = false, tailorResume = true, locale } = {}) {
    if (typeof autoSubmit !== "boolean") throw new Error("无效的投递方式。");
    if (typeof tailorResume !== "boolean") throw new Error("无效的简历选项。");
    if (this.busy || ["running", "paused"].includes(this.active?.status)) throw new Error("请先继续或结束当前投递队列。");
    if (!Array.isArray(selections) || !selections.length || selections.length > 100) throw new Error("请勾选 1 到 100 个职位。");
    const candidates = applicationCandidates(this.root);
    const seen = new Set();
    const chosen = selections.map(selection => {
      const job = candidates.find(row => row.runId === selection?.runId && row.key === selection?.key);
      if (!job || !job.selectable) throw new Error("勾选的职位已失效、尚未完成二筛、已被手动排除，或已投递/正在投递/结果待核实。请刷新。 ");
      if (selection.fingerprint !== job.fingerprint) throw new Error("勾选后职位或二筛结论发生变化，请刷新后重新勾选。");
      if (seen.has(job.identity)) throw new Error("选中了同一职位的重复记录，请只保留一条。");
      seen.add(job.identity); return job;
    });
    const materials = applicationMaterials(this.root);
    if (!materials.ready) throw new Error(materials.error);
    if (expectedMaterials && expectedMaterials.fingerprint !== materials.fingerprint) throw new Error("简历、知识库、问答库或定制技能已发生变化，请刷新并确认本次使用的材料。");
    this.busy = true;
    try {
      const id = `${localTimestamp()}-applications-${randomUUID().slice(0, 8)}`;
      const dir = join(this.root, "runs", id);
      mkdirSync(join(dir, "materials"), { recursive: true });
      const frozen = freezeResumeMaterials(this.root, dir, writeApplicationJson);
      if (frozen.materials.fingerprint !== materials.fingerprint) throw new Error("简历或知识库在保存副本时发生变化，请刷新后重新开始。");
      const referencesPath = join(dir, "materials", "references.json");
      writeApplicationJson(referencesPath, listReference(this.root).map(({ name, content }) => ({ name, content })));
      const queue = { version: 2, id, mode: "apply", autoSubmit, tailorResume, status: "running", agent, locale, createdAt: now(), currentId: null,
        resumeName: materials.resume.name, resumePath: frozen.resumePath, frozen, referencesPath, notes: String(notes).trim(),
        items: chosen.map(({ selectable, applicationStatus, applicationReason, lastBatchId, ...job }) =>
          ({ ...job, id: randomUUID(), status: "queued", attempts: 0, token: null })) };
      writeApplicationJson(join(dir, "run.json"), { kind: "applications", createdAt: queue.createdAt });
      this.active = queue; this.save(queue);
      await this.next(queue);
      return summary(queue, this.root);
    } finally { this.busy = false; }
  }
  async next(queue) {
    if (this.active !== queue || queue.status !== "running") return;
    const item = queue.items.find(row => row.status === "queued");
    if (!item) {
      queue.currentId = null;
      const deferred = queue.items.filter(row => row.status === "deferred").length;
      // Deferred jobs wait for the user: the queue stops here instead of reopening the job it was just told to set aside.
      if (deferred) {
        queue.status = "paused"; queue.error = null; this.save(queue);
        this.notify(`其余职位已处理完，还有 ${deferred} 个稍后处理的职位等你回来：点「继续投递队列」会重新填写并再次提交审核。`);
        return;
      }
      queue.status = "complete"; this.save(queue); this.notify("投递队列已处理完成。"); return;
    }
    const current = eligibleInRun(this.root, item.runId).find(job => job.key === item.key);
    if (!current || current.fingerprint !== item.fingerprint) {
      item.status = "skipped"; item.reason = "原始二筛结果已变化，请重新筛选后选择。"; this.save(queue); return this.next(queue);
    }
    // Excluded after the queue started: the job is set aside before its browser opens. A form already being filled is not interrupted.
    if (jobIndex(readExcludedJobs(this.root)).find(item)) {
      item.status = "skipped"; item.reason = "已被手动排除，未投递。"; this.save(queue); return this.next(queue);
    }
    const other = queues(this.root).filter(q => q.id !== queue.id && applicationMode(q) === "apply").flatMap(q => q.items);
    if (other.some(row => row.identity === item.identity && ["applied", "uncertain", "submitting"].includes(row.status))) {
      item.status = "skipped"; item.reason = "其他队列已有投递或待核实记录。"; this.save(queue); return this.next(queue);
    }
    const workDir = join(this.path(queue), item.id);
    mkdirSync(workDir, { recursive: true });
    assertFrozenMaterials(queue.frozen);
    // A resumed worker can reuse a reviewed version only if every input and artifact is unchanged.
    if (item.tailoredResume && tailorsResume(queue)) { try { verifiedResume(queue, item); } catch { item.tailoredResume = null; } }
    // A rendered but unregistered draft is kept for the same reason, so the worker can finish its review.
    if (item.draftArtifact && !usableDraft(queue, item)) item.draftArtifact = null;
    // A form filled in an earlier session is gone with its browser, so its review is too.
    item.review = null;
    delete item.verification; delete item.channel; delete item.emailError;
    const tailor = tailorsResume(queue);
    item.token = randomUUID(); item.status = tailor ? "tailoring" : "filling"; item.attempts++; item.startedAt = now();
    item.reason = tailor ? "正在核实职位并准备专属简历。" : "正在核实职位并填写申请（本队列不定制简历，上传基础简历）。";
    queue.currentId = item.id; this.save(queue);
    this.syncQaOverlay(queue);
    const inputPath = join(workDir, "input.json");
    writeApplicationJson(inputPath, { mode: "apply", tailorResume: tailor, job: { key: item.key, title: item.title, company: item.company, location: item.location,
      url: item.url, board: item.board, brief: item.brief, applicationLevel: item.applicationLevel, screeningReason: item.screeningReason },
      baseResumePath: queue.resumePath, resumeName: queue.resumeName, frozen: queue.frozen,
      knowledgeBasePath: queue.frozen.knowledgeBasePath, applicationQaPath: queue.frozen.applicationQaPath ?? null,
      applicationQaLedgerPath: queue.frozen.applicationQaLedgerPath ?? null, qaOverlayPath: join(this.path(queue), QA_OVERLAY),
      qaProposalsPath: join(workDir, QA_PROPOSALS),
      questionBank: queue.frozen.materials.questionBank ?? null, referencesPath: queue.referencesPath, notes: queue.notes,
      // Whether the connected Gmail can send an application email for a posting that has no form (APPLY.md "Applying by email").
      emailSending: this.mail?.status() ?? { available: false, from: null, reason: "这个界面服务没有接入 Gmail。" },
      workDir, batchDir: this.path(queue), itemId: item.id });
    try {
      const launched = await this.launch(queue.agent,
        `Follow APPLY.md to apply to ONLY the one selected job. Run node scripts/applications.mjs context '${this.path(queue)}'. ${tailor
  ? "Explicitly read and execute the project-adapted tailor-resume skill at frozen.skillPath and ALL frozen.skillPaths returned by context. Use those exact files, not the globally installed skill. Verify and save the full posting; if the posting reply says reused: true, an earlier queue's reviewed resume for this same job was copied in, so do not tailor or render. Otherwise tailor a separate resume for this job, render and visually review it, then register-resume before uploading."
  : "This queue does NOT tailor resumes: the user switched that off. Do not read or run the tailor-resume skill and do not use render or register-resume. Verify and save the full posting, then use the one resume context returns as resumePath (the frozen base resume) for this job, and use \"base\" as resumeVersion in the review. Do not upload that same unchanged file again on a site that already holds it: when the application lists resumes the account uploaded earlier (LinkedIn does), context.siteResumes says whether this exact resume is there. Select that entry and run site-resume (APPLY.md section 3); upload resumePath once, and only when no recorded entry is in the list, then run site-resume at once. Same-named entries with other dates that are not recorded are not a reason to ask the user or run waiting: upload once."} Use the frozen application question bank via the answer command for application fields; check question meaning, country and conditions. Pending or conflicting facts require user input, never guessed answers; whenever the user gives you a new fact, run the propose command (APPLY.md section 3) before moving on, because review refuses a user_reply field without it. After each form step run the progress command; if context returns fillProgress with status usable, an earlier session filled this form: refill from it as APPLY.md describes instead of working the answers out again. If the browser is closed while you work, do not stop: reopen the application and refill from the saved progress. ${tailor ? "Never upload the base resume." : "Upload only the resumePath context returns, and only when the site does not already hold this exact resume."} Never search or apply to another job. ${queue.autoSubmit === true
  ? "This queue is FULLY AUTOMATIC: the user confirmed in the UI that no per-job review is needed. Fill every step, save screenshots and run the review command before the final submit (it records what was sent); then re-check the page, run submitting and click Submit once without waiting."
  : "Fill every step but STOP before the final submit: save screenshots and run the review command, then wait. Only the user's decision in the UI, relayed into this terminal, can approve; then re-check the page, run submitting (the UI server verifies the approval) and click Submit once."} When the posting's only application route is an email address (a mailto link, "email your resume to ..."), never click it and never send mail yourself: follow APPLY.md "Applying by email" (an email block in the review draft, then send-email after the approval), or record needs_user when context.emailSending says sending is unavailable. When the application site asks you to sign in, create an account or enter an emailed code, follow ACCOUNTS.md (node scripts/accounts.mjs resolve / register / reset / code). If the site asks for a verification code right after the final click, never record that: recording closes the browser and the emailed code dies with it. Run the verification command, then read the code from the mailbox with accounts.mjs code, or wait for the user's confirmation in the UI; then run submitting and click once more (APPLY.md section 4). If the click you made after submitting only opens the next page of the same form (a Next or Continue button, no confirmation, nothing sent), never record needs_user for that: run next-step (APPLY.md section 4), fill the new page and run review again so the user approves the whole form. If the click you made after submitting did nothing (the Submit/Apply button is disabled or only validation messages appear, nothing sent), never record needs_user for that: run click-blocked (APPLY.md section 4), find the question the site still wants (a disabled button means something is required, even an unmarked consent group), fill it, and run review again. For ANY other unexpected situation (a page you do not recognise, a command refused, a contradiction, a missing fact, a failure you cannot fix), do not record a result and do not end the session: tell the user in the selected display language what happened, run waiting (before the final click) or attention (after it), and wait for the user's reply in this terminal; record only when the user tells you to give up or the page proves the outcome. Record the outcome with scripts/applications.mjs. Stop after recording.`,
        { phase: "application", locale: queue.locale, application: { batchId: queue.id, itemId: item.id, token: item.token, mode: "apply" } });
      if (launched === false && queue.status === "running") await this.pause();
    } catch (error) {
      if (queue.status === "running") { item.status = "failed"; item.reason = error.message; item.token = null; queue.status = "paused"; queue.error = error.message; this.save(queue); }
      throw error;
    }
  }
  /** Copies what the current worker's CLI commands saved, except states that only this server may grant. */
  sync(queue) {
    const disk = readApplicationJson(join(this.path(queue), "application-queue.json"));
    const item = queue.items.find(row => row.id === queue.currentId);
    const live = disk?.items?.find(row => row.id === item?.id);
    if (!item?.token || live?.token !== item.token || !LIVE.has(live.status)) return item;
    const keep = SERVER_ONLY.has(live.status) && live.status !== item.status;
    Object.assign(item, { posting: live.posting, draftArtifact: live.draftArtifact, tailoredResume: live.tailoredResume,
      review: live.review, channel: live.channel, verification: live.verification, siteResumes: live.siteResumes, siteResumeLog: live.siteResumeLog, nextSteps: live.nextSteps,
      attention: live.attention, blockedClicks: live.blockedClicks },
    keep ? {} : { status: live.status, reason: live.reason });
    // Any new review, or a worker leaving the review state, voids an earlier approval.
    const approval = this.approvals.get(item.id);
    if (approval && (approval.reviewSha256 !== item.review?.sha256 || !["approved", "submitting"].includes(item.status))) {
      this.approvals.delete(item.id);
      if (item.status === "approved") { item.status = "awaiting_review"; }
    }
    return item;
  }
  /** The worker's current item for a decision from the page, or an error the page can show. */
  reviewing(batchId, itemId, reviewSha256, states = ["awaiting_review"]) {
    const queue = this.active;
    if (queue?.id !== batchId || queue.status !== "running" || queue.currentId !== itemId) throw new Error("该职位已不是当前投递任务，请刷新。");
    if (queue.autoSubmit === true) throw new Error("这是完全自动投递队列，不经审核直接提交；如需停止请暂停队列。");
    const item = this.sync(queue);
    if (!states.includes(item?.status)) throw new Error("该职位当前不在等待审核状态，请刷新。");
    if (!item.review || item.review.sha256 !== reviewSha256) throw new Error("审核稿已更新，请刷新后重新审核。");
    verifiedReview(item, join(this.path(queue), item.id));
    return { queue, item };
  }
  /** via: "telegram" when the user pressed the approve button in their paired Telegram chat, which the UI server handles like the page's. */
  approve(batchId, itemId, reviewSha256, { via = "page" } = {}) {
    const { queue, item } = this.reviewing(batchId, itemId, reviewSha256);
    this.approvals.set(item.id, { token: item.token, reviewSha256 });
    const email = item.channel === "email";
    item.status = "approved"; item.reason = email ? "你已批准发送；Agent 正在通过 Gmail 发出这封邮件。" : "你已批准提交；Agent 正在核对页面后提交。";
    this.save(queue);
    this.inject(item.token, email
      ? `[界面消息] 用户已在${where(via)}批准发送这封申请邮件（审核稿 ${reviewSha256.slice(0, 12)}）。请按 APPLY.md「Applying by email」运行一次 send-email（node scripts/applications.mjs send-email <batchDir>）；界面服务会按审核稿原样通过 Gmail 发出，然后 record。不要自己发信，也不要修改邮件内容。`
      : `[界面消息] 用户已在${where(via)}批准提交（审核稿 ${reviewSha256.slice(0, 12)}）。请按 APPLY.md 第 4 节：重新读取当前页面并与审核稿逐项核对；完全一致才运行 submitting，然后只点击一次最终提交。若有任何不同，不要提交，重新运行 review 等待再次审核。`);
    return summary(queue, this.root);
  }
  revise(batchId, itemId, reviewSha256, feedback, { via = "page" } = {}) {
    const text = String(feedback ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
    if (!text) throw new Error("请写明需要修改的内容。");
    const { queue, item } = this.reviewing(batchId, itemId, reviewSha256);
    this.approvals.delete(item.id);
    const email = item.channel === "email";
    item.status = "filling"; item.reason = `你要求修改：${text}`;
    this.save(queue);
    this.inject(item.token, email
      ? `[界面消息] 用户在${where(via)}审核后要求修改，暂不发送：${text} 请按要求改写邮件（需要新事实时询问用户，不要猜测），然后重新运行 review（email 块）等待再次审核。`
      : `[界面消息] 用户在${where(via)}审核后要求修改，暂不提交：${text} 请按要求修改表单（需要新事实时询问用户，不要猜测），然后重新截图并运行 review，等待再次审核。`);
    return summary(queue, this.root);
  }
  /**
   * The user's "I entered the code" click in the page. It lets the worker's next `submitting` check pass once, for the
   * code request the worker announced with `verification`; a newer request, a pause or a restart voids it.
   */
  confirmCode(batchId, itemId, { via = "page" } = {}) {
    const queue = this.active;
    if (queue?.id !== batchId || queue.status !== "running" || queue.currentId !== itemId) throw new Error("该职位已不是当前投递任务，请刷新。");
    const item = this.sync(queue);
    if (item?.status !== "submitting" || !item.verification) throw new Error("该职位当前没有在等待验证码，请刷新。");
    if (item.verification.confirmedAt) throw new Error("已经通知过 Agent，请稍候；如页面已显示结果，Agent 会核对并记录。");
    this.codeConfirmations.set(item.id, { token: item.token, requestId: item.verification.id });
    item.verification = { ...item.verification, confirmedAt: now() };
    item.reason = "你已确认输入验证码；Agent 正在核对页面后点击提交。";
    this.save(queue);
    this.inject(item.token, `[界面消息] 用户已在${where(via)}确认验证码已输入。请按 APPLY.md 第 4 节「A verification code after the final click」：重新读取当前页面，核对验证码已填入、提交按钮可点、尚未出现确认页，且表单内容仍与审核稿一致；然后运行 submitting 并只点击一次提交，读取结果后 record。若页面已经显示确认，直接核对并 record；若验证码未填或按钮不可点，不要点击，请告诉用户。`);
    return summary(queue, this.root);
  }
  /**
   * The UI server handed the current worker a code or link from the connected mailbox after it announced a code request
   * with `verification`. Like the user's "I entered the code" click, this allows one more click for that request only.
   */
  noteMailCode({ batchId, itemId, token }, messages = []) {
    const queue = this.active;
    if (queue?.id !== batchId || queue.status !== "running" || queue.currentId !== itemId) return false;
    const item = this.sync(queue);
    if (item?.token !== token || item.status !== "submitting" || !item.verification || item.verification.submittedAt) return false;
    // The code this page asks for was sent after the latest submit click; a sign-in code from earlier never counts.
    const since = Date.parse(item.lastSubmitClickAt ?? "") - MAIL_CLOCK_SLACK_MS;
    if (!messages.some(message => (message.codes?.length || message.links?.length) && Date.parse(message.receivedAt) >= since)) return false;
    this.codeConfirmations.set(item.id, { token, requestId: item.verification.id });
    item.verification = { ...item.verification, mailboxAt: now() };
    item.reason = "Agent 已从已连接的邮箱读取验证码，正在填写后提交。";
    this.save(queue);
    return true;
  }
  async decline(batchId, itemId, reviewSha256) {
    if (this.busy) throw new Error("投递队列正在切换，请稍后再试。");
    const { queue, item } = this.reviewing(batchId, itemId, reviewSha256);
    this.busy = true;
    try {
      // Ending the session closes its browser, so the filled form is never sent.
      this.approvals.delete(item.id);
      Object.assign(item, { status: "skipped", reason: item.channel === "email" ? "你审核后决定不投递此职位，邮件没有发送。" : "你审核后决定不投递此职位，表单未提交。",
        finishedAt: now(), token: null });
      queue.currentId = null; this.save(queue);
      await this.stop();
      await this.next(queue);
      return summary(queue, this.root);
    } finally { this.busy = false; }
  }
  /**
   * Sets the current job aside while it waits for the user (a review, a login, a missing fact) so the queue can go on. The
   * worker's browser is closed, as in decline, but nothing is skipped or discarded: the job keeps its posting, registered
   * resume and saved fill progress and moves behind the other jobs. resume() later puts it back in line; its worker then
   * refills the form from that progress, and the user reviews and approves it again like any refilled application.
   */
  async defer(batchId, itemId) {
    if (this.busy) throw new Error("投递队列正在切换，请稍后再试。");
    const queue = this.active;
    if (queue?.id !== batchId || queue.status !== "running" || queue.currentId !== itemId) throw new Error("该职位已不是当前投递任务，请刷新。");
    const item = this.sync(queue);
    // A fully automatic queue never waits for a review, so only a login or a missing fact can hold its job.
    const allowed = queue.autoSubmit === true ? item?.status === "waiting" : DEFERRABLE.has(item?.status);
    if (!allowed) throw new Error("只有停在「等待你审核」或「等待你处理」的职位才能稍后处理，请刷新。");
    this.busy = true;
    try {
      const waitingFor = item.status === "waiting" && item.reason ? `原先在等你：${String(item.reason).slice(0, 200)} ` : "";
      this.approvals.delete(item.id);
      Object.assign(item, { status: "deferred", reason: `你选择稍后处理。${waitingFor}已保存的专属简历和填写进度会保留，继续队列时重新填写并再次提交审核。`,
        deferredAt: now(), token: null, review: null });
      delete item.verification;
      // Behind the other jobs, so a later resume does not open it before them.
      queue.items.splice(queue.items.indexOf(item), 1); queue.items.push(item);
      queue.currentId = null; this.save(queue);
      await this.stop();
      await this.next(queue);
      return summary(queue, this.root);
    } finally { this.busy = false; }
  }
  /**
   * The user's decision to drop one job, so that a posting that turns out to be wrong (a hard requirement, a broken form) does not
   * cost the whole queue. The job is recorded as skipped and the queue goes on with the next one. For the job being worked on this
   * closes its browser, as decline does, and nothing is submitted or sent; a job that has not started, was set aside or stopped for
   * information is dropped without touching any session. Unlike defer, nothing is kept for a later resume. A job whose final click
   * has started cannot be skipped: its outcome is unknown and is settled by the worker's result, or by pausing the queue (uncertain).
   */
  async skip(batchId, itemId) {
    if (this.busy) throw new Error("投递队列正在切换，请稍后再试。");
    const queue = this.active;
    if (queue?.id !== batchId || !["running", "paused"].includes(queue.status)) throw new Error("这个投递队列已不在进行中，请刷新。");
    if (applicationMode(queue) !== "apply") throw new Error("只读预演已停用，不能在这里跳过职位。");
    if (!queue.items.some(row => row.id === itemId)) throw new Error("找不到这个投递职位，请刷新。");
    const working = queue.status === "running" && queue.currentId === itemId;
    const item = working ? this.sync(queue) : queue.items.find(row => row.id === itemId);
    if (item.status === "submitting") {
      throw new Error("这个职位已经开始提交，结果还不确定，不能跳过。请等 Agent 记录结果；如果它卡住了，先点「暂停队列」，该职位会标为「提交结果待核实」。");
    }
    if (item.status === "manual") throw new Error("你正在手动填写这个职位：请在它下面选择手动填写的结果（提交成功、没有提交成功或不确定）。");
    if (!(working ? SKIPPABLE_WORKING : SKIPPABLE_IDLE).has(item.status)) throw new Error("这个职位已经处理完，不能再跳过，请刷新。");
    // The worker may have recorded its result a moment ago; the next tick would apply it, and skipping now would discard it.
    if (working && readApplicationJson(join(this.path(queue), item.id, "result.json"))?.token === item.token) {
      throw new Error("Agent 刚刚已经记录了这个职位的结果，请稍候刷新。");
    }
    this.busy = true;
    try {
      this.approvals.delete(item.id);
      this.codeConfirmations.delete(item.id);
      const email = item.channel === "email";
      Object.assign(item, { status: "skipped", skippedByUser: true, finishedAt: now(), token: null,
        reason: working ? `你手动跳过了此职位，${email ? "邮件没有发送" : "表单没有提交"}。` : "你手动跳过了此职位，队列不会再处理它。" });
      delete item.verification;
      if (working) {
        queue.currentId = null; this.save(queue);
        await this.stop();
        await this.next(queue);
      } else if (queue.status === "paused" && !queue.items.some(row => UNFINISHED.has(row.status))) {
        // Nothing is left for a resume to pick up.
        queue.status = "complete"; queue.error = null; this.save(queue); this.notify("投递队列已处理完成。");
      } else this.save(queue);
      return summary(queue, this.root);
    } finally { this.busy = false; }
  }
  /**
   * The user takes this job over: the agent stops filling, but its browser stays open, so the user can finish and submit the
   * application by hand in that window. Unlike skip, decline and defer, the session is not closed (closing it closes the browser),
   * only interrupted. The worker's token is voided at once, so every command it still runs is refused and nothing it writes is
   * read; nothing is submitted or sent by the program. The job holds the queue (one browser profile, one job at a time) until
   * the user says how it went with finishManual. Any stage of the job being worked on can be taken over, the submitting one
   * included (a CAPTCHA after the click, an emailed code, a page nobody expected): the click is spent, and the user, not the
   * worker, says what became of it.
   */
  manual(batchId, itemId) {
    if (this.busy) throw new Error("投递队列正在切换，请稍后再试。");
    const queue = this.active;
    if (queue?.id !== batchId || queue.status !== "running" || queue.currentId !== itemId) throw new Error("该职位已不是当前投递任务，请刷新。");
    if (applicationMode(queue) !== "apply") throw new Error("只读预演已停用，不能手动填写。");
    const item = this.sync(queue);
    if (item?.status === "manual") throw new Error("这个职位已经在手动填写了，请刷新。");
    if (!MANUAL_FILLABLE.has(item?.status)) throw new Error("这个职位当前不能改为手动填写，请刷新。");
    // The worker may have recorded its result a moment ago; the next tick would apply it, and taking over now would discard it.
    if (readApplicationJson(join(this.path(queue), item.id, "result.json"))?.token === item.token) {
      throw new Error("Agent 刚刚已经记录了这个职位的结果，请稍候刷新。");
    }
    const token = item.token;
    this.approvals.delete(item.id);
    this.codeConfirmations.delete(item.id);
    Object.assign(item, { status: "manual", token: null, manual: { startedAt: now() },
      reason: "你已接管：Agent 已停止，浏览器没有关闭。请在 Agent 打开的 Chrome 窗口里继续填写并提交；完成后在这里选择提交结果。" });
    delete item.verification; delete item.attention;
    this.save(queue);
    this.interrupt(token, "[界面消息] 用户点击了「手动填写」，已接管这个申请，正在你打开的浏览器页面里亲自填写和提交。请立刻停止：不要再使用任何浏览器工具，不要点击、输入或切换标签页，不要关闭浏览器，不要再运行 applications.mjs 的任何命令（它们已被拒绝）。只回复一句「已停止」就结束这一轮，之后不要做任何事，等会话被关闭。");
    return summary(queue, this.root);
  }
  /**
   * The user's word on how the hand filling ended: submitted (recorded as applied, with no page evidence: nobody but the user knows),
   * not submitted (failed) or unsure (uncertain, never retried). Closes the session, and with it the browser, then the queue goes
   * on with the next job. Only the page calls this; a worker cannot, as its token was voided when the user took over.
   */
  async finishManual(batchId, itemId, outcome) {
    if (this.busy) throw new Error("投递队列正在切换，请稍后再试。");
    const queue = this.active;
    if (queue?.id !== batchId || queue.status !== "running" || queue.currentId !== itemId) throw new Error("该职位已不是当前投递任务，请刷新。");
    const item = queue.items.find(row => row.id === itemId);
    if (item?.status !== "manual") throw new Error("这个职位当前不在手动填写状态，请刷新。");
    const decision = Object.hasOwn(MANUAL_OUTCOMES, outcome) ? MANUAL_OUTCOMES[outcome] : null;
    if (!decision) throw new Error("无效的手动填写结果。");
    this.busy = true;
    try {
      Object.assign(item, { status: decision.status, reason: decision.reason, evidence: null, finishedAt: now(), token: null,
        manual: { ...item.manual, outcome, finishedAt: now() } });
      queue.currentId = null; this.save(queue);
      if (item.status === "uncertain") this.notify(`${item.title} · ${item.company} 的提交结果待核实，队列继续处理后面的职位；请到招聘网站的申请记录里确认。`);
      // Ending the session closes the browser the user was filling in.
      await this.stop();
      await this.next(queue);
      return summary(queue, this.root);
    } finally { this.busy = false; }
  }
  /** Called by the worker's submitting command over localhost, immediately before it clicks the final submit. */
  authorizeSubmit(batchId, token) {
    const queue = this.active;
    const item = queue?.items.find(row => row.id === queue.currentId);
    if (queue?.id !== batchId || queue.status !== "running" || !token || item?.token !== token) throw new Error(NOT_AUTHORIZED);
    this.sync(queue);
    // The first click already used the approval. If the site then asked for an emailed code, the user's confirmation in the
    // page that they entered it allows one more click, for that code request only.
    const afterCode = item.status === "submitting";
    if (afterCode) {
      const confirmation = this.codeConfirmations.get(item.id);
      if (!item.verification) throw new Error("已经开始提交，请核实结果并记录，不能重复提交。");
      if (confirmation?.token !== token || confirmation.requestId !== item.verification.id) {
        throw new Error("已经开始提交，不能重复提交：网站要求验证码时，需要你在自动投递界面点击「我已输入验证码」后，才能再点击一次提交。");
      }
    }
    if (applicationMode(queue) !== "apply") throw new Error("该队列不能提交申请。");
    assertFrozenMaterials(queue.frozen);
    // Recheck the exact source verdict immediately before the irreversible browser click.
    const current = eligibleInRun(this.root, item.runId).find(job => job.key === item.key);
    if (!current || current.fingerprint !== item.fingerprint) throw new Error("二筛结果已变化，停止投递。");
    const resume = activeResume(queue, item);
    if (afterCode) {
      // The reviewed form is what is on the page; only the code is new. One confirmation allows one click.
      const review = verifiedReview(item, join(this.path(queue), item.id));
      if (review.resumeVersion !== resume.version) throw new Error("审核稿中的简历版本与已登记简历不一致，请重新审核。");
      this.codeConfirmations.delete(item.id);
      item.verification = { ...item.verification, submittedAt: now() };
      item.lastSubmitClickAt = item.verification.submittedAt;
      item.reason = "验证码已确认，Agent 正在点击提交并核对结果。";
      this.save(queue);
      return { status: item.status, afterVerification: true };
    }
    if (queue.autoSubmit === true) {
      // The user confirmed at start that this queue submits without per-job review; the review still records what is sent.
      if (item.status !== "awaiting_review" || !item.review) throw new Error("提交前请先运行 review，保存所填内容和截图。");
    } else {
      const approval = this.approvals.get(item.id);
      if (item.status !== "approved" || approval?.token !== token) throw new Error("尚未在自动投递界面获得用户对当前审核稿的批准，禁止提交。");
      if (approval.reviewSha256 !== item.review?.sha256) throw new Error("审核稿在批准后发生变化，请重新运行 review 等待用户审核。");
    }
    const review = verifiedReview(item, join(this.path(queue), item.id));
    if (review.resumeVersion !== resume.version) throw new Error("审核稿中的简历版本与已登记简历不一致，请重新审核。");
    // One approval allows one submit attempt.
    this.approvals.delete(item.id);
    keepSubmittedReview(item, join(this.path(queue), item.id));
    item.status = "submitting"; item.reason = "已开始提交，等待确认。"; item.lastSubmitClickAt = now();
    this.save(queue);
    return { status: item.status };
  }
  /**
   * Called by the worker's send-email command over localhost. The only place an application email leaves this program: the
   * message is rebuilt from the saved, hash-checked review (recipient, subject, text) and the job's registered resume, never from
   * anything the worker sends now, and only after the user approved that exact review in the page or in Telegram (or the queue was
   * started fully automatic, which also limits it to the employer's own domain). One approval allows one send.
   */
  async authorizeSend(batchId, token) {
    const queue = this.active;
    const item = queue?.items.find(row => row.id === queue.currentId);
    if (queue?.id !== batchId || queue.status !== "running" || !token || item?.token !== token) throw new Error(NOT_AUTHORIZED);
    this.sync(queue);
    if (item.status === "submitting") throw new Error("这封邮件已经开始发送，不能重复发送：核实结果后用 record 记录。");
    if (!item.review) throw new Error("发送前请先运行 review，保存邮件内容。");
    if (item.channel !== "email") throw new Error("当前审核稿不是邮件申请：邮件申请要在 review 草稿里写 email 块。表单申请请用 submitting。");
    if (applicationMode(queue) !== "apply") throw new Error("该队列不能提交申请。");
    assertFrozenMaterials(queue.frozen);
    const workDir = join(this.path(queue), item.id);
    const current = eligibleInRun(this.root, item.runId).find(job => job.key === item.key);
    if (!current || current.fingerprint !== item.fingerprint) throw new Error("二筛结果已变化，停止投递。");
    const resume = activeResume(queue, item);
    const auto = queue.autoSubmit === true;
    if (auto) {
      if (item.status !== "awaiting_review" || !item.review) throw new Error("发送前请先运行 review，保存邮件内容。");
    } else {
      const approval = this.approvals.get(item.id);
      if (item.status !== "approved" || approval?.token !== token) throw new Error("尚未在自动投递界面获得用户对当前审核稿的批准，禁止发送邮件。");
      if (approval.reviewSha256 !== item.review?.sha256) throw new Error("审核稿在批准后发生变化，请重新运行 review 等待用户审核。");
    }
    const review = verifiedReview(item, workDir);
    const email = review.email;
    if (!email) throw new Error("审核稿里没有邮件内容。");
    if (review.resumeVersion !== resume.version) throw new Error("审核稿中的简历版本与已登记简历不一致，请重新审核。");
    const sending = this.mail?.status();
    if (!sending?.available) throw new Error(`现在不能发送申请邮件：${sending?.reason ?? "Gmail 没有接入"}`);
    if (auto && !recipientBelongsToEmployer(email.to, item, email.addressEvidence.url)) {
      throw new Error(`收件邮箱 ${email.to} 与雇主对不上，完全自动投递不发送：请记录 needs_user。`);
    }
    const message = { to: email.to, subject: email.subject, text: email.body,
      attachments: [{ filename: basename(resume.pdfPath), contentType: "application/pdf", data: readFileSync(resume.pdfPath) }] };
    // One approval allows one send. The state is saved before Gmail is called: a crash during the call leaves "submitting", which
    // restart recovery reads as uncertain and never retries.
    this.approvals.delete(item.id);
    keepSubmittedReview(item, workDir);
    delete item.emailError;
    item.status = "submitting"; item.reason = "正在通过 Gmail 发送申请邮件。"; item.lastSubmitClickAt = now();
    this.save(queue);
    try {
      const sent = await this.mail.send(message);
      item.emailSent = { to: email.to, subject: email.subject, from: sent.from, messageId: sent.id, threadId: sent.threadId, sentAt: sent.sentAt, resumeFile: email.attachment };
      item.reason = `申请邮件已通过 Gmail 发给 ${email.to}。`;
      this.save(queue);
      return { status: item.status, sent: true, to: email.to, from: sent.from, sentAt: sent.sentAt, messageId: sent.id,
        next: "The email was accepted by Gmail. Record applied now: evidence.text says the message to this address was accepted by Gmail (no confirmation page exists), and the reason uses the selected display language." };
    } catch (error) {
      // No answer from Gmail means the message may have gone out; an answer that refused it means it did not.
      const definitive = error.uncertain !== true;
      item.emailError = { message: error.message, definitive, at: now() };
      item.reason = definitive ? `邮件没有发出：${error.message}` : `邮件是否发出无法确认：${error.message}`;
      this.save(queue);
      throw new Error(definitive
        ? `邮件没有发出：${error.message} 请记录 failed（evidence.text 写这条错误），不要再次发送。`
        : `邮件是否已发出无法确认：${error.message} 请记录 uncertain，不要再次发送。`);
    }
  }
  async consume(queue) {
    const item = queue.items.find(row => row.id === queue.currentId);
    if (!item) return false;
    const result = readApplicationJson(join(this.path(queue), item.id, "result.json"));
    if (!result || result.token !== item.token || result.itemId !== item.id) return false;
    validateResult(queue, item, result);
    // Normally saved at the submit click already; this catches a copy that failed then.
    if (["applied", "uncertain"].includes(result.outcome) && item.lastSubmitClickAt) keepSubmittedReview(item, join(this.path(queue), item.id));
    Object.assign(item, { status: result.outcome, reason: result.reason, evidence: result.evidence ?? null,
      finishedAt: now(), token: null });
    // A skip caused by a hard requirement of the posting itself (a refusal of sponsorship, a clearance, a closed posting)
    // will not change on a later try: the job leaves later searches and the candidate list. Only this server writes the
    // list; the worker only said why. The page lists these with their reason and a restore button.
    if (item.status === "skipped" && result.postingBlocked === true) {
      item.postingBlocked = true;
      try {
        excludeJobs(this.root, [{ title: item.title, company: item.company, location: item.location, url: item.url, board: item.board,
          runId: item.runId, key: item.key, queueId: queue.id, origin: "skipped", reason: result.reason }]);
      } catch (error) { item.excludeError = error.message; }
    }
    delete item.verification; delete item.attention;
    queue.currentId = null;
    this.approvals.delete(item.id);
    this.codeConfirmations.delete(item.id);
    // Only a job that needs the user's input stops the queue. An uncertain one is never retried and is blocked from
    // being picked again, so the jobs behind it go on while the user checks the site by hand.
    if (item.status === "needs_user") queue.status = "paused";
    else if (item.status === "uncertain") this.notify(`${item.title} · ${item.company} 的提交结果待核实，队列继续处理后面的职位；请在「自动投递」页点它的「查看文件」看截图，并到招聘网站确认。`);
    this.save(queue); return true;
  }
  async tick() {
    const queue = this.active;
    if (this.busy || queue?.status !== "running") return;
    this.busy = true;
    try {
      // CLI commands update the live row while filling, reviewing or waiting for the user.
      const before = queue.items.find(row => row.id === queue.currentId)?.status;
      const item = this.sync(queue);
      if (item && item.status === "awaiting_review" && before !== "awaiting_review" && queue.autoSubmit !== true) {
        this.notify(item.channel === "email" ? `请在「自动投递」页审核 ${item.title} · ${item.company} 的申请邮件，批准后才会发送。`
          : `请在「自动投递」页审核 ${item.title} · ${item.company} 的申请表，批准后才会提交。`);
      }
      if (!await this.consume(queue)) return;
      await this.stop();
      await this.next(queue);
    } catch (error) {
      queue.error = error.message;
      await this.pause();
      this.notify(`投递已暂停：${error.message}`);
    } finally { this.busy = false; }
  }
  async pause(cancel = false) {
    const queue = this.active;
    if (!queue || !["running", "paused"].includes(queue.status)) return;
    // Invalidate the worker before awaiting process shutdown, including a late result write.
    const item = queue.items.find(row => row.id === queue.currentId);
    if (item?.token) this.sync(queue);
    this.approvals.clear();
    this.codeConfirmations.clear();
    if (item) {
      const result = readApplicationJson(join(this.path(queue), item.id, "result.json"));
      if (result?.token === item.token) { try { await this.consume(queue); } catch { /* Preserve uncertainty below. */ } }
      if (LIVE.has(item.status) && !(item.status === "submitting" && settleEmail(item))) {
        // Closing the browser ends the user's hand filling, which may already have been submitted: unknown, never retried.
        if (item.status === "manual") {
          item.reason = "暂停时你正在手动填写，浏览器已关闭，是否已提交无法确认；不会自动重试，请到招聘网站的申请记录里核实。";
          item.manual = { ...item.manual, outcome: "interrupted" };
        } else item.reason = item.status === "submitting" ? "已开始提交，结果待人工核实；不会自动重试。" : "已暂停，继续后重新核实职位、填写并再次提交审核。";
        item.status = ["submitting", "manual"].includes(item.status) ? "uncertain" : "queued";
      }
      item.token = null;
      delete item.verification; delete item.attention;
    }
    queue.status = cancel ? "cancelled" : "paused"; queue.currentId = null;
    if (cancel) for (const row of queue.items) if (["queued", "deferred"].includes(row.status)) row.status = "cancelled";
    this.save(queue);
    await this.stop();
  }
  /** agent: the CLI selected in the page now; a paused queue goes on with it, not with the one it was started with. */
  async resume(notes, { autoSubmitConfirmed = false, agent, locale } = {}) {
    const queue = this.active;
    if (this.busy || queue?.status !== "paused") throw new Error("没有可以继续的投递队列。");
    if (applicationMode(queue) !== "apply") throw new Error("只读预演已停用，请结束这个预演队列，再勾选职位开始投递。");
    if (queue.autoSubmit === true && autoSubmitConfirmed !== true) throw new Error("该队列为完全自动投递，继续前需要在界面再次确认。");
    assertFrozenMaterials(queue.frozen);
    this.busy = true;
    try {
      if (typeof notes === "string") queue.notes = notes.trim();
      if (typeof agent === "string" && agent) queue.agent = agent;
      if (locale) queue.locale = locale;
      for (const item of queue.items) {
        if (item.status === "needs_user") item.status = "queued";
        // The jobs set aside come back behind the others (defer moved them to the end) and are refilled from their saved progress.
        else if (item.status === "deferred") { item.status = "queued"; item.reason = "稍后处理的职位，已重新排队：将重新填写并再次提交审核。"; delete item.deferredAt; }
      }
      queue.status = "running"; queue.error = null; this.save(queue);
      await this.next(queue); return summary(queue, this.root);
    } finally { this.busy = false; }
  }
  async exited(application) {
    const queue = this.active;
    if (queue?.id !== application.batchId || queue.status !== "running") return;
    const item = queue.items.find(row => row.id === application.itemId);
    if (item?.token !== application.token) return;
    await this.tick();
    if (queue.status === "running" && queue.currentId === item.id && item.token === application.token) {
      await this.pause();
      queue.error = "Agent 在保存结果前退出，队列已暂停。"; this.save(queue);
    }
  }
}

const sameText = (a, b) => typeof a === "string" && typeof b === "string"
  && a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

const hasText = value => typeof value === "string" && Boolean(value.trim());

/** One filled form field, as the review and the fill progress record it. Progress may also hold a `pending` question. */
function validateField(raw, resumeName, { progress = false } = {}) {
  const field = unescapeField(raw);
  const pending = progress && field?.origin === "pending";
  if (!hasText(field?.question) || !hasText(field.type) || typeof field.required !== "boolean" || !(REVIEW_ORIGINS.has(field.origin) || pending)) {
    throw new Error("每个字段需要问题原文、type、required 和有效的 origin。");
  }
  if (field.origin === "left_blank" || pending) {
    if (field.required && !pending) throw new Error(`必填字段不能留空：${field.question}`);
    if (field.value != null) throw new Error(`${pending ? "待回答" : "留空"}字段的 value 必须为 null。`);
  } else if (field.origin === "user_reply" && hasText(field.value) && !hasText(field.evidence)) {
    // The quote is in the propose record that review demands anyway; the agent need not copy it here.
    field.evidence = "The user gave this answer in the terminal (see the propose record).";
  } else if (!hasText(field.value) || !hasText(field.evidence)) throw new Error(`已填写字段需要 value 和 evidence：${field.question}`);
  // A site that lists earlier uploads shows the file as "Resume.pdf (10/20/2026)"; that line is the same file.
  if (field.origin === "resume_file" && !(field.value === resumeName || (typeof field.value === "string" && field.value.startsWith(`${resumeName} (`) && field.value.endsWith(")") && field.value.length <= resumeName.length + 40))) {
    throw new Error(`上传的简历必须是已登记的 ${resumeName}（网站列表里的「${resumeName} (日期)」这一行也可以）。`);
  }
  return { question: field.question.trim(), type: field.type.trim(), required: field.required, value: field.value ?? null,
    origin: field.origin, evidence: field.evidence ?? null };
}

function stepScreenshot(workDir, path) {
  const shot = reviewFile(workDir, path);
  if (![".png", ".jpg", ".jpeg"].includes(extname(shot).toLowerCase())) throw new Error("审核截图必须是 PNG 或 JPEG。");
  if (isBlankPng(readFileSync(shot))) {
    throw new Error(`审核截图 ${path} 是一张空白图：截图工具很可能指向了空白标签页。请先用 browser_tabs 列出标签页，选中申请表单所在的那一页，再用新的文件名重新截图（不要覆盖原文件）。`);
  }
  return shot;
}

/** A review screenshot, which must show the page as it is now: one left by an earlier session shows a browser that is gone. */
function freshScreenshot(item, workDir, path) {
  const shot = stepScreenshot(workDir, path);
  // A little slack covers file systems that store modification times in 2-second steps.
  if (statSync(shot).mtimeMs < Date.parse(item.startedAt ?? "") - 2000) {
    throw new Error(`审核截图 ${path} 早于本次会话开始，是之前会话留下的旧截图；请在当前页面重新截图后再运行 review。`);
  }
  return shot;
}

/** The employer, job, resume version and warnings every review states, whether it is a form or an email. */
function validateReviewHeader(draft, item, resume) {
  if (!sameText(draft.employer, item.company) || !sameText(draft.jobTitle, item.title)) throw new Error("审核稿的雇主和职位必须与当前授权职位一致。");
  if (draft.resumeVersion !== resume.version) throw new Error("审核稿的 resumeVersion 必须是当前已登记的专属简历版本。");
  if (draft.warnings !== undefined && (!Array.isArray(draft.warnings) || !draft.warnings.every(hasText))) throw new Error("warnings 必须是文字列表。");
  return (draft.warnings ?? []).map(unescapeText);
}

/**
 * An application email, as the user reads it before it is sent. The recipient must be one plain address that the posting page
 * itself shows (quoted, with a screenshot of that page); the attachment is always the job's registered resume, which the server
 * attaches itself. The review's single step carries the screenshot and the fields so the page and Telegram show it like a form.
 */
function validateEmailReview(draft, item, resume, workDir, { auto = false } = {}) {
  const raw = draft.email;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("email 需要 to、subject、body 和 addressEvidence。");
  if (draft.steps !== undefined) throw new Error("邮件申请不要写 steps：收件人来源放在 email.addressEvidence 里，系统会自动生成审核步骤。");
  const warnings = validateReviewHeader(draft, item, resume);
  const to = singleAddress(raw.to);
  const rawSubject = unescapeText(String(raw.subject ?? ""));
  const subject = rawSubject.replace(/\s+/g, " ").trim();
  if (!subject || subject.length > EMAIL_SUBJECT_MAX || /[\r\n\0]/.test(rawSubject)) throw new Error(`邮件主题需要 1 到 ${EMAIL_SUBJECT_MAX} 个字符，且只有一行。`);
  const body = unescapeText(String(raw.body ?? "")).replace(/\r\n?/g, "\n").trim();
  if (body.length < EMAIL_BODY_MIN || body.length > EMAIL_BODY_MAX) throw new Error(`邮件正文需要 ${EMAIL_BODY_MIN} 到 ${EMAIL_BODY_MAX} 个字符。`);
  if (/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(body)) throw new Error("邮件正文含有控制字符。");
  const evidence = raw.addressEvidence;
  if (!hasText(evidence?.url) || !hasText(evidence.text) || !hasText(evidence.screenshot)) {
    throw new Error("email.addressEvidence 需要 url（显示该邮箱的职位页或公司页）、text（页面上逐字包含该邮箱的原文）和 screenshot。");
  }
  applicationIdentity(evidence.url);
  const quote = unescapeText(evidence.text).trim();
  if (!quote.toLowerCase().includes(to)) throw new Error(`addressEvidence.text 必须逐字包含收件邮箱 ${to}：邮箱只能取自职位页或公司页上写明的申请地址。`);
  const shot = freshScreenshot(item, workDir, evidence.screenshot);
  const belongs = recipientBelongsToEmployer(to, item, evidence.url);
  // A fully automatic queue sends without anyone looking, so it only writes to the employer's own domain.
  if (auto && !belongs) {
    throw new Error(`收件邮箱 ${to} 的域名与职位页和公司名都对不上；完全自动投递只会写信给雇主自己的邮箱，这份申请请记录 needs_user，让用户决定。`);
  }
  const resumeName = basename(resume.pdfPath);
  const email = { to, subject, body, attachment: resumeName,
    addressEvidence: { url: evidence.url, text: quote, screenshot: relative(workDir, shot), screenshotSha256: fileDigest(shot) } };
  const step = { title: "Email application", url: evidence.url, screenshot: email.addressEvidence.screenshot, screenshotSha256: email.addressEvidence.screenshotSha256,
    fields: [
      { question: "To", type: "email", required: true, value: to, origin: "posting", evidence: quote },
      { question: "Subject", type: "text", required: true, value: subject, origin: "generated", evidence: "Written by the agent for this email." },
      { question: "Message", type: "textarea", required: true, value: body, origin: "generated", evidence: "Written by the agent for this email." },
      { question: "Attachment", type: "file", required: true, value: resumeName, origin: "resume_file", evidence: `Registered resume ${resume.version}` },
    ] };
  return { pageUrl: evidence.url, employer: item.company, jobTitle: item.title, jobUrl: item.url, resumeVersion: resume.version, resumeFile: resumeName,
    email, steps: [step], warnings: belongs ? warnings
      : [`收件邮箱的域名（${to.split("@")[1]}）与职位页和公司名都对不上：请确认这个地址确实是雇主的申请地址。`, ...warnings] };
}

/** What the user sees before approving: every filled step, its screenshot and where each answer came from. */
function validateReview(draft, item, resume, workDir, options = {}) {
  if (draft?.email !== undefined) return validateEmailReview(draft, item, resume, workDir, options);
  if (!draft || !hasText(draft.pageUrl) || !Array.isArray(draft.steps) || !draft.steps.length) throw new Error("审核稿需要 pageUrl 和至少一个 steps 步骤。");
  applicationIdentity(draft.pageUrl);
  const warnings = validateReviewHeader(draft, item, resume);
  const resumeName = basename(resume.pdfPath);
  let fields = 0;
  const steps = draft.steps.map(step => {
    if (!hasText(step?.title) || !hasText(step.url) || !hasText(step.screenshot) || !Array.isArray(step.fields)) throw new Error("每个步骤需要 title、url、screenshot 和 fields。");
    applicationIdentity(step.url);
    const shot = freshScreenshot(item, workDir, step.screenshot);
    return { title: unescapeText(step.title).trim(), url: step.url, screenshot: relative(workDir, shot), screenshotSha256: fileDigest(shot),
      fields: step.fields.map(field => { fields++; return validateField(field, resumeName); }) };
  });
  if (!fields) throw new Error("审核稿没有任何字段。");
  return { pageUrl: draft.pageUrl, employer: item.company, jobTitle: item.title, jobUrl: item.url,
    resumeVersion: resume.version, resumeFile: resumeName, steps, warnings };
}

/**
 * The fill progress lets a session that lost its browser (a closed window, a pause, an agent exit) refill the form from
 * saved answers instead of working them out again. It only applies to the same job description: a new resume version
 * (after the user changed the notes) keeps the answers but must be uploaded again. The filled page itself is never
 * restored, and the refilled form still goes through a fresh review.
 */
const progressBinding = item => ({ identity: item.identity, postingSha256: item.posting?.sha256 ?? null });

function validateProgress(raw, workDir, resume) {
  const step = raw?.step;
  if (!hasText(step?.title) || !hasText(step.url) || !Array.isArray(step.fields) || !step.fields.length) {
    throw new Error("填写进度需要 step：title、url 和至少一个 fields 字段。");
  }
  applicationIdentity(step.url);
  const currentUrl = raw.currentUrl ?? step.url;
  if (!hasText(currentUrl)) throw new Error("currentUrl 必须是网页地址。");
  applicationIdentity(currentUrl);
  if (raw.siteDraft !== undefined && raw.siteDraft !== null && (!hasText(raw.siteDraft) || raw.siteDraft.length > 500)) {
    throw new Error("siteDraft 是一句不超过 500 字的说明（网站在哪里保存了未提交的申请）。");
  }
  const shot = step.screenshot === undefined || step.screenshot === null ? null : stepScreenshot(workDir, step.screenshot);
  const resumeName = basename(resume.pdfPath);
  return { currentUrl, siteDraft: unescapeText(raw.siteDraft)?.trim() || null, step: { title: unescapeText(step.title).trim(), url: step.url,
    screenshot: shot && relative(workDir, shot), fields: step.fields.map(field => validateField(field, resumeName, { progress: true })) } };
}

/** What context hands a new session about the form an earlier one was filling for this job. */
function fillProgress(queue, item, workDir, resume) {
  const saved = readApplicationJson(join(workDir, FILL_PROGRESS));
  if (!saved) return { status: "none" };
  if (saved.version !== 1 || saved.itemId !== item.id || !Array.isArray(saved.steps)) return { status: "stale", reason: "填写进度文件无效，请从头填写。" };
  if (JSON.stringify(saved.binding) !== JSON.stringify(progressBinding(item))) {
    return { status: "stale", reason: "职位描述已变化，之前的填写进度不再适用。" };
  }
  return { status: "usable", notesChanged: saved.notesSha256 !== hash(queue.notes ?? ""),
    resumeChanged: saved.steps.some(step => step.resumeVersion !== resume?.version), currentUrl: saved.currentUrl,
    siteDraft: saved.siteDraft ?? null, updatedAt: saved.updatedAt,
    // Steps saved before progress unescaped them may still hold escapes; the new session gets the characters.
    steps: saved.steps.map(({ attempt, ...step }) => ({ ...step, title: unescapeText(step.title),
      fields: Array.isArray(step.fields) ? step.fields.map(unescapeField) : step.fields, earlierSession: attempt !== item.attempts })) };
}

function validateResult(queue, item, result) {
  if (!OUTCOMES.has(result.outcome) || typeof result.reason !== "string" || !result.reason.trim()) throw new Error("投递结果需要有效 outcome 和 reason。");
  if (requiresEnglish(result.reason, queue.locale)) throw new Error("Write the application result reason in English. Keep original text in evidence.text.");
  const email = item.channel === "email";
  // An emailed application has no confirmation page: the proof is the server's own record that Gmail accepted the message.
  if (result.outcome === "applied" && (item.status !== "submitting" || !result.evidence?.text?.trim() || (email ? !item.emailSent : !result.evidence?.url?.trim()))) {
    throw new Error(email ? "邮件申请只有在 send-email 成功之后才能记录 applied，并且 evidence.text 要写明邮件已由 Gmail 发出。" : "成功结果必须有提交标记、确认页网址和确认文字。");
  }
  if (email && item.emailSent && !["applied", "uncertain"].includes(result.outcome)) {
    throw new Error("这封申请邮件已经由 Gmail 发出，只能记录 applied（或无法确认时记录 uncertain）。");
  }
  if (email && item.status === "submitting" && !item.emailSent && result.outcome === "failed" && item.emailError?.definitive !== true) {
    throw new Error("send-email 没有明确失败（没有拿到 Gmail 的拒绝回复），邮件可能已经发出：请记录 uncertain，不要当作失败重试。");
  }
  if (item.status === "submitting" && ["failed", "skipped", "needs_user"].includes(result.outcome) && !result.evidence?.text?.trim()) {
    throw new Error("提交后没有明确页面证据时必须记录 uncertain，不能当作未提交而重试。");
  }
  // postingBlocked sets the job aside for good (later searches and the candidate list leave it out), so it needs its reason on record.
  if (result.postingBlocked !== undefined && typeof result.postingBlocked !== "boolean") throw new Error("postingBlocked 必须是 true 或 false。");
  if (result.postingBlocked === true && (result.outcome !== "skipped" || !result.evidence?.text?.trim())) {
    throw new Error("postingBlocked: true 只能用于 skipped，并且 evidence.text 必须逐字引用职位页或申请表上说明硬性条件的原文。");
  }
}

// CLI: all mutations are scoped to the current, server-authorized worker token.
export function applicationCommand(command, batchDir, argument, env = process.env) {
  const rel = relative(join(CODE_ROOT, "runs"), resolve(batchDir));
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error("投递目录必须位于项目 runs/ 内。");
  const path = join(resolve(batchDir), "application-queue.json");
  const queue = readApplicationJson(path);
  const item = queue?.items?.find(row => row.id === queue.currentId);
  if (queue?.status !== "running" || !item?.token) throw new Error(NOT_AUTHORIZED);
  // The token only reaches Codex's shell commands; a command run through node_repl or another tool has none, which is
  // not a paused queue, and a worker that reads it as one stops instead of retrying in the shell.
  if (!env.AUTO_JOB_APPLICATION_TOKEN) throw new Error(NO_TOKEN);
  if (item.token !== env.AUTO_JOB_APPLICATION_TOKEN) throw new Error(NOT_AUTHORIZED);
  if (applicationMode(queue) !== "apply") throw new Error("只读预演已停用，该队列不能继续。");
  const workDir = join(resolve(batchDir), item.id);
  const inputPath = join(workDir, "input.json");
  if (command === "context") {
    if (!tailorsResume(queue)) {
      // No tailoring: the frozen base resume is the file every job uploads.
      const base = activeResume(queue, item);
      const progress = fillProgress(queue, item, workDir, base);
      const { key, title, company, location, url, board, brief, applicationLevel, screeningReason } = item;
      return { inputPath, ...readApplicationJson(inputPath), mode: "apply", tailorResume: false,
        job: { key, title, company, location, url, board, brief, applicationLevel, screeningReason }, posting: item.posting ?? null,
        tailoredResume: null, resumePath: base.pdfPath, draftResume: null, resumeStatus: "base",
        resumeAdvice: "本队列不定制简历（用户已关闭）：不要读取或运行 tailor-resume 技能，不要使用 render / register-resume。保存完整 JD 后用 resumePath（队列冻结的基础简历）；审核稿的 resumeVersion 填 \"base\"。",
        siteResumes: siteResumes(resolve(batchDir, "..", ".."), queue),
        siteResumeAdvice: "这份基础简历（按文件哈希判断，内容没有改动）此前上传到过 siteResumes 里列出的网站，每一行是账号里的一条记录（同一网站可有多条，最新的在前）。网站（如 LinkedIn 的 Resume 步骤）会把账号里已上传的简历列出来：只要页面列表里有一条与某个 reusable 为 true 的 listedAs 逐字相同的简历（不必是最新的那条），就直接选它，不要再上传，并运行 site-resume（action existing）。页面上出现日期不同的同名条目但没有一条与记录逐字相同时，不要向用户提问、不要运行 waiting：同名条目可能是旧版基础简历，不能当作这份文件，直接上传 resumePath 一次，并立刻运行 site-resume（action uploaded），listedAs 填上传后新增的那一条的原文（上传前先记下列表，新增的一条即是）。每个职位最多上传一次；上传后若简历栏变空或换页，选回刚记录的那一条，不要再次上传。",
        fillProgress: progress,
        fillProgressAdvice: progress.status === "usable"
          ? "之前的会话已填写过这份申请，浏览器里的表单已经不在了。按 APPLY.md「Resuming a partly filled application」：先查看网站是否保存了未提交的申请（siteDraft），否则从 currentUrl 或职位页重新进入；逐题核对页面问题与 steps 一致后复用其答案，不一致的重新作答；pending 是之前等待回答的问题；notesChanged 为 true 时先读新的 notes，受影响的答案重新作答。每一步重新截图，最后重新运行 review。"
          : progress.status === "stale" ? `之前的填写进度不适用：${progress.reason}按正常流程填写。` : "尚无填写进度：按正常流程填写，每完成一步运行 progress 保存。",
        emailApplyAdvice: emailApplyAdvice(readApplicationJson(inputPath)?.emailSending) };
    }
    let tailoredResume = null;
    try { tailoredResume = verifiedResume(queue, item); } catch { /* A worker must prepare a new version. */ }
    // A version rendered earlier but never registered: review and register it instead of rendering again.
    const draft = tailoredResume ? null : usableDraft(queue, item);
    const draftResume = draft && { version: draft.version, artifactPath: draft.artifactPath, pdfPath: draft.pdfPath,
      sourcePath: draft.sourcePath, qaPath: draft.qaPath, pageImages: draft.pageImages, pageCount: draft.pageCount };
    const progress = fillProgress(queue, item, workDir, tailoredResume);
    const { key, title, company, location, url, board, brief, applicationLevel, screeningReason } = item;
    return { inputPath, ...readApplicationJson(inputPath), mode: "apply",
      job: { key, title, company, location, url, board, brief, applicationLevel, screeningReason }, posting: item.posting ?? null,
      tailoredResume, resumePath: tailoredResume?.pdfPath ?? null, draftResume,
      resumeStatus: tailoredResume ? "registered" : draftResume ? "draft" : "none",
      resumeAdvice: tailoredResume
        ? "已有登记并通过检查的专属简历：直接上传 resumePath，不要重新 render。恢复时只需在浏览器核对职位标题、公司和是否仍开放，不要重新运行 posting，除非职位描述确实改动了。"
        : draftResume ? "已有渲染但尚未登记的简历草稿 draftResume：检查其文字和每页 PNG，通过后用 register-resume 登记；发现问题才重新 render。"
        : "尚无可复用的专属简历：保存完整 JD 后按流程定制、渲染、复核并登记。若 posting 回复 reused 为 true（status 为 filling），说明此前队列同一职位、材料、备注和职位描述都没变，已复用其通过复核的简历：直接上传 resumePath，不要定制或 render。",
      fillProgress: progress,
      fillProgressAdvice: progress.status === "usable"
        ? "之前的会话已填写过这份申请，浏览器里的表单已经不在了。按 APPLY.md「Resuming a partly filled application」：先查看网站是否保存了未提交的申请（siteDraft），否则从 currentUrl 或职位页重新进入；逐题核对页面问题与 steps 一致后复用其答案，不一致的重新作答；pending 是之前等待回答的问题；notesChanged 为 true 时先读新的 notes，受影响的答案重新作答；resumeChanged 为 true 时先按 resumeStatus 准备好专属简历，再上传新的 resumePath。每一步重新截图，最后重新运行 review。"
        : progress.status === "stale" ? `之前的填写进度不适用：${progress.reason}按正常流程填写。` : "尚无填写进度：按正常流程填写，每完成一步运行 progress 保存。",
      emailApplyAdvice: emailApplyAdvice(readApplicationJson(inputPath)?.emailSending) };
  }
  if (command === "progress") {
    assertFrozenMaterials(queue.frozen);
    if (!["filling", "waiting", "awaiting_review", "approved"].includes(item.status)) throw new Error("只有已登记专属简历、正在填写的申请才能保存填写进度。");
    const resume = activeResume(queue, item);
    const { currentUrl, siteDraft, step } = validateProgress(readAgentJson(insideFile(workDir, argument), "填写进度 JSON"), workDir, resume);
    const progressPath = join(workDir, FILL_PROGRESS);
    const binding = progressBinding(item);
    const saved = readApplicationJson(progressPath);
    // Steps saved for another job description no longer apply and are dropped.
    const kept = saved?.version === 1 && saved.itemId === item.id && Array.isArray(saved.steps)
      && JSON.stringify(saved.binding) === JSON.stringify(binding);
    const steps = kept ? saved.steps : [];
    const record = { ...step, attempt: item.attempts, resumeVersion: resume.version, savedAt: now() };
    const index = steps.findIndex(row => sameText(row.title, step.title));
    if (index === -1) steps.push(record); else steps[index] = record;
    writeApplicationJson(progressPath, { version: 1, itemId: item.id, binding, notesSha256: hash(queue.notes ?? ""), currentUrl,
      siteDraft: siteDraft ?? (kept ? saved.siteDraft ?? null : null), updatedAt: now(), steps });
    return { saved: true, steps: steps.length, discardedEarlier: Boolean(saved && !kept) };
  }
  if (command === "answer") {
    assertFrozenMaterials(queue.frozen);
    const query = readApplicationJson(insideFile(workDir, argument));
    if (!queue.frozen.applicationQaPath) return { match: "unavailable", canUseDirectly: false, candidates: [],
      reason: "本批次没有问答库快照，请按当前知识库和用户补充回答。" };
    let bank;
    try {
      bank = readApplicationQa(queue.frozen.applicationQaPath, queue.frozen.knowledgeBasePath,
        { ledgerPath: queue.frozen.applicationQaLedgerPath ?? undefined, overlayPath: join(resolve(batchDir), QA_OVERLAY) });
    }
    catch (error) { return { match: "unavailable", canUseDirectly: false, candidates: [], reason: error.message }; }
    return lookupApplicationQa(bank, query);
  }
  if (command === "propose") {
    // The worker only proposes: a proposal reaches the shared bank when the user confirms it in the UI, never before.
    if (item.status === "submitting") throw new Error("已经开始提交，不能再提议。");
    const raw = readAgentJson(insideFile(workDir, argument), "提议 JSON");
    const list = Array.isArray(raw) ? raw : raw?.proposals;
    if (!Array.isArray(list) || !list.length || list.length > 50) throw new Error("请提供 1 到 50 条提议：JSON 数组，或 {\"proposals\":[…]}。");
    const proposalsPath = join(workDir, QA_PROPOSALS);
    const decided = new Set((readApplicationJson(join(workDir, QA_DECISIONS))?.decisions ?? []).map(row => row.proposalId));
    const created = list.map(normalizeQaProposal).map(proposal => {
      const record = { id: randomUUID(), createdAt: now(), ...proposal };
      return { ...record, sha256: qaProposalHash(record) };
    });
    const fresh = new Set(created.map(proposal => questionKey(proposal.question)));
    // A newer proposal for the same question replaces an earlier one the user has not decided yet.
    const kept = (readApplicationJson(proposalsPath)?.proposals ?? []).filter(row => decided.has(row.id) || !fresh.has(questionKey(row.question)));
    writeApplicationJson(proposalsPath, { version: 1, proposals: [...kept, ...created] });
    return { saved: created.length, proposals: created.map(({ id, question, doNotSave }) => ({ id, question, willAskUser: !doNotSave })),
      next: "The UI now lists the saveable ones for the user's confirmation. Nothing is added to the question bank until then." };
  }
  if (command === "record") {
    const result = readAgentJson(insideFile(workDir, argument), "结果 JSON");
    if (!result) throw new Error("请提供结果 JSON 文件。");
    validateResult(queue, item, result);
    writeApplicationJson(join(workDir, "result.json"), { ...result, token: item.token, itemId: item.id, recordedAt: now(),
      mode: "apply", resumeVersion: tailorsResume(queue) ? item.tailoredResume?.version ?? null : BASE_RESUME_VERSION,
      resumePath: tailorsResume(queue) ? item.tailoredResume?.pdfPath ?? null : queue.resumePath });
    return { saved: true, outcome: result.outcome };
  }
  if (command === "submitting") throw new Error("submitting 需要由自动投递界面服务核对用户批准：请运行 node scripts/applications.mjs submitting <batchDir>。");
  if (command === "send-email") throw new Error("send-email 由自动投递界面服务核对用户批准并通过 Gmail 发信：请运行 node scripts/applications.mjs send-email <batchDir>。");
  const save = () => { queue.updatedAt = now(); writeApplicationJson(path, queue); };
  if (command === "site-resume") {
    // Records which line of the site's own resume list holds the frozen base resume, so the next job selects it instead of uploading again.
    if (tailorsResume(queue)) throw new Error("只有不定制简历的队列才记录网站上的基础简历；专属简历每个职位都不同，需要各自上传。");
    if (!["filling", "waiting", "awaiting_review", "approved"].includes(item.status)) throw new Error("请在核实职位、保存 JD 之后、提交之前记录。");
    assertFrozenMaterials(queue.frozen);
    const raw = readApplicationJson(insideFile(workDir, argument));
    const site = siteHost(raw?.site);
    const listedAs = unescapeText(raw?.listedAs ?? "").replace(/\s+/g, " ").trim();
    const resumeName = basename(queue.resumePath);
    if (!site) throw new Error("site 必须是网站域名，例如 linkedin.com。");
    if (!["uploaded", "existing"].includes(raw?.action)) throw new Error("action 必须是 uploaded（刚上传）或 existing（选用了网站上已有的）。");
    if (!listedAs || listedAs.length > 200 || !listedAs.toLowerCase().includes(resumeName.toLowerCase())) {
      throw new Error(`listedAs 必须是网站简历列表里那一条的原文，并包含文件名 ${resumeName}。`);
    }
    if (raw.action === "existing" && !siteResumes(resolve(batchDir, "..", ".."), queue).some(row => row.site === site && row.reusable && row.listedAs === listedAs)) {
      throw new Error("没有这一条的上传记录（或无法与同名的其他简历区分），不能当作已有简历选用：请上传 resumePath，并以 uploaded 记录。");
    }
    // A second line for the same site (the job uploaded again) keeps the first in the log: both copies sit in the account's list.
    const before = item.siteResumes?.[site];
    if (before && before.listedAs !== listedAs) item.siteResumeLog = [...(item.siteResumeLog ?? []), { site, ...before }];
    item.siteResumes = { ...item.siteResumes, [site]: { sha256: queue.frozen.materials.resume.sha256, action: raw.action, listedAs, recordedAt: now() } };
    save();
    return { saved: true, site, action: raw.action, listedAs,
      next: "Recorded. Check that the form's resume field shows this entry, then continue with the application." };
  }
  if (command === "verification") {
    // After the final click some employers email a one-time code and keep the application unsent until a person enters it.
    // The code only works in the page that is open now, and recording an outcome closes that browser, so the worker must be
    // able to wait here. The status stays submitting: de-duplication, restart recovery and "never retry" all keep applying.
    if (item.status !== "submitting") throw new Error("verification 只用于已经点击最终提交之后网站要求验证码的情况；提交前遇到登录或验证码请用 waiting。");
    const message = String(argument ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
    if (!message) throw new Error("请用一句话写明需要用户做什么，例如：node scripts/applications.mjs verification <batchDir> '请在已打开的 Chrome 里输入邮箱收到的验证码并点击提交'。");
    item.verification = { id: randomUUID(), message, requestedAt: now() };
    if (requiresEnglish(message, queue.locale)) throw new Error("Tell the user what to do in English.");
    item.reason = message;
    save();
    return { status: item.status, waitingForUser: true,
      next: "Keep the browser open and do not record. First run node scripts/accounts.mjs code <site> <company> (ACCOUNTS.md): if it returns the code from the mail this page just sent, type it into the page yourself, then re-read the page, run submitting and click Submit once. Otherwise tell the user in the selected display language to type the code from their email into the open Chrome window themselves, then click 我已输入验证码 in the 自动投递 tab; end your turn and take no browser action until the [界面消息] arrives, then re-read the page, run submitting and click Submit once. Never ask for the code in the terminal and never click Submit on a terminal reply alone. Read the result: record applied only with a visible confirmation; a wrong or expired code means run verification again with a new message." };
  }
  if (command === "next-step") {
    // The click the user approved was not the last one: the site shows the next page of the same form and nothing was sent. The job
    // goes back to filling, and the worker fills that page and reviews the whole form again; the user approves again before the next
    // click. Recording needs_user here would stop the whole queue for something the worker can finish on its own.
    if (item.status !== "submitting" || item.channel === "email" || item.emailSent || item.verification) {
      throw new Error("next-step 只用于：已经获准点击，但点击后网站只是进入了同一份申请表的下一页（没有确认页，申请没有发出）。邮件申请和等待验证码的情况不适用。");
    }
    if ((item.nextSteps?.length ?? 0) >= NEXT_STEP_LIMIT) {
      throw new Error(`这份申请已经因为「点击后进入下一页」回到填写 ${NEXT_STEP_LIMIT} 次，不再自动继续：请运行 attention 告诉用户表单页数异常，并等待用户的指示，不要记录 needs_user。`);
    }
    const raw = readAgentJson(insideFile(workDir, argument), "下一页 JSON");
    if (!hasText(raw?.title) || !hasText(raw.url) || !hasText(raw.text) || !hasText(raw.screenshot)) {
      throw new Error("next-step 需要 title（新页面的标题）、url、text（新页面上逐字的文字）和 screenshot（点击之后新页面的截图）。");
    }
    applicationIdentity(raw.url);
    const title = unescapeText(raw.title).replace(/\s+/g, " ").trim().slice(0, 200);
    const text = unescapeText(raw.text).replace(/\s+/g, " ").trim();
    if (text.length < 20) throw new Error("text 要逐字写出新页面上的文字（至少包括它的标题和还没有回答的问题），证明这是一页尚未提交的表单。");
    if (CONFIRMATION_TEXT.test(text)) {
      throw new Error("text 里有提交确认页才会出现的说法：页面如果已经显示申请已提交，这就不是「下一页」。按 section 5 核对后记录 applied 或 uncertain；如果这些字只是步骤条或说明文字，text 只引用新页面的表单标题和问题再运行一次。");
    }
    const shot = stepScreenshot(workDir, raw.screenshot);
    if (statSync(shot).mtimeMs < Date.parse(item.lastSubmitClickAt ?? "") - 2000) {
      throw new Error(`截图 ${raw.screenshot} 早于刚才的点击，拍的不是点击之后的页面；请对当前页面用新的文件名重新截图。`);
    }
    item.nextSteps = [...(item.nextSteps ?? []), { at: now(), title, url: raw.url, text: text.slice(0, 1500),
      screenshot: relative(workDir, shot), afterReviewSha256: item.review?.sha256 ?? null }];
    // The user approved the review of the earlier pages for that click, and it is archived as submittedReview; the next click needs a new one.
    item.review = null;
    item.status = "filling";
    item.reason = `点击后表单进入了下一页「${title}」，申请还没有提交；填写这一页，再把整份申请重新提交审核。`;
    save();
    return { status: item.status, nextSteps: item.nextSteps.length, title,
      next: `Nothing was sent. Fill the page "${title}" (answer from the question bank, knowledge base and notes; ask the user for a missing fact with waiting), then save every filled step with progress, take a new screenshot of it, and run review with a draft that keeps the earlier steps and adds a step titled exactly "${title}" with that screenshot. The user must approve this new review before the next click; a click is never allowed on the old approval. If another Next follows, repeat next-step.` };
  }
  if (command === "click-blocked") {
    // The approved click did nothing: the submit button was disabled or the site only showed validation messages, and nothing was
    // sent. The job goes back to filling with the old approval gone, so the worker finds what the site wants, fixes the page and
    // reviews again; the user approves the changed form before the next click. Recording needs_user here would end the session.
    if (item.status !== "submitting" || item.channel === "email" || item.emailSent || item.verification) {
      throw new Error("click-blocked 只用于：已经获准点击，但按钮是禁用的或点击没有任何效果（只出现校验提示），申请没有发出。邮件申请和等待验证码的情况不适用。");
    }
    if ((item.blockedClicks?.length ?? 0) >= BLOCKED_CLICK_LIMIT) {
      throw new Error(`这份申请的提交已经 ${BLOCKED_CLICK_LIMIT} 次点不动：不再自动重试。请运行 attention 告诉用户现状并等待用户的指示。`);
    }
    const raw = readAgentJson(insideFile(workDir, argument), "点击受阻 JSON");
    if (!hasText(raw?.text) || !hasText(raw.screenshot)) {
      throw new Error("click-blocked 需要 text（点击之后页面上逐字的内容：禁用的按钮、校验提示、尚未作答的问题）和 screenshot（点击之后对整页的截图）。");
    }
    const text = unescapeText(raw.text).replace(/\s+/g, " ").trim();
    if (text.length < 20) throw new Error("text 要逐字写出提交按钮的状态和页面上的校验提示或未作答的问题，证明申请没有发出。");
    if (CONFIRMATION_TEXT.test(text)) {
      throw new Error("text 里有提交确认页才会出现的说法：页面如果已经显示申请已提交，这就不是「点击受阻」。按 section 5 核对后记录 applied 或 uncertain。");
    }
    const shot = stepScreenshot(workDir, raw.screenshot);
    if (statSync(shot).mtimeMs < Date.parse(item.lastSubmitClickAt ?? "") - 2000) {
      throw new Error(`截图 ${raw.screenshot} 早于 submitting，拍的不是点击之后的页面；请对当前页面用新的文件名重新截图。`);
    }
    item.blockedClicks = [...(item.blockedClicks ?? []), { at: now(), text: text.slice(0, 1500), screenshot: relative(workDir, shot),
      afterReviewSha256: item.review?.sha256 ?? null }];
    // The archived copy (submittedReview) keeps what the user approved; the corrected form needs a new review and a new approval.
    item.review = null;
    item.status = "filling";
    item.reason = "提交按钮点不动（禁用或只出现校验提示），申请没有发出；Agent 正在找出网站要求补充的内容，补好后会把整份申请重新提交审核。";
    save();
    return { status: item.status, blockedClicks: item.blockedClicks.length,
      next: "Nothing was sent. Find what the site still wants: read the page's validation messages, look for any unanswered question or unticked box, whether or not it carries a required marker (a disabled button means the site treats something as required; an optional-looking consent group with no choice made is the usual culprit). Answer it by the rules of APPLY.md section 3 (a Yes/No marketing or SMS consent that must be answered is answered No: declining is not agreeing). Facts only the user has: save progress, run waiting and wait for the user. Then save progress, take a new full-page screenshot, add the change to a new review draft (mention it in warnings) and run review again; the user must approve this new review before the next click. If you cannot find the cause, do not record needs_user: run attention (or waiting) with what you saw and wait for the user." };
  }
  if (command === "attention") {
    // Anything unexpected after the final click that none of the other commands covers. The status stays submitting (no automatic
    // retry, no new click) and the browser stays open; the user answers in this terminal. Before the final click use waiting.
    if (item.status !== "submitting") throw new Error("attention 只用于已经点击最终提交之后出现的意外情况；提交前请用 waiting。");
    const message = String(argument ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
    if (!message) throw new Error("请用一句话写明发生了什么、需要用户做什么，例如：node scripts/applications.mjs attention <batchDir> '点击提交后页面没有变化，请告诉我如何处理'。");
    item.attention = { id: randomUUID(), message, requestedAt: now() };
    if (requiresEnglish(message, queue.locale)) throw new Error("Describe the issue and what you need in English.");
    item.reason = message;
    save();
    return { status: item.status, waitingForUser: true,
      next: "Tell the user in the selected display language what happened and what you need, then end your turn and wait with the browser open: take no browser action and do not record. Act only on the user's next message in this terminal (or a [界面消息]). A new click still needs submitting, which the UI server only grants for a reviewed and approved form (or the code confirmation). Record a result only when the user tells you to give up on this job, or when the page plainly shows the outcome." };
  }
  if (item.status === "submitting") throw new Error("已经开始提交，不能重复提交：网站要求验证码时请运行 verification 并保持浏览器打开，等用户在界面确认后再运行 submitting；点击后只是进入了申请表的下一页（没有确认页）时运行 next-step；点击没有任何效果（按钮禁用、只有校验提示）时运行 click-blocked；其他意外情况运行 attention 并等待用户；否则核实结果后用 record 记录。");
  if (command === "posting") {
    assertFrozenMaterials(queue.frozen);
    const posting = readApplicationJson(insideFile(workDir, argument));
    if (!posting || posting.complete !== true || !posting.description?.trim()
      || !sameText(posting.title, item.title) || !sameText(posting.company, item.company)
      || applicationIdentity(posting.jobUrl) !== item.identity) throw new Error("完整 JD 必须与当前授权职位、公司及链接一致。");
    applicationIdentity(posting.sourceUrl);
    const postingPath = join(workDir, "posting.json");
    const captured = { jobUrl: item.url, sourceUrl: posting.sourceUrl, title: item.title,
      company: item.company, description: posting.description.trim(), complete: true };
    // Every worker re-copies the page by hand, so whitespace, "… more" and tracking links differ between captures
    // of the same job. The saved file stays as it is when only those differ: versions are bound to its hash.
    let previous = null;
    try { if (item.posting?.sha256 && fileDigest(item.posting.path) === item.posting.sha256) previous = readApplicationJson(item.posting.path); } catch { /* Saved again below. */ }
    const unchanged = previous?.complete === true && postingContentHash(previous) === postingContentHash(captured);
    if (unchanged) item.posting = { ...item.posting, verifiedAt: now() };
    else {
      writeApplicationJson(postingPath, captured);
      const sha256 = fileDigest(postingPath);
      if (item.posting?.sha256 !== sha256) { item.tailoredResume = null; item.draftArtifact = null; item.review = null; }
      item.posting = { path: postingPath, sha256, verifiedAt: now() };
    }
    // A new queue for a job an earlier queue already prepared: when the job text, materials and notes are all the same,
    // that queue's reviewed version is copied here instead of tailoring again. Anything else tailors a fresh one.
    let reused = null;
    if (!tailorsResume(queue)) { item.tailoredResume = null; item.draftArtifact = null; }
    if (tailorsResume(queue) && !item.tailoredResume) {
      const earlier = queues(resolve(batchDir, "..", "..")).filter(row => row.id !== queue.id && row.version === 2)
        .flatMap(row => row.items.filter(old => old.identity === item.identity && old.tailoredResume).map(old => ({ queue: row, item: old })));
      reused = reuseRegisteredResume(queue, item, workDir, earlier, writeApplicationJson);
      if (reused) {
        item.tailoredResume = reused; item.draftArtifact = null; item.review = null;
        const historyPath = join(workDir, "tailoring-history.json");
        const history = readApplicationJson(historyPath) ?? [];
        history.push({ version: reused.version, recordedAt: now(), company: item.company, title: item.title, url: item.url,
          summary: `Reused the reviewed resume ${reused.reusedFrom.version} that queue ${reused.reusedFrom.batchId} registered for this job; job, materials, notes and job description are unchanged.`,
          resumePath: reused.pdfPath, outcome: "resume_reused", reusedFrom: reused.reusedFrom });
        writeApplicationJson(historyPath, history);
      }
    }
    const draft = item.tailoredResume || !tailorsResume(queue) ? null : usableDraft(queue, item);
    item.status = item.tailoredResume || !tailorsResume(queue) ? "filling" : draft ? "checking" : "tailoring";
    item.reason = !tailorsResume(queue) ? "完整职位描述已保存，本队列不定制简历，上传基础简历并填写申请。"
      : reused ? "职位、材料和备注与此前队列相同，已复用其通过复核的专属简历。"
      : item.tailoredResume ? "职位未变化，使用已检查的专属简历。"
      : draft ? "职位未变化，已有待复核的简历草稿。" : "完整职位描述已保存，正在定制专属简历。";
    save(); return { posting: item.posting, status: item.status, unchanged: Boolean(unchanged), reused: Boolean(reused),
      reusedFrom: reused?.reusedFrom ?? null, resumeVersion: item.tailoredResume?.version ?? draft?.version ?? null,
      ...(!tailorsResume(queue) && { resumePath: queue.resumePath, next: "This queue does not tailor resumes: upload resumePath (the frozen base resume) and fill the application. Use \"base\" as resumeVersion in the review." }),
      ...(reused && { resumePath: reused.pdfPath, next: "A reviewed resume from an earlier queue was reused: do not tailor or render. Upload resumePath and fill the application." }) };
  }
  if ((command === "render" || command === "register-resume") && !tailorsResume(queue)) {
    throw new Error("本队列不定制简历：不要使用 render / register-resume，直接上传 context 返回的 resumePath（基础简历）。");
  }
  if (command === "render") {
    const artifact = renderResumeArtifact(queue, item, workDir, argument, writeApplicationJson);
    // Rendering may outlive a pause or cancellation in the server process.
    const latest = readApplicationJson(path);
    if (latest?.status !== "running" || latest.currentId !== item.id
      || latest.items.find(row => row.id === item.id)?.token !== item.token) throw new Error("生成期间投递已暂停，本会话授权已失效。");
    item.draftArtifact = artifact; item.tailoredResume = null; item.review = null;
    item.status = "checking"; item.reason = "专属简历已生成，正在核实事实并逐页检查。";
    save(); return artifact;
  }
  if (command === "register-resume") {
    const review = readApplicationJson(insideFile(workDir, argument));
    const artifact = verifyResumeArtifact(queue, item, item.draftArtifact);
    const pages = Array.from({ length: artifact.pageCount }, (_, i) => i + 1);
    if (!review || resolve(review.artifactPath ?? "") !== resolve(artifact.artifactPath)
      || !["factsChecked", "summaryChecked", "sectionsChecked", "linksChecked", "visualChecked"].every(key => review[key] === true)
      || JSON.stringify(review.pagesReviewed) !== JSON.stringify(pages) || !review.notes?.trim()) {
      throw new Error("登记需要当前版本的事实、章节、链接和逐页视觉复核记录。");
    }
    const existing = item.tailoredResume;
    const reviewPath = join(dirname(artifact.artifactPath), `review-${randomUUID()}.json`);
    if (!existing) writeApplicationJson(reviewPath, review);
    item.tailoredResume = existing ? verifiedResume(queue, item) : { ...artifact, reviewPath, reviewHash: fileDigest(reviewPath), registeredAt: now() };
    const historyPath = join(workDir, "tailoring-history.json");
    const history = readApplicationJson(historyPath) ?? [];
    if (!history.some(row => row.version === artifact.version)) {
      history.push({ version: artifact.version, recordedAt: now(), company: item.company, title: item.title,
        url: item.url, summary: review.notes.trim(), resumePath: artifact.pdfPath, outcome: "resume_prepared" });
      writeApplicationJson(historyPath, history);
    }
    item.status = "filling"; item.reason = "本职位专属简历已通过复核，正在填写申请。";
    save(); return { saved: true, resumePath: item.tailoredResume.pdfPath, version: artifact.version };
  }
  if (command === "review") {
    assertFrozenMaterials(queue.frozen);
    const resume = activeResume(queue, item);
    if (!["filling", "awaiting_review", "approved"].includes(item.status)) throw new Error("只有填写完成的申请才能提交审核。");
    const draft = readAgentJson(insideFile(workDir, argument), "审核草稿 JSON");
    // The queue was started with whatever the Gmail connection allowed; an email nobody can send is not worth the user's review.
    const sending = readApplicationJson(inputPath)?.emailSending;
    if (draft?.email !== undefined && sending?.available !== true) {
      throw new Error(`现在不能发送申请邮件：${sending?.reason ?? "Gmail 没有连接或没有发送权限"}。请记录 needs_user，说明这个职位只能邮件申请。`);
    }
    const review = validateReview(draft, item, resume, workDir, { auto: queue.autoSubmit === true });
    // After next-step the old approval no longer covers the form: the new review has to show the page the site went on to.
    const latestNext = item.nextSteps?.at(-1);
    if (latestNext && !review.email && !review.steps.some(step => sameText(step.title, latestNext.title))) {
      throw new Error(`点击后网站进入了新的一页「${latestNext.title}」（next-step 已记录）：审核稿的 steps 必须包含一个 title 恰好是「${latestNext.title}」的步骤，附上这一页的截图和全部字段，并保留之前的步骤，让用户审核整份申请。`);
    }
    // Every answer the user gave in the terminal must have been proposed (or explicitly declared not worth saving).
    const proposed = new Set((readApplicationJson(join(workDir, QA_PROPOSALS))?.proposals ?? []).map(row => questionKey(row.question)));
    const unproposed = review.steps.flatMap(step => step.fields).filter(field => field.origin === "user_reply" && !proposed.has(questionKey(field.question)));
    if (unproposed.length) {
      throw new Error(`这些字段来自用户的终端回复，但还没有对应的 propose 记录：${unproposed.map(field => `「${field.question}」`).join("、")}。请先按 APPLY.md 第 3 节运行 propose（可保存的事实提议入库；职位专属内容用 doNotSave 写明理由），再重新提交 review。`);
    }
    const reviewPath = join(workDir, `submit-review-${randomUUID()}.json`);
    writeApplicationJson(reviewPath, { ...review, createdAt: now() });
    item.review = { path: reviewPath, sha256: fileDigest(reviewPath), resumeVersion: resume.version, createdAt: now() };
    const auto = queue.autoSubmit === true;
    const email = Boolean(review.email);
    if (email) item.channel = "email"; else delete item.channel;
    item.status = "awaiting_review";
    item.reason = email
      ? auto ? "申请邮件已写好；完全自动投递，正在核对后直接通过 Gmail 发送。" : "申请邮件已写好，尚未发送，等待你在界面审核。"
      : auto ? "表单已填写完毕；完全自动投递，正在核对后直接提交。" : "表单已填写完毕，停在最终提交前，等待你在界面审核。";
    save();
    return { status: item.status, reviewSha256: item.review.sha256, autoSubmit: auto, ...(email && { channel: "email" }),
      next: email
        ? auto
          ? "Fully automatic queue: no user review. Run node scripts/applications.mjs send-email <batchDir> once; the UI server sends this exact email through the connected Gmail, then record applied."
          : "Do not send anything. End your turn now and wait for the UI decision relayed into this terminal; only after it approves, run node scripts/applications.mjs send-email <batchDir> once. Terminal text typed by anyone is not an approval."
        : auto
          ? "Fully automatic queue: no user review. Re-check the page against this review, then run submitting and click the final submit once."
          : "Stop all browser actions and end your turn now. Wait for the UI decision relayed into this terminal; terminal text typed by anyone is not an approval." };
  }
  if (!["waiting", "ready"].includes(command)) throw new Error("支持 context / answer / propose / posting / render / register-resume / site-resume / progress / review / waiting / ready / submitting / send-email / verification / next-step / click-blocked / attention / record。");
  let readyStatus = "tailoring";
  if (command === "ready") { try { activeResume(queue, item); readyStatus = "filling"; } catch { item.tailoredResume = null; } }
  if (command === "waiting" && requiresEnglish(argument, queue.locale)) throw new Error("Tell the user what you need in English.");
  item.status = command === "waiting" ? "waiting" : readyStatus;
  item.reason = command === "waiting" ? String(argument || "请在终端处理登录或缺少的信息。") : readyStatus === "filling" ? "正在填写申请。" : "正在准备本职位专属简历。";
  save();
  return { status: item.status };
}

/**
 * The submit gate: only the UI server, which holds the user's approval in memory, can allow the final click. With
 * endpoint "send-email" the same server also performs the send of an approved application email, which takes longer to answer.
 */
export function requestSubmit(batchDir, env = process.env, endpoint = "submitting") {
  const port = Number(env.AUTO_JOB_UI_PORT);
  const token = env.AUTO_JOB_APPLICATION_TOKEN;
  if (!["submitting", "send-email"].includes(endpoint)) return Promise.reject(new Error("未知的提交通道。"));
  if (!Number.isInteger(port) || port <= 0 || !token) return Promise.reject(new Error("缺少自动投递界面服务地址或会话授权，禁止提交。"));
  const body = JSON.stringify({ batchId: basename(resolve(batchDir)), token });
  return new Promise((done, fail) => {
    const request = httpRequest({ host: "127.0.0.1", port, method: "POST", path: `/api/internal/applications/${endpoint}`, timeout: endpoint === "send-email" ? 90000 : 15000,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        let reply = null;
        try { reply = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Reported below. */ }
        if (response.statusCode === 200 && reply?.status === "submitting") done(reply);
        else fail(new Error(reply?.error ?? `界面服务拒绝提交（HTTP ${response.statusCode}）。`));
      });
    });
    request.on("timeout", () => request.destroy(new Error("连接自动投递界面服务超时，禁止提交。")));
    request.on("error", error => fail(new Error(`无法连接自动投递界面服务（${error.message}），禁止提交。`)));
    request.end(body);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, batchDir, argument] = process.argv.slice(2);
    if (!batchDir) throw new Error("Usage: node scripts/applications.mjs <command> <batchDir> [argument]");
    const result = ["submitting", "send-email"].includes(command) ? await requestSubmit(batchDir, process.env, command) : applicationCommand(command, batchDir, argument);
    console.log(asciiSafe(JSON.stringify(result, null, 2)));
  } catch (error) { console.error(asciiSafe(error.message)); process.exitCode = 1; }
}
