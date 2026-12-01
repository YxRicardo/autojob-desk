// Stage-two data handling. The AI assigns levels; this module selects candidates and validates output.
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { listReference } from "./context.mjs";
import { LOST_TEXT_ADVICE, PRIORITIES, enforceSponsorshipPolicy, lostTextPaths } from "./initial-matching.mjs";
import { companyKey } from "./company-applications.mjs";
import { requiresEnglish } from "./reply-language.mjs";

export const APPLICATION_LEVELS = ["priority_apply", "try_apply", "cannot_apply"];
export const APPLICATION_LABELS = {
  priority_apply: "优先投递",
  try_apply: "尝试投递",
  cannot_apply: "不可投递",
};

export const PAY_BASES = ["hourly", "salaried", "unstated"];
export const ENGAGEMENTS = ["contract", "employee", "unstated"];

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const eligible = (job) => !job.skipReason && ["high", "medium"].includes(job.priority);

export function parseCompanyScreeningLimit(value = 2) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("每家公司二筛职位上限必须是非负整数（0 表示不限）。");
  }
  return value;
}

// The user's fixed second-stage exclusion: a contract role paid by the hour is never applied to. The agent reads the
// posting and records both facts in the brief (SEARCH.md); this only reads those two recorded values, never keywords.
export function hourlyContractDecision(job) {
  const { payBasis, engagement, payEvidence } = job.brief ?? {};
  if (payBasis !== undefined && !PAY_BASES.includes(payBasis)) {
    throw new Error(`Invalid payBasis for ${job.key}; use hourly, salaried or unstated.`);
  }
  if (engagement !== undefined && !ENGAGEMENTS.includes(engagement)) {
    throw new Error(`Invalid engagement for ${job.key}; use contract, employee or unstated.`);
  }
  if (payBasis !== "hourly" || engagement !== "contract") return null;
  if (typeof payEvidence !== "string" || !payEvidence.trim()) {
    throw new Error(`A verbatim payEvidence quote is required for ${job.key}.`);
  }
  return {
    applicationLevel: "cannot_apply",
    screeningReason: `职位按小时计酬且为合同工（contract），按二筛规则直接标记为不可投递：${payEvidence.trim()}`,
    strongMatches: [],
    gaps: ["按小时计酬的合同工"],
  };
}

// Eligible jobs, the ones the rule has already decided, and the ones the reference screening must still judge.
// Older snapshots have no saved limit and retain their full candidate list.
function plan(initial, companyScreeningLimit = 0) {
  const selected = initial.filter(eligible);
  const forced = new Map();
  for (const job of selected) {
    const decision = hourlyContractDecision(job);
    if (decision) forced.set(job.key, decision);
  }
  let judged = selected.filter(job => !forced.has(job.key));
  const companyLimited = new Set();
  if (companyScreeningLimit > 0) {
    const counts = new Map();
    judged.sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.rank - b.rank);
    judged = judged.filter(job => {
      const company = companyKey(job.company);
      if (!company) return true;
      const count = counts.get(company) ?? 0;
      if (count >= companyScreeningLimit) {
        companyLimited.add(job.key);
        return false;
      }
      counts.set(company, count + 1);
      return true;
    });
  }
  return { eligibleCount: forced.size + judged.length, forced, judged, companyLimited };
}
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");

function read(path) {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

function archiveDecisions(dir) {
  const path = join(dir, "screening.json");
  if (existsSync(path)) renameSync(path, join(dir, "screening.previous.json"));
}

function saveState(dir, state) {
  const value = { ...state, updatedAt: new Date().toISOString() };
  write(join(dir, "screening-state.json"), value);
  return value;
}

function loadInitial(dir) {
  const path = join(dir, "initial-results.json");
  if (!existsSync(path)) throw new Error("Run node scripts/jobs.mjs initial <runDir> before second-stage screening.");
  const initial = read(path);
  if (!Array.isArray(initial) || initial.some(job => !PRIORITIES.includes(job.priority))) {
    throw new Error("Initial results must contain a valid first-stage priority for every job.");
  }
  if (initial.some(job => enforceSponsorshipPolicy(job).priority !== job.priority)) {
    throw new Error("No-sponsorship jobs must be unavailable. Run the initial command again before screening.");
  }
  return initial;
}

function loadState(dir, initial) {
  const state = read(join(dir, "screening-state.json"));
  if (state.initialHash !== hash(initial)) throw new Error("Initial results changed. Run the initial command again before screening.");
  return state;
}

function referenceHash(files) {
  return hash(files.map(({ name, content }) => ({ name, content })));
}

function decisionsFor(dir, candidates) {
  const path = join(dir, "screening.json");
  const decisions = existsSync(path) ? read(path) : {};
  if (!decisions || typeof decisions !== "object" || Array.isArray(decisions)) {
    throw new Error("screening.json must be an object keyed by eligible job key.");
  }
  const keys = new Set(candidates.map(job => job.key));
  for (const [key, decision] of Object.entries(decisions)) {
    if (!keys.has(key)) throw new Error(`Second-stage job is not an eligible initial high/medium result: ${key}`);
    if (!decision || !APPLICATION_LEVELS.includes(decision.applicationLevel)) {
      throw new Error(`Invalid applicationLevel for ${key}; use priority_apply, try_apply or cannot_apply.`);
    }
    if (typeof decision.screeningReason !== "string" || !decision.screeningReason.trim()) {
      throw new Error(`A reference-based screeningReason is required for ${key}.`);
    }
    for (const field of ["strongMatches", "gaps"]) {
      if (!Array.isArray(decision[field]) || !decision[field].length ||
          decision[field].some(item => typeof item !== "string" || !item.trim())) {
        throw new Error(`A nonempty ${field} list of nonblank strings is required for ${key}.`);
      }
    }
  }
  return decisions;
}

// A verdict written through a PowerShell pipe reaches the file with every Chinese character turned into "?" (see
// LOST_TEXT_ADVICE). The text is gone for good, so such a verdict cannot be exported: `screen` treats it as still
// missing so the job is judged again, and `export` refuses it rather than saving the garbled reason into results.json.
const lostKeys = decisions => Object.keys(decisions).filter(key => lostTextPaths(decisions[key]).length);
const nonEnglishKeys = decisions => Object.entries(decisions).filter(([, decision]) =>
  [decision.screeningReason, ...decision.strongMatches, ...decision.gaps].some(text => requiresEnglish(text, process.env.AUTO_JOB_LOCALE)))
  .map(([key]) => key);

function merge(initial, decisions, status, { forced, companyLimited }) {
  const results = initial.map(job => {
    const selected = eligible(job);
    const decision = !selected ? null : forced.get(job.key) ?? (Object.hasOwn(decisions, job.key) ? decisions[job.key] : null);
    return {
      ...job,
      applicationLevel: decision?.applicationLevel ?? null,
      screeningReason: decision?.screeningReason?.trim() ?? "",
      screeningMatches: Array.isArray(decision?.strongMatches) ? decision.strongMatches.map(String) : [],
      screeningGaps: Array.isArray(decision?.gaps) ? decision.gaps.map(String) : [],
      screeningStatus: !selected ? "not_selected" : companyLimited.has(job.key) ? "company_limit"
        : decision ? "complete" : status === "no_reference" ? "no_reference" : "pending",
    };
  });
  const rank = job => {
    if (job.skipReason) return 6;
    if (job.applicationLevel === "priority_apply") return 0;
    if (job.applicationLevel === "try_apply") return 1;
    if (["pending", "no_reference"].includes(job.screeningStatus)) return 2;
    if (job.applicationLevel === "cannot_apply") return 3;
    if (job.priority === "unavailable") return 5;
    return 4;
  };
  results.sort((a, b) => rank(a) - rank(b) || a.rank - b.rank);
  results.forEach((job, index) => { job.rank = index + 1; });
  return results;
}

export function validateInitialSnapshot(dir) {
  const initial = loadInitial(dir);
  return { initial, state: loadState(dir, initial) };
}

// Stage two receives posting facts, not first-stage judgments or explanations. Jobs the hourly-contract rule has
// already decided are not sent: they need neither references nor a verdict.
function candidateInput(judged) {
  return judged.map(({ key, title, company, location, url, postedAt, board, brief }) =>
    ({ key, title, company, location, url, postedAt, board, brief }));
}

// Nothing is left for the reference screening: the rule decided every eligible job, so references are not needed.
function ruleOnly(dir, state, eligibleCount) {
  return saveState(dir, { ...state, status: "complete", reviewedCount: eligibleCount, missingKeys: [] });
}

export function initializeScreening(dir, initial, limit) {
  initial = initial.map(enforceSponsorshipPolicy);
  if (initial.some(job => !PRIORITIES.includes(job.priority))) {
    throw new Error("Finish all first-stage priorities before starting reference screening.");
  }
  const companyScreeningLimit = parseCompanyScreeningLimit(limit);
  const screeningPlan = plan(initial, companyScreeningLimit);
  const { eligibleCount, forced, judged } = screeningPlan;
  archiveDecisions(dir);
  write(join(dir, "initial-results.json"), initial);
  write(join(dir, "screening-input.json"), candidateInput(judged));
  const state = saveState(dir, {
    version: 1,
    status: eligibleCount ? "pending" : "not_needed",
    initialHash: hash(initial),
    referenceHash: null,
    companyScreeningLimit,
    eligibleCount,
    reviewedCount: forced.size,
    missingKeys: judged.map(job => job.key),
  });
  return { results: merge(initial, {}, state.status, screeningPlan), state };
}

export function prepareScreening(dir, root) {
  const initial = loadInitial(dir);
  const state = loadState(dir, initial);
  const { eligibleCount, forced, judged } = plan(initial, state.companyScreeningLimit);
  write(join(dir, "screening-input.json"), candidateInput(judged));
  const ruled = [...forced.keys()];
  if (!eligibleCount) return { state, files: [], candidates: judged, ruled, lost: [] };
  if (!judged.length) return { state: ruleOnly(dir, state, eligibleCount), files: [], candidates: judged, ruled, lost: [] };
  // Reference contents are first accessed after all initial verdicts have been saved.
  const files = listReference(root);
  const currentHash = files.length ? referenceHash(files) : null;
  if (currentHash !== state.referenceHash) archiveDecisions(dir);
  const decisions = files.length ? decisionsFor(dir, judged) : {};
  const lost = lostKeys(decisions);
  const wrongLanguage = nonEnglishKeys(decisions);
  for (const key of [...lost, ...wrongLanguage]) delete decisions[key];
  const missingKeys = judged.filter(job => !Object.hasOwn(decisions, job.key)).map(job => job.key);
  const updated = saveState(dir, {
    ...state,
    referenceHash: currentHash,
    status: !files.length ? "no_reference" : missingKeys.length ? "in_progress" : "complete",
    reviewedCount: eligibleCount - missingKeys.length,
    missingKeys,
  });
  return { state: updated, files, candidates: judged, ruled, lost, wrongLanguage };
}

export function finalizeScreening(dir, root) {
  const initial = loadInitial(dir);
  const state = loadState(dir, initial);
  const screeningPlan = plan(initial, state.companyScreeningLimit);
  const { eligibleCount, judged } = screeningPlan;
  if (!eligibleCount) return { results: merge(initial, {}, "not_needed", screeningPlan), state };
  if (!judged.length) return {
    results: merge(initial, {}, "complete", screeningPlan), state: ruleOnly(dir, state, eligibleCount),
  };
  if (state.status === "pending") throw new Error("Run node scripts/jobs.mjs screen <runDir>, then read references and write screening.json before final export.");
  const files = listReference(root);
  const currentHash = files.length ? referenceHash(files) : null;
  if (currentHash !== state.referenceHash) throw new Error("Reference files changed. Run the screen command again and re-evaluate candidates before exporting.");
  const decisions = files.length ? decisionsFor(dir, judged) : {};
  const lost = lostKeys(decisions);
  if (lost.length) throw new Error(`screening.json holds lost text in: ${lost.slice(0, 12).join(", ")}\n${LOST_TEXT_ADVICE}`);
  const wrongLanguage = nonEnglishKeys(decisions);
  if (wrongLanguage.length) throw new Error(`Write the reference-screening explanations in English for: ${wrongLanguage.join(", ")}.`);
  const missingKeys = judged.filter(job => !Object.hasOwn(decisions, job.key)).map(job => job.key);
  const updated = saveState(dir, {
    ...state,
    status: !files.length ? "no_reference" : missingKeys.length ? "in_progress" : "complete",
    reviewedCount: eligibleCount - missingKeys.length,
    missingKeys,
  });
  return { results: merge(initial, decisions, updated.status, screeningPlan), state: updated };
}
