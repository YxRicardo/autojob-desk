// The only code that writes application_qa_ledger.jsonl. It runs inside the UI server, for a click the user made in the
// page: a worker can only propose (applications.mjs propose), and terminal text is never a confirmation.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { APPLICATION_QA, APPLICATION_QA_LEDGER, QA_FACT_KINDS, applicationQaDate, applyQaLedger, effectiveStatus, ledgerRecordHash, ledgerTail,
  lookupApplicationQa, normalizeQaProposal, qaProposalHash, qaReviewDate, qaUnsafeReason, questionKey, readApplicationQa, readQaLedgerFile } from "./application-qa.mjs";
import { QA_DECISIONS, QA_PROPOSALS, applicationQueues, readApplicationJson, writeApplicationJson } from "./applications.mjs";
import { applicationProfile, MATERIALS_CONFIG } from "./profile-materials.mjs";

const now = () => new Date().toISOString();
const same = (a, b) => String(a ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase() === String(b ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/** The effective bank plus what is needed to validate a change to it before it is written. */
function loadBank(root, knowledgePath = applicationProfile(root).knowledgeBasePath) {
  const path = join(root, APPLICATION_QA), ledgerPath = join(root, APPLICATION_QA_LEDGER);
  if (!existsSync(path) || !existsSync(knowledgePath)) throw new Error("未配置问答库或知识库，无法确认入库。");
  const base = readApplicationQa(path, knowledgePath);
  const knowledgeText = readFileSync(knowledgePath, "utf8").replace(/^﻿/, "");
  const records = readQaLedgerFile(ledgerPath);
  return { base, knowledgeText, records, ledgerPath, bank: applyQaLedger(base, knowledgeText, records) };
}
function suggest(proposal, related) {
  const exact = related.find(row => row.match === "exact");
  if (exact?.sameAnswer) return { decision: "dismiss", entryId: exact.id, why: "问答库已有相同问法和答案。" };
  const describe = target => target.status === "ready" ? "同一问题的答案不同，建议替换。" : "该条目原先需要确认，这次已有答案。";
  if (exact) return { decision: "supersede", entryId: exact.id, why: describe(exact) };
  const hinted = related.find(row => row.id === proposal.matchedEntryId);
  // A peer shares only the category and the answer: that is not evidence of one question (several yes/no questions are
  // answered "No"), so it is offered as a choice but never preselected.
  const sameAnswer = [hinted, ...related.filter(row => row.match !== "peer")].find(row => row?.status === "ready" && row.sameAnswer);
  if (sameAnswer) return { decision: "alias", entryId: sameAnswer.id, why: "答案与已有条目一致，只是问法不同。" };
  if (hinted) return { decision: "supersede", entryId: hinted.id, why: describe(hinted) };
  const peers = related.filter(row => row.match === "peer");
  if (peers.length) return { decision: "create", why: `问答库里没有这个问法。但有 ${peers.length} 条同类、答案相同的已有条目（见下方选项）：如果其中一条问的是同一件事，请选「作为条目…的新问法」，不要新建重复条目。` };
  return { decision: "create", why: "问答库里还没有这个问题。" };
}
const categoryKey = value => String(value ?? "").trim().toLowerCase();
/** Usable entries in the proposal's category (or both sensitive) that hold the same answer: candidates for an alias, never certain. */
function peerEntries(bank, proposal, taken) {
  if (!proposal.value || !bank) return [];
  const today = applicationQaDate();
  return bank.entries.filter(entry => !taken.some(row => row.id === entry.id) && effectiveStatus(entry, today) === "ready" && same(entry.shortAnswer, proposal.value)
    && (categoryKey(entry.category) === categoryKey(proposal.category) || (proposal.factKind === "sensitive" && entry.sensitive === true)))
    .slice(0, 5).map(entry => ({ id: entry.id, status: "ready", origin: entry.origin ?? "knowledge_base", category: entry.category, questions: entry.questions,
      shortAnswer: entry.shortAnswer, reviewOn: entry.reviewOn ?? null, match: "peer", sameAnswer: true }));
}
function relatedEntries(bank, proposal) {
  if (!bank) return [];
  const lookup = lookupApplicationQa(bank, { question: proposal.question });
  const rows = lookup.candidates.map(entry => ({ id: entry.id, status: entry.status, origin: entry.origin ?? "knowledge_base", category: entry.category,
    questions: entry.questions, shortAnswer: entry.shortAnswer ?? null, reviewOn: entry.reviewOn ?? null, match: lookup.match,
    sameAnswer: entry.status === "ready" && same(entry.shortAnswer, proposal.value) }));
  const hinted = proposal.matchedEntryId && !rows.some(row => row.id === proposal.matchedEntryId) && bank.entries.find(entry => entry.id === proposal.matchedEntryId);
  if (hinted) {
    const status = effectiveStatus(hinted, applicationQaDate());
    rows.push({ id: hinted.id, status, origin: hinted.origin ?? "knowledge_base", category: hinted.category, questions: hinted.questions,
      shortAnswer: status === "needs_confirmation" ? null : hinted.shortAnswer ?? null, reviewOn: hinted.reviewOn ?? null, match: "hinted",
      sameAnswer: status === "ready" && same(hinted.shortAnswer, proposal.value) });
  }
  // Not for an exact wording: that question already has its entry, and the page offers to replace it.
  if (!rows.some(row => row.match === "exact")) rows.push(...peerEntries(bank, proposal, rows));
  return rows;
}
const workDirOf = (root, queue, item) => join(root, "runs", queue.id, item.id);

/**
 * What the page shows: proposals waiting for the user, and the answers the user has already confirmed. With a cache (the
 * page's polling) the bank is validated again only when one of its files changed; every decision reads it afresh.
 */
export function qaOverview(root, cache = null) {
  const today = applicationQaDate();
  let loaded = null; let reason = null;
  try {
    const { knowledgeBasePath } = applicationProfile(root);
    const bankFiles = [join(root, MATERIALS_CONFIG), join(root, APPLICATION_QA), knowledgeBasePath, join(root, APPLICATION_QA_LEDGER)];
    loaded = cache ? cache.get(`qa-bank:${root}:${today}`, bankFiles, () => loadBank(root, knowledgeBasePath)) : loadBank(root, knowledgeBasePath);
  } catch (error) { reason = error.message; }
  const pending = [];
  // Every queue, however old: a proposal the user has not decided yet stays listed until they do.
  for (const queue of applicationQueues(root)) {
    for (const item of queue.items) {
      const workDir = workDirOf(root, queue, item);
      const proposals = readApplicationJson(join(workDir, QA_PROPOSALS))?.proposals;
      if (!Array.isArray(proposals)) continue;
      const decided = new Set((readApplicationJson(join(workDir, QA_DECISIONS))?.decisions ?? []).map(row => row.proposalId));
      for (const proposal of proposals) {
        if (proposal.doNotSave || decided.has(proposal.id) || qaProposalHash(proposal) !== proposal.sha256) continue;
        const related = relatedEntries(loaded?.bank, proposal);
        const { sha256, ...rest } = proposal;
        pending.push({ ...rest, proposalId: proposal.id, sha256, queueId: queue.id, itemId: item.id,
          job: { title: item.title, company: item.company }, related, suggestion: suggest(proposal, related),
          suggestedReviewOn: qaReviewDate(proposal.factKind, today) });
      }
    }
  }
  pending.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const confirmed = (loaded?.bank.entries ?? []).filter(entry => entry.origin === "user_confirmed").map(entry => ({ id: entry.id, questions: entry.questions,
    status: effectiveStatus(entry, today), shortAnswer: entry.shortAnswer, reviewOn: entry.reviewOn ?? null, countries: entry.countries ?? null,
    category: entry.category, sensitive: entry.sensitive === true, ledgerId: entry.ledgerId }));
  return { usable: Boolean(loaded), reason, pending, confirmed, factKinds: QA_FACT_KINDS, today };
}

/** Appends the records `makes` build, in order, in one write. Each maker gets the id its record will carry. */
function appendLedgerRecords(loaded, makes) {
  let tail = ledgerTail(loaded.records);
  const records = [];
  for (const make of makes) {
    const id = `lg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const record = { v: 1, id, seq: tail.seq + 1, at: now(), ...make(id), prev: tail.hash };
    record.hash = ledgerRecordHash(record);
    records.push(record); tail = { seq: record.seq, hash: record.hash };
  }
  // Validate the whole bank with the new records before anything is written: a bad confirmation must never reach the file.
  applyQaLedger(loaded.base, loaded.knowledgeText, [...loaded.records, ...records]);
  const old = existsSync(loaded.ledgerPath) ? readFileSync(loaded.ledgerPath, "utf8") : "";
  const temporary = `${loaded.ledgerPath}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${old}${old && !old.endsWith("\n") ? "\n" : ""}${records.map(record => `${JSON.stringify(record)}\n`).join("")}`, "utf8");
  renameSync(temporary, loaded.ledgerPath);
  return records;
}
const appendLedger = (loaded, make) => appendLedgerRecords(loaded, [make])[0];
function answerEntry(id, existing, answer, reviewOn, ledgerId, quote) {
  return { id, origin: "user_confirmed", status: "ready", category: answer.category, questions: existing.questions, conditions: answer.conditions,
    ...(answer.countries?.length ? { countries: answer.countries } : {}), shortAnswer: answer.value, longAnswer: answer.longAnswer,
    ...(reviewOn ? { reviewOn } : {}), ...(answer.factKind === "sensitive" ? { sensitive: true } : {}),
    ...(existing.confirmedAliases?.length ? { confirmedAliases: existing.confirmedAliases } : {}),
    ...(existing.confirmationQuestion ? { confirmationQuestion: existing.confirmationQuestion } : {}),
    sources: [{ section: "用户确认", quote, ledgerId }], ledgerId };
}
const slug = question => questionKey(question).split(" ").slice(0, 6).join("_").replace(/[^a-z0-9_]/g, "").replace(/^_+|_+$/g, "") || "answer";
/** The review date a confirmed answer carries: the user's own, else the fact kind's default; facts that change must have one. */
function resolveReviewOn(factKind, requested, today) {
  const days = QA_FACT_KINDS[factKind].days;
  const reviewOn = requested || (days ? qaReviewDate(factKind, today) : null);
  if (days && !reviewOn) throw new Error("会变化的事实必须设置复核日期。");
  if (reviewOn && (!/^\d{4}-\d{2}-\d{2}$/.test(reviewOn) || reviewOn <= today)) throw new Error("复核日期必须是今天之后的 YYYY-MM-DD。");
  return reviewOn;
}
const freshEntryId = (bank, question) => {
  const taken = new Set(bank.entries.map(entry => entry.id));
  let id = `confirmed_${slug(question)}`; let n = 1;
  while (taken.has(id)) id = `confirmed_${slug(question)}_${++n}`;
  return id;
};

/**
 * Applies the user's decision on one proposal. Everything the user can edit is validated again here: the page is only a
 * form, and the proposal must still be exactly what the worker saved (its hash) and not yet decided.
 */
export function decideQaProposal(root, body) {
  const { queueId, itemId, proposalId, sha256, decision } = body ?? {};
  const queue = applicationQueues(root).find(row => row.id === queueId);
  const item = queue?.items.find(row => row.id === itemId);
  if (!item || !/^[\w-]+$/.test(String(proposalId))) throw new Error("找不到这条提议，请刷新。");
  const workDir = workDirOf(root, queue, item);
  const proposal = readApplicationJson(join(workDir, QA_PROPOSALS))?.proposals?.find(row => row.id === proposalId);
  if (!proposal || proposal.doNotSave || proposal.sha256 !== sha256 || qaProposalHash(proposal) !== proposal.sha256) throw new Error("提议已变化或不存在，请刷新后重新确认。");
  const decisionsPath = join(workDir, QA_DECISIONS);
  const decisions = readApplicationJson(decisionsPath)?.decisions ?? [];
  if (decisions.some(row => row.proposalId === proposalId)) throw new Error("这条提议已经处理过了。");
  const record = (extra) => writeApplicationJson(decisionsPath, { version: 1, decisions: [...decisions, { proposalId, at: now(), ...extra }] });
  if (decision === "dismiss") { record({ decision: "dismissed" }); return { decision: "dismissed" }; }
  if (!["create", "supersede", "alias"].includes(decision)) throw new Error("未知的决定。");

  const loaded = loadBank(root);
  const edits = body.edits && typeof body.edits === "object" ? body.edits : {};
  // Left out (or null) keeps the worker's regions; an empty list means the answer applies everywhere.
  if (edits.countries != null && !Array.isArray(edits.countries)) throw new Error("适用地区必须是两位地区码列表，例如 [\"US\"]；留空表示不限。");
  const answer = normalizeQaProposal({ ...proposal, value: edits.value ?? proposal.value, longAnswer: edits.longAnswer || edits.value || proposal.longAnswer,
    category: edits.category ?? proposal.category, conditions: edits.conditions ?? proposal.conditions,
    countries: edits.countries == null ? proposal.countries : edits.countries.length ? edits.countries : undefined,
    factKind: edits.factKind ?? proposal.factKind, doNotSave: undefined });
  const today = applicationQaDate();
  const reviewOn = resolveReviewOn(answer.factKind, edits.reviewOn, today);
  const reply = { quote: proposal.replyQuote, queueId, itemId, jobKey: item.key, company: item.company, title: item.title };
  const proposalRef = { id: proposal.id, sha256: proposal.sha256 };
  const key = questionKey(proposal.question);
  const owner = loaded.bank.entries.find(entry => entry.questions.some(question => questionKey(question) === key));
  let written;
  if (decision === "alias") {
    const target = loaded.bank.entries.find(entry => entry.id === body.entryId);
    if (!target || effectiveStatus(target, today) !== "ready" || !same(target.shortAnswer, answer.value)) throw new Error("只有答案相同且当前可用的条目才能加入新问法；答案不同请选择替换。");
    if (owner) throw new Error(`这个问法已经属于条目 ${owner.id}。`);
    written = appendLedger(loaded, () => ({ action: "alias", entryId: target.id, question: proposal.question, reply, proposal: proposalRef }));
  } else if (decision === "supersede") {
    const target = loaded.bank.entries.find(entry => entry.id === body.entryId);
    if (!target) throw new Error("要替换的条目不存在。");
    if (owner && owner.id !== target.id) throw new Error(`这个问法已经属于另一个条目 ${owner.id}。`);
    const questions = owner ? target.questions : [...target.questions, proposal.question];
    written = appendLedger(loaded, id => ({ action: "supersede", entry: answerEntry(target.id, { ...target, questions }, answer, reviewOn, id, proposal.replyQuote), reply, proposal: proposalRef }));
  } else {
    if (owner) throw new Error(`问答库里已有这个问法（条目 ${owner.id}）；请选择替换或加入已有条目。`);
    const id = freshEntryId(loaded.bank, proposal.question);
    written = appendLedger(loaded, ledgerId => ({ action: "create", entry: answerEntry(id, { questions: [proposal.question] }, answer, reviewOn, ledgerId, proposal.replyQuote), reply, proposal: proposalRef }));
  }
  record({ decision: "confirmed", action: written.action, entryId: written.entryId ?? written.entry.id, ledgerId: written.id });
  return { decision: "confirmed", action: written.action, entryId: written.entryId ?? written.entry.id, ledgerId: written.id };
}

const MANUAL_QUOTE = "用户在界面手动添加。";
const MANUAL_CONDITION = "Added by the user by hand; use only when the form question and options match this wording.";

/** What the bank already holds for a question the user is typing, so the form can say what saving it would replace. */
export function matchQaQuestion(root, question) {
  const text = String(question ?? "").trim();
  if (!text) return { usable: true, exact: null, related: [] };
  let loaded;
  try { loaded = loadBank(root); } catch (error) { return { usable: false, reason: error.message, exact: null, related: [] }; }
  const rows = relatedEntries(loaded.bank, { question: text, value: "" });
  const exact = rows.find(row => row.match === "exact") ?? null;
  return { usable: true, exact, related: exact ? [] : rows };
}

/**
 * Adds a question and answer the user typed into the page. The click is the confirmation, so there is no proposal; the ledger
 * record says the user added it by hand. A question the bank already owns is only replaced when the page names that entry.
 */
export function addManualQaEntry(root, body) {
  const input = body ?? {};
  const str = value => (typeof value === "string" ? value.trim() : "");
  const question = str(input.question), value = str(input.value), longAnswer = str(input.longAnswer) || value;
  if (!question) throw new Error("请填写问题。");
  if (!value) throw new Error("请填写答案。");
  const factKind = input.factKind ?? "stable";
  if (!Object.hasOwn(QA_FACT_KINDS, factKind)) throw new Error("事实类型无效。");
  if (factKind === "job_specific") throw new Error("职位专属的回答不入问答库。");
  const unsafe = qaUnsafeReason(question, value, longAnswer);
  if (unsafe) throw new Error(`${unsafe}不能保存到问答库。`);
  const conditions = (Array.isArray(input.conditions) ? input.conditions : []).map(str).filter(Boolean);
  const countries = (Array.isArray(input.countries) ? input.countries : []).map(code => str(code).toUpperCase()).filter(Boolean);
  const answer = normalizeQaProposal({ question, value, longAnswer, category: str(input.category) || "other", factKind,
    conditions: conditions.length ? conditions : [MANUAL_CONDITION], countries: countries.length ? countries : undefined,
    replyQuote: MANUAL_QUOTE, matchedEntryId: null });
  const loaded = loadBank(root);
  const reviewOn = resolveReviewOn(factKind, str(input.reviewOn) || null, applicationQaDate());
  const key = questionKey(question);
  const owner = loaded.bank.entries.find(entry => entry.questions.some(existing => questionKey(existing) === key));
  const reply = { quote: MANUAL_QUOTE, queueId: null, itemId: null, jobKey: null, company: null, title: null, manual: true };
  let written;
  if (owner) {
    if (input.replaceEntryId !== owner.id) throw new Error(`问答库里已有这个问法（条目 ${owner.id}）；确认替换它的答案后才能保存。`);
    written = appendLedger(loaded, id => ({ action: "supersede", entry: answerEntry(owner.id, owner, answer, reviewOn, id, MANUAL_QUOTE), reply, proposal: null }));
  } else {
    if (input.replaceEntryId) throw new Error("要替换的条目已不存在或问法已变化，请重新核对。");
    const id = freshEntryId(loaded.bank, question);
    written = appendLedger(loaded, ledgerId => ({ action: "create", entry: answerEntry(id, { questions: [question] }, answer, reviewOn, ledgerId, MANUAL_QUOTE), reply, proposal: null }));
  }
  return { action: written.action, entryId: written.entryId ?? written.entry.id, ledgerId: written.id };
}

/** Stops a confirmed answer from being used (it is asked again) without rewriting history: its review date becomes today. */
export function expireConfirmedAnswer(root, entryId) {
  const loaded = loadBank(root);
  const entry = loaded.bank.entries.find(row => row.id === entryId && row.origin === "user_confirmed");
  if (!entry) throw new Error("没有这条已确认的答案。");
  const today = applicationQaDate();
  const record = appendLedger(loaded, id => ({ action: "supersede", entry: { ...structuredClone(entry), reviewOn: today, ledgerId: id,
    sources: [{ section: "用户确认", quote: "用户在界面停用此答案。", ledgerId: id }] },
  reply: { quote: "用户在界面停用此答案。", queueId: null, itemId: null, jobKey: null, company: null, title: null }, proposal: null }));
  return { entryId, ledgerId: record.id };
}

/**
 * Removes a confirmed answer from the bank for good (the ledger keeps every earlier record, so history stays intact).
 * With moveToId its wordings first become wordings of that entry, so forms asking them are still answered; that entry must
 * hold the same answer and be usable now, the same rule as adding a wording from a proposal. Without it the wordings go.
 */
export function retireConfirmedAnswer(root, entryId, moveToId = null) {
  const loaded = loadBank(root);
  const entry = loaded.bank.entries.find(row => row.id === entryId && row.origin === "user_confirmed");
  if (!entry) throw new Error("没有这条已确认的答案。");
  const target = moveToId == null ? null : loaded.bank.entries.find(row => row.id === moveToId);
  if (moveToId != null && (!target || target.id === entry.id || effectiveStatus(target, applicationQaDate()) !== "ready" || !same(target.shortAnswer, entry.shortAnswer))) {
    throw new Error("只有答案相同且当前可用的另一个条目才能接收这些问法。");
  }
  const quote = target ? `用户清除了重复的条目 ${entry.id}，它的问法并入此条目。` : "用户清除了这条已停用的答案。";
  const reply = { quote, queueId: null, itemId: null, jobKey: null, company: null, title: null };
  const written = appendLedgerRecords(loaded, [
    () => ({ action: "retire", entryId: entry.id, reply: { ...reply, quote: "用户清除了这条已停用的答案。" }, proposal: null }),
    ...(target ? entry.questions.map(question => () => ({ action: "alias", entryId: target.id, question, reply, proposal: null })) : []),
  ]);
  return { entryId: entry.id, movedTo: target?.id ?? null, moved: target ? entry.questions : [], ledgerIds: written.map(record => record.id) };
}
