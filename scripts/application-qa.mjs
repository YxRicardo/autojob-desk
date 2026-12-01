// Searchable application answers. This module reads local data only; it never fills a form (the maintenance command
// `rebind` is the one exception: it rewrites the root bank's section hashes when a person runs it).
// The effective bank is application_qa.json (derived from the knowledge base) plus the answers the user confirmed in the
// UI, kept in the append-only hash-chained application_qa_ledger.jsonl. Writing the ledger is application-qa-confirm.mjs,
// which only the UI server runs after the user's click. A schemaVersion 2 bank records the hash of every knowledge-base
// section: when a section changes, only the entries citing it lose their answers. Version 1 binds the whole file.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applicationProfile } from "./profile-materials.mjs";

export const APPLICATION_QA = "application_qa.json";
export const APPLICATION_QA_LEDGER = "application_qa_ledger.jsonl";
export const LEDGER_GENESIS = "genesis";
const sha256 = value => createHash("sha256").update(value).digest("hex");
const normalize = text => String(text).normalize("NFKC").replace(/\s+/g, " ").trim();
export const questionKey = text => normalize(text).toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const nonempty = value => typeof value === "string" && value.trim().length > 0;
const authenticationQuestion = /\b(password|passcode|one[- ]time|otp|captcha|2fa|verification code)\b/i;
// Government and financial identifiers never enter the bank, only the user's own form fields.
const restrictedIdentifier = /\b(social security|ssn|passport (?:number|no)|licen[cs]e (?:number|no)|national id|tax id|bank account|account number|routing number|card number|cvv|iban|swift (?:code|bic)|api key|secret key|access token)\b|\b\d{3}-\d{2}-\d{4}\b|(?:\d[ -]?){13,19}/i;
/** What kind of text may never enter the bank (authentication prompts, government and financial identifiers), or null. */
export function qaUnsafeReason(...fields) {
  for (const field of fields) {
    if (authenticationQuestion.test(field)) return "认证信息（密码、验证码等）";
    if (restrictedIdentifier.test(field)) return "证件、金融账号等标识信息";
  }
  return null;
}
export function applicationQaDate() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date()).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// ---- Confirmed-answer ledger -------------------------------------------------------------------------------------
/** How long a confirmed answer stays usable before it must be confirmed again. Stable facts do not expire. */
export const QA_FACT_KINDS = {
  stable: { label: "稳定事实", days: null }, work_authorization: { label: "工作授权", days: 30 },
  compensation: { label: "薪资", days: 90 }, availability: { label: "可入职时间", days: 90 },
  sensitive: { label: "敏感信息（EEO 等）", days: null }, job_specific: { label: "职位专属", days: null },
};
export function qaReviewDate(factKind, today = applicationQaDate()) {
  const days = QA_FACT_KINDS[factKind]?.days;
  if (!days) return null;
  const date = new Date(`${today}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export const ledgerRecordHash = ({ hash, ...record }) => sha256(canonicalJson(record));
// retire removes a confirmed entry from the effective bank; the ledger keeps every earlier record of it.
const LEDGER_ACTIONS = new Set(["create", "supersede", "alias", "retire"]);
const ledgerShapeOk = record => record.action === "alias" ? nonempty(record.entryId) && nonempty(record.question)
  : record.action === "retire" ? nonempty(record.entryId) : nonempty(record.entry?.id);
/**
 * Verifies a ledger (or an overlay continuing it): contiguous seq, each record pointing at the hash of the one before,
 * and every hash recomputed. Any edit, deletion or reordering of a line is reported.
 */
export function parseQaLedger(text, prev = LEDGER_GENESIS, seq = 1) {
  const records = [];
  for (const [index, line] of text.replace(/^﻿/, "").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { throw new Error(`问答账本第 ${index + 1} 行不是有效 JSON。`); }
    if (record?.v !== 1 || !nonempty(record.id) || !LEDGER_ACTIONS.has(record.action) || !nonempty(record.at)
      || !nonempty(record.reply?.quote) || record.seq !== seq || record.prev !== prev || record.hash !== ledgerRecordHash(record)
      || !ledgerShapeOk(record)) {
      throw new Error(`问答账本第 ${index + 1} 行无效或已被改动：账本只能由界面确认追加，不能手工修改。`);
    }
    records.push(record); prev = record.hash; seq++;
  }
  return records;
}
export function readQaLedgerFile(path) { return existsSync(path) ? parseQaLedger(readFileSync(path, "utf8")) : []; }
export const ledgerTail = records => ({ hash: records.at(-1)?.hash ?? LEDGER_GENESIS, seq: records.at(-1)?.seq ?? 0 });
/** The bank entries with the confirmed answers applied in order; later confirmations win. */
export function materializeApplicationQa(entries, records) {
  const merged = structuredClone(entries);
  for (const record of records) {
    if (record.action === "alias") {
      const target = merged.find(entry => entry.id === record.entryId);
      if (!target) throw new Error(`账本记录 ${record.id} 指向不存在的条目：${record.entryId}`);
      target.questions.push(record.question);
      target.confirmedAliases = [...(target.confirmedAliases ?? []), { question: record.question, ledgerId: record.id }];
      continue;
    }
    if (record.action === "retire") {
      const index = merged.findIndex(entry => entry.id === record.entryId);
      if (index < 0 || merged[index].origin !== "user_confirmed") throw new Error(`账本记录 ${record.id} 只能移除已确认的条目：${record.entryId}`);
      merged.splice(index, 1);
      continue;
    }
    const index = merged.findIndex(entry => entry.id === record.entry.id);
    if ((record.action === "create") === (index >= 0)) throw new Error(`账本记录 ${record.id} 的操作与条目现状不符：${record.entry.id}`);
    if (index >= 0) merged[index] = structuredClone(record.entry); else merged.push(structuredClone(record.entry));
  }
  return merged;
}

// ---- Proposals from application workers --------------------------------------------------------------------------
const text = (value, max) => nonempty(value) && value.trim().length <= max;
/** A worker's proposal to remember an answer the user supplied; nothing reaches the bank until the user confirms it in the UI. */
export function normalizeQaProposal(raw) {
  if (!raw || typeof raw !== "object" || !text(raw.question, 1000) || !text(raw.replyQuote, 2000)) {
    throw new Error("提议需要 question（表单问题原文）和 replyQuote（用户的原话）。");
  }
  if (!Object.hasOwn(QA_FACT_KINDS, raw.factKind)) throw new Error(`factKind 必须是：${Object.keys(QA_FACT_KINDS).join(" / ")}`);
  const question = raw.question.trim();
  const matchedEntryId = nonempty(raw.matchedEntryId) ? raw.matchedEntryId.trim() : null;
  if (raw.doNotSave !== undefined) {
    // The reply and value of an answer that is not kept are not written down at all.
    if (!text(raw.doNotSave, 500)) throw new Error("doNotSave 需要一句不保存的理由。");
    return { question, factKind: raw.factKind, matchedEntryId, doNotSave: raw.doNotSave.trim() };
  }
  if (raw.factKind === "job_specific") throw new Error("职位专属的回答不入问答库：请改用 doNotSave 并写明理由。");
  if (!text(raw.value, 4000) || (raw.longAnswer !== undefined && !text(raw.longAnswer, 8000))
    || !text(raw.category, 80) || !Array.isArray(raw.conditions) || !raw.conditions.length || !raw.conditions.every(c => text(c, 500))) {
    throw new Error("提议需要 value、category 和至少一条 conditions（适用条件）；longAnswer 可选。");
  }
  if (raw.countries !== undefined && (!Array.isArray(raw.countries) || !raw.countries.length || !raw.countries.every(c => /^[A-Z]{2}$/.test(c)))) {
    throw new Error("countries 必须是两位大写地区码列表，例如 [\"US\"]。");
  }
  const unsafe = qaUnsafeReason(question, raw.value, raw.longAnswer ?? "", raw.replyQuote);
  if (unsafe) throw new Error(`${unsafe}不能提议入库：请改用 doNotSave。`);
  return { question, fieldType: nonempty(raw.fieldType) ? raw.fieldType.trim().slice(0, 40) : "text",
    options: Array.isArray(raw.options) ? raw.options.filter(o => text(o, 200)).slice(0, 50) : undefined,
    value: raw.value.trim(), longAnswer: raw.longAnswer?.trim() || raw.value.trim(), replyQuote: raw.replyQuote.trim(),
    factKind: raw.factKind, category: raw.category.trim(), conditions: raw.conditions.map(c => c.trim()),
    countries: raw.countries, matchedEntryId };
}
export const qaProposalHash = ({ sha256: _ignored, ...proposal }) => sha256(canonicalJson(proposal));

// ---- Knowledge-base sections -------------------------------------------------------------------------------------
const HEADING = /^(#{1,6})\s+\S/;
const SHA = /^[a-f0-9]{64}$/;
/**
 * Each heading line of the knowledge base mapped to its text: the heading itself up to the next heading of the same or a
 * higher level, so a "##" section includes its "###" subsections. A heading that appears twice maps to null.
 */
export function knowledgeSections(knowledgeText) {
  const lines = String(knowledgeText).replace(/^﻿/, "").split(/\r?\n/);
  const heads = lines.flatMap((line, index) => { const match = HEADING.exec(line); return match ? [{ heading: line.trim(), level: match[1].length, index }] : []; });
  const sections = new Map();
  heads.forEach((head, i) => {
    const end = heads.slice(i + 1).find(next => next.level <= head.level)?.index ?? lines.length;
    sections.set(head.heading, sections.has(head.heading) ? null : lines.slice(head.index, end).join("\n"));
  });
  return sections;
}
/** Whitespace-only edits do not change a section's hash, the same way quotes are matched. */
export const sectionDigest = text => sha256(normalize(text));
/** Recorded sections whose text changed, disappeared or became ambiguous since the bank was bound to them. */
function staleSectionsOf(bank, sections) {
  if (bank.schemaVersion !== 2) return new Set();
  return new Set(Object.entries(bank.source.sections).filter(([heading, digest]) => {
    const text = sections.get(heading);
    return text == null || sectionDigest(text) !== digest;
  }).map(([heading]) => heading));
}

// ---- Bank validation ---------------------------------------------------------------------------------------------
/**
 * options.allowConfirmed accepts user-confirmed entries and aliases; options.records (the verified ledger records) lets
 * their evidence be checked. The file application_qa.json itself is always validated without either, so a hand-edited
 * bank can never pretend to carry the user's confirmation. In a version 2 bank every cited section must have a recorded
 * hash, and each quote must lie inside its section; quotes in a changed section are checked again once it is re-bound.
 */
export function validateApplicationQa(bank, knowledgeText, options = {}) {
  const v2 = bank?.schemaVersion === 2;
  const sectionMap = bank?.source?.sections;
  if (![1, 2].includes(bank?.schemaVersion) || !Array.isArray(bank.entries) || !bank.entries.length
    || !nonempty(bank.updatedAt) || !nonempty(bank.source?.file)
    || (v2 ? !sectionMap || typeof sectionMap !== "object" || Array.isArray(sectionMap) || !Object.keys(sectionMap).length
      || !Object.values(sectionMap).every(digest => SHA.test(digest)) : !SHA.test(bank.source?.sha256 ?? ""))) {
    throw new Error("问答库需要 schemaVersion（1 或 2）、资料来源哈希（2 版为各章节哈希 source.sections）、更新时间和非空 entries。");
  }
  const sections = v2 ? knowledgeSections(knowledgeText) : null;
  const stale = v2 ? staleSectionsOf(bank, sections) : new Set();
  const byLedgerId = new Map((options.records ?? []).map(record => [record.id, record]));
  const ids = new Set(); const aliases = new Set();
  for (const entry of bank.entries) {
    const confirmed = entry.origin === "user_confirmed";
    if ((entry.origin !== undefined && !(options.allowConfirmed && confirmed))
      || (entry.confirmedAliases !== undefined && !options.allowConfirmed)) {
      throw new Error(`问答库文件不能包含用户确认来源的条目：${entry.id ?? "unknown"}`);
    }
    if (!/^[a-z][a-z0-9_]*$/.test(entry.id ?? "") || ids.has(entry.id)
      || !["ready", "adapt", "needs_confirmation"].includes(entry.status)
      || !nonempty(entry.category) || !Array.isArray(entry.questions) || !entry.questions.length
      || !entry.questions.every(nonempty) || !Array.isArray(entry.conditions) || !entry.conditions.length
      || !entry.conditions.every(nonempty) || !Array.isArray(entry.sources) || !entry.sources.length) {
      throw new Error(`问答条目结构不完整或标识重复：${entry.id ?? "unknown"}`);
    }
    ids.add(entry.id);
    for (const question of entry.questions) {
      if (authenticationQuestion.test(question)) throw new Error(`认证信息不能进入申请问答库：${entry.id}`);
      const key = questionKey(question);
      if (!key || aliases.has(key)) throw new Error(`问题别名重复：${entry.id}`);
      aliases.add(key);
    }
    if (confirmed) {
      const record = byLedgerId.get(entry.ledgerId);
      if (entry.status !== "ready" || !record || record.action === "alias" || record.entry.id !== entry.id
        || !entry.sources.every(source => nonempty(source.ledgerId) && nonempty(source.quote))
        || !entry.sources.some(source => source.ledgerId === entry.ledgerId && source.quote === record.reply.quote)) {
        throw new Error(`用户确认条目缺少账本证据：${entry.id}`);
      }
    } else {
      for (const source of entry.sources) {
        if (!nonempty(source.section) || !nonempty(source.quote)) throw new Error(`条目缺少可定位的资料库证据：${entry.id}`);
        if (v2) {
          if (!Object.hasOwn(sectionMap, source.section)) throw new Error(`条目引用的章节没有登记哈希：${entry.id}（${source.section}）`);
          if (stale.has(source.section)) continue;
          if (!normalize(sections.get(source.section)).includes(normalize(source.quote))) throw new Error(`条目缺少可定位的资料库证据：${entry.id}`);
        } else if (!normalize(knowledgeText).includes(normalize(source.quote)) || !knowledgeText.includes(source.section)) {
          throw new Error(`条目缺少可定位的资料库证据：${entry.id}`);
        }
      }
    }
    for (const alias of entry.confirmedAliases ?? []) {
      const record = byLedgerId.get(alias?.ledgerId);
      if (record?.action !== "alias" || record.entryId !== entry.id || record.question !== alias.question || !entry.questions.includes(alias.question)) {
        throw new Error(`用户确认的问法别名缺少账本证据：${entry.id}`);
      }
    }
    if (entry.status === "ready" && (!nonempty(entry.shortAnswer) || !nonempty(entry.longAnswer))) {
      throw new Error(`可直接使用的条目必须有长短答案：${entry.id}`);
    }
    if (entry.status === "adapt" && !nonempty(entry.draftingInstructions)) throw new Error(`按职位调整的条目必须有生成规则：${entry.id}`);
    if (entry.status === "needs_confirmation" && (entry.shortAnswer != null || entry.longAnswer != null || entry.value != null)) {
      throw new Error(`待确认条目不能包含可自动填入的答案：${entry.id}`);
    }
    if (entry.reviewOn && !/^\d{4}-\d{2}-\d{2}$/.test(entry.reviewOn)) throw new Error(`复核日期格式错误：${entry.id}`);
    if (entry.countries && (!Array.isArray(entry.countries) || !entry.countries.length || !entry.countries.every(c => /^[A-Z]{2}$/.test(c)))) {
      throw new Error(`地区条件无效：${entry.id}`);
    }
  }
  return bank;
}
/** extra.ledgerPath is the confirmed-answer ledger, extra.overlayPath the confirmations made after a queue froze its copy. */
export function readApplicationQa(path, knowledgeBasePath, extra = {}) {
  const bytes = readFileSync(path);
  const knowledge = readFileSync(knowledgeBasePath);
  const bank = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  if (bank.source?.file !== basename(knowledgeBasePath) || (bank.schemaVersion !== 2 && bank.source?.sha256 !== sha256(knowledge))) {
    throw new Error("问答库对应的资料库版本已变化；请依据当前资料核对并更新问答库。");
  }
  const knowledgeText = knowledge.toString("utf8").replace(/^﻿/, "");
  validateApplicationQa(bank, knowledgeText);
  const records = extra.ledgerPath ? readQaLedgerFile(extra.ledgerPath) : [];
  if (extra.overlayPath && existsSync(extra.overlayPath)) {
    const tail = ledgerTail(records);
    records.push(...parseQaLedger(readFileSync(extra.overlayPath, "utf8"), tail.hash, tail.seq + 1));
  }
  return applyQaLedger(bindApplicationQa(bank, knowledgeText), knowledgeText, records);
}
/**
 * The bank with every entry that cites a changed section turned into needs_confirmation: its answers are removed, and
 * staleSections names the sections, staleFrom the status it had. Answers the user confirmed later replace such an entry.
 */
export function bindApplicationQa(bank, knowledgeText) {
  const stale = staleSectionsOf(bank, knowledgeSections(knowledgeText));
  if (!stale.size) return bank;
  return { ...bank, entries: bank.entries.map(entry => {
    const changed = [...new Set(entry.sources.map(source => source.section).filter(section => stale.has(section)))];
    if (entry.origin === "user_confirmed" || !changed.length) return entry;
    const { shortAnswer, longAnswer, value, ...rest } = entry;
    return { ...rest, status: "needs_confirmation", staleFrom: entry.status, staleSections: changed };
  }) };
}
/** The bank with the verified ledger records applied and re-validated; used before a confirmation is written, too. */
export function applyQaLedger(bank, knowledgeText, records) {
  if (!records.length) return bank;
  return validateApplicationQa({ ...bank, entries: materializeApplicationQa(bank.entries, records) }, knowledgeText, { allowConfirmed: true, records });
}
export function effectiveStatus(entry, asOf) {
  return entry.reviewOn && asOf >= entry.reviewOn ? "needs_confirmation" : entry.status;
}
export function applicationQaInfo(root, knowledgeBasePath) {
  const path = join(root, APPLICATION_QA);
  if (!existsSync(path)) return { available: false, usable: false, name: APPLICATION_QA, reason: "未配置问答库，按知识库和用户补充回答。" };
  const bytes = readFileSync(path);
  const ledgerPath = join(root, APPLICATION_QA_LEDGER);
  const info = { available: true, name: APPLICATION_QA, sha256: sha256(bytes), updatedAt: statSync(path).mtime.toISOString(),
    ledgerSha256: existsSync(ledgerPath) ? sha256(readFileSync(ledgerPath)) : null };
  try {
    const bank = readApplicationQa(path, knowledgeBasePath, { ledgerPath });
    const counts = { ready: 0, adapt: 0, needs_confirmation: 0 };
    bank.entries.forEach(entry => counts[effectiveStatus(entry, applicationQaDate())]++);
    const staleEntries = bank.entries.filter(entry => entry.staleSections);
    return { ...info, usable: true, total: bank.entries.length, counts, confirmed: bank.entries.filter(entry => entry.origin === "user_confirmed").length,
      stale: staleEntries.length, staleSections: [...new Set(staleEntries.flatMap(entry => entry.staleSections))] };
  } catch (error) { return { ...info, usable: false, reason: error.message }; }
}
/** What an agent needs to judge by meaning whether an entry asks the same thing as a form question worded differently. */
const entryBrief = (entry, asOf) => {
  const status = effectiveStatus(entry, asOf);
  return { id: entry.id, category: entry.category, status, questions: entry.questions.slice(0, 6), shortAnswer: status === "needs_confirmation" ? null : entry.shortAnswer ?? null,
    ...(entry.countries ? { countries: entry.countries } : {}), ...(entry.sensitive ? { sensitive: true } : {}) };
};
export function lookupApplicationQa(bank, query, asOf = applicationQaDate()) {
  if (!query || !nonempty(query.question) || (query.country && !/^[A-Z]{2}$/.test(query.country))
    || (query.category !== undefined && !nonempty(query.category))) {
    throw new Error("查询需要 question 字符串；country 可选，使用 US 等两位地区码；category 可选，使用 categories 里列出的类别名。");
  }
  // Authentication prompts have no place in a resume/application answer bank.
  if (authenticationQuestion.test(query.question)) {
    return { match: "excluded", canUseDirectly: false, candidates: [], reason: "认证信息由用户在浏览器处理，不保存到问答库。" };
  }
  const key = questionKey(query.question);
  const exact = bank.entries.filter(entry => entry.questions.some(q => questionKey(q) === key));
  const stop = new Set(["a", "an", "the", "i", "you", "your", "my", "is", "are", "do", "does", "have", "has", "what", "which", "please", "of", "to", "in", "for", "and", "or", "will", "would", "can"]);
  const words = text => new Set(questionKey(text).split(" ").filter(w => w.length > 2 && !stop.has(w)));
  const terms = words(query.question);
  const related = () => bank.entries.map(entry => ({ entry, overlap: Math.max(...entry.questions.map(q => [...words(q)].filter(w => terms.has(w)).length)) }))
    .filter(row => row.overlap >= 2).sort((a, b) => b.overlap - a.overlap).slice(0, 5).map(row => row.entry);
  const matches = exact.length ? exact : related();
  const match = exact.length ? "exact" : matches.length ? "related" : "none";
  const candidates = matches.map(entry => {
    const status = effectiveStatus(entry, asOf);
    const regionMatches = !entry.countries || entry.countries.includes(query.country);
    const usable = match === "exact" && status === "ready" && regionMatches;
    return { ...entry, status, regionMatches, canUseDirectly: usable, requiresContextReview: true,
      shortAnswer: status === "needs_confirmation" ? null : entry.shortAnswer,
      longAnswer: status === "needs_confirmation" ? null : entry.longAnswer,
      value: status === "needs_confirmation" ? null : entry.value ?? null };
  });
  const staleNote = candidates.some(entry => entry.staleSections)
    ? " 带 staleSections 的条目所引用的知识库章节已变化，旧答案已停用：按当前知识库原文回答（来源记为 knowledge_base），原文没有明确依据时询问用户。" : "";
  const result = { match, canUseDirectly: candidates.length === 1 && candidates[0].canUseDirectly, candidates,
    reason: (match === "none" ? "没有匹配条目，请查阅当前资料；缺失的必填事实需要询问用户。" : "使用前核对实际问题、地区、条件和选项；相似匹配仅用于定位资料。") + staleNote };
  if (match === "exact") return result;
  // The same fact is often worded differently from one form to the next; words alone cannot tell, so show the agent the
  // category's entries (or the categories to ask for) and let it judge by meaning.
  if (nonempty(query.category)) {
    const category = query.category.trim().toLowerCase();
    // Answers saved as sensitive carry whatever category the proposing agent invented (eeo, self_identification…): all are EEO.
    result.categoryEntries = bank.entries.filter(entry => entry.category.toLowerCase() === category || (category === "eeo" && entry.sensitive === true))
      .slice(0, 30).map(entry => entryBrief(entry, asOf));
    result.reason += " categoryEntries 是该类别的条目：只有问的确实是同一件事、选项也对得上时才能参考，并在提议时把条目 id 写进 matchedEntryId。";
  } else {
    result.categories = bank.entries.reduce((counts, entry) => ({ ...counts, [entry.category]: (counts[entry.category] ?? 0) + 1 }), {});
    result.reason += " 问法不同不代表事实不同：若这是常见的标准问题，把同一个查询加上 category 再查一次（categories 列出了类别），按含义判断同类条目里有没有问同一件事的。";
  }
  return result;
}

// ---- Maintenance -------------------------------------------------------------------------------------------------
/**
 * How the knowledge base differs from a version 2 bank file: changed (or missing) sections with the bank entries citing
 * them, and headings the bank has no hash for yet.
 */
export function sectionReport(bank, knowledgeText) {
  if (bank.schemaVersion !== 2) return null;
  const sections = knowledgeSections(knowledgeText);
  const citing = section => bank.entries.filter(entry => entry.sources.some(source => source.section === section)).map(entry => entry.id);
  return {
    changed: [...staleSectionsOf(bank, sections)].map(section => ({ section, missing: sections.get(section) == null, entries: citing(section) })),
    unbound: [...sections.keys()].filter(heading => !Object.hasOwn(bank.source.sections, heading)),
  };
}
/**
 * Records the current hash of the named sections after a person checked the entries citing them against the new text;
 * sections no entry cites are refreshed too, since they decide no answer. A version 1 bank whose whole-file hash still
 * matches is upgraded to version 2 with every section bound. Nothing is written unless the result validates.
 */
export function rebindApplicationQa(bankPath, knowledgeBasePath, headings = []) {
  const bank = JSON.parse(readFileSync(bankPath, "utf8").replace(/^﻿/, ""));
  const knowledge = readFileSync(knowledgeBasePath);
  const knowledgeText = knowledge.toString("utf8").replace(/^﻿/, "");
  const sections = knowledgeSections(knowledgeText);
  if (bank.source?.file !== basename(knowledgeBasePath)) throw new Error("问答库登记的知识库文件名与当前知识库不一致。");
  let next;
  if (bank.schemaVersion === 1) {
    if (bank.source.sha256 !== sha256(knowledge)) throw new Error("1 版问答库与当前知识库不一致：请先按原文核对条目，再升级。");
    const { sha256: _whole, ...source } = bank.source;
    next = { ...bank, schemaVersion: 2, source: { ...source, sections: {} } };
    for (const [heading, text] of sections) if (text != null) next.source.sections[heading] = sectionDigest(text);
  } else if (bank.schemaVersion === 2) {
    const cited = new Set(bank.entries.flatMap(entry => (entry.sources ?? []).map(source => source.section)));
    for (const heading of headings) {
      if (!cited.has(heading)) throw new Error(`没有条目引用这个章节，无需指定：${heading}`);
      if (sections.get(heading) == null) throw new Error(`知识库里找不到这个章节或标题重复：${heading}。请改条目的 sources 指向现有章节。`);
    }
    const map = {};
    // A cited section keeps its old hash (and stays stale) until it is named; uncited ones always follow the text.
    for (const heading of cited) if (Object.hasOwn(bank.source.sections, heading) && !headings.includes(heading)) map[heading] = bank.source.sections[heading];
    for (const [heading, text] of sections) if (text != null && !Object.hasOwn(map, heading)) map[heading] = sectionDigest(text);
    next = { ...bank, source: { ...bank.source, sections: map } };
  } else throw new Error("未知的问答库版本。");
  next.updatedAt = applicationQaDate();
  validateApplicationQa(next, knowledgeText);
  const temporary = `${bankPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temporary, bankPath);
  return { schemaVersion: next.schemaVersion, rebound: bank.schemaVersion === 1 ? "all" : headings, ...sectionReport(next, knowledgeText) };
}

// Maintenance commands; only rebind writes (the root bank). Application workers use the token-scoped answer command instead.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const command = process.argv[2] ?? "validate";
    const bankPath = join(root, APPLICATION_QA), { knowledgeBasePath: knowledgePath } = applicationProfile(root);
    const effective = () => readApplicationQa(bankPath, knowledgePath, { ledgerPath: join(root, APPLICATION_QA_LEDGER) });
    const status = entry => effectiveStatus(entry, applicationQaDate());
    const report = () => sectionReport(JSON.parse(readFileSync(bankPath, "utf8").replace(/^﻿/, "")), readFileSync(knowledgePath, "utf8").replace(/^﻿/, ""));
    if (command === "validate") {
      const bank = effective(); const counts = { ready: 0, adapt: 0, needs_confirmation: 0 };
      bank.entries.forEach(entry => counts[status(entry)]++);
      const sections = report();
      console.log(JSON.stringify({ valid: true, total: bank.entries.length, counts,
        confirmed: bank.entries.filter(entry => entry.origin === "user_confirmed").length,
        stale: bank.entries.filter(entry => entry.staleSections).length,
        ...(sections ? { changedSections: sections.changed.length, unboundSections: sections.unbound.length } : {}) }, null, 2));
    } else if (command === "sections") {
      console.log(JSON.stringify(report() ?? { schemaVersion: 1, note: "1 版问答库绑定整个知识库；运行 rebind 升级。" }, null, 2));
    } else if (command === "pending") {
      console.log(JSON.stringify(effective().entries.filter(entry => status(entry) === "needs_confirmation")
        .map(({ id, questions, confirmationQuestion, reviewOn, staleSections }) => ({ id, question: questions[0], confirmationQuestion, reviewOn, staleSections })), null, 2));
    } else if (command === "confirmed") {
      // Questions and review dates only: the answers themselves stay in the ledger.
      console.log(JSON.stringify(effective().entries.filter(entry => entry.origin === "user_confirmed")
        .map(({ id, questions, status: saved, reviewOn, countries, ledgerId }) => ({ id, questions, status: status({ status: saved, reviewOn }), reviewOn: reviewOn ?? null, countries: countries ?? null, ledgerId })), null, 2));
    } else if (command === "rebind") {
      console.log(JSON.stringify(rebindApplicationQa(bankPath, knowledgePath, process.argv.slice(3)), null, 2));
    } else throw new Error("支持 validate / sections / pending / confirmed / rebind <章节标题>…；申请中检索使用 applications.mjs answer。");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
