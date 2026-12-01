// Helpers for one search run. Usage:
//   node scripts/jobs.mjs context            lists only the newest resume for searching
//   node scripts/jobs.mjs context --include-reference  also lists references for explicit reference workflows
//   node scripts/jobs.mjs excluded           lists the jobs a search must skip (already applied to, excluded by the user, or skipped for a hard requirement)
//   node scripts/jobs.mjs known <runDir>     rows.json -> which rows to skip because an earlier search or application already settled them
//   node scripts/jobs.mjs prepare <runDir>   jobs.json -> prepared.json (+ a compact list on stdout)
//   node scripts/jobs.mjs initial <runDir>   save first-stage verdicts before reading references
//   node scripts/jobs.mjs screen  <runDir>   list references and high/medium candidates for stage two
//   node scripts/jobs.mjs export  <runDir>   validate stage two and export both verdicts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appliedJobs } from "./applications.mjs";
import { companyApplicationPolicy } from "./company-applications.mjs";
import { excludedOrigin, jobIndex, readExcludedJobs } from "./excluded-jobs.mjs";
import { jobPlaceKey } from "./job-identity.mjs";
import { ignoresJudgedHistory, judgedHistory, resumeFingerprint, stampJudgedWith } from "./judged-history.mjs";
import { listReference, listResumes, REFERENCE_DIR_NAME, RESUME_DIR_NAME } from "./context.mjs";
import { initializeScreening, prepareScreening, finalizeScreening, APPLICATION_LABELS } from "./screening.mjs";
import { publishWorkflowSignal } from "./workflow-signals.mjs";
import { LOST_TEXT_ADVICE, PRIORITIES, PRIORITY_LABELS, enforceSponsorshipPolicy, lacksPostingBody, lostJobText, lostTextPaths } from "./initial-matching.mjs";
import { requiresEnglish } from "./reply-language.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const NO_VERDICT_LABEL = "未判断";

const CSV_COLUMNS = [
  "rank",
  "priority",
  "title",
  "company",
  "location",
  "url",
  "postedAt",
  "matchReason",
  "applicationLevel",
  "screeningReason",
  "screeningStatus",
  "screeningMatches",
  "screeningGaps",
  "skipReason",
  "strongMatches",
  "gaps",
  "board",
  "key",
];

const NO_BODY_ADVICE =
  "Open each posting, expand a collapsed description (Show more) or open the posting in its own tab, read the body again and " +
  "rebuild its brief in jobs.json from the body (requirements, responsibilities, pay, engagement), then run prepare again. " +
  "If the body still cannot be read (or this is a re-judge, which never browses), add a skipReason to its review.json entry saying so. " +
  "Never fill the brief from the title or the board's header labels.";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(path, what) {
  if (!existsSync(path)) {
    fail(`Missing ${what}: ${path}`);
  }
  // Editors on Windows like to prepend a BOM, which JSON.parse rejects.
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${what} is not valid JSON (${path}): ${error.message}`);
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function slug(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function context(includeReference = false) {
  const resumes = listResumes(ROOT);
  // Search context must not read or enumerate reference files, even when no resume is present.
  const reference = includeReference ? listReference(ROOT) : [];
  if (resumes.length === 0 && reference.length === 0) {
    fail(includeReference
      ? "No resume and no reference files. Ask the user to add them on the 个人资料 page, then stop."
      : "No resume. Ask the user to upload a resume on the 个人资料 page before searching. Reference files are excluded from search matching.");
  }

  console.log(
    resumes.length > 0
      ? `Resume (the newest file): ${RESUME_DIR_NAME}/${resumes[0].name}`
      : "Resume: none uploaded.",
  );
  if (!includeReference) {
    console.log("Initial matching uses only the resume and the current query. Do not read or use reference files or other profile files until all first-stage verdicts are saved with the initial command. Then stop this first-stage session; the UI launches a fresh screening session for the high/medium results.");
    return;
  }
  if (reference.length === 0) {
    console.log("Reference files: none added.");
    return;
  }
  console.log("Reference files for the explicitly requested workflow (read every one in full):");
  for (const file of reference) {
    console.log(`- ${REFERENCE_DIR_NAME}/${file.name} (${file.chars} characters)`);
  }
}

/** The folder that holds the runs/ a search lives in: the data root. A run folder made elsewhere by hand uses this project's. */
function dataRoot(runDir) {
  const runs = dirname(runDir);
  return basename(runs) === "runs" ? dirname(runs) : ROOT;
}

/**
 * Why a search leaves a job out before judging it, as `{ reason, judged? }` or null: "applied" (an application queue already
 * submitted it), "manual" (the user excluded it), "skipped" (an application set it aside for a hard requirement of the posting),
 * "company_application_limit" (successful submissions to this company reached the run's configured limit),
 * "judged_unavailable" / "judged_low" (an earlier search already judged it so; `judged` names that search). A re-judge, and a
 * search the user started with 重新评估, judge everything again and use none of the last two.
 */
function historyVerdict(root, runDir) {
  const applications = appliedJobs(root);
  const applied = jobIndex(applications);
  const companyVerdict = companyApplicationPolicy(applications, readRunMeta(runDir).companyApplicationLimit);
  const excluded = jobIndex(readExcludedJobs(root));
  const judged = runDir && !ignoresJudgedHistory(runDir)
    ? judgedHistory(root, { skipRunDir: runDir, resume: resumeFingerprint(root), query: readRunMeta(runDir).query })
    : null;
  return (job) => {
    if (applied.find(job)) return { reason: "applied" };
    const record = excluded.find(job);
    if (record) return { reason: excludedOrigin(record) };
    const company = companyVerdict(job);
    if (company) return company;
    const hit = judged?.find(job);
    return hit ? { reason: hit.reason, judged: { runId: hit.runId, priority: hit.priority, judgedAt: hit.judgedAt } } : null;
  };
}

function readRunMeta(runDir) {
  const path = join(runDir, "run.json");
  try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")) ?? {} : {}; } catch { return {}; }
}

const HISTORY_LABELS = {
  applied: "already applied to",
  manual: "excluded by the user",
  skipped: "skipped by an application (hard requirement of the posting)",
  company_application_limit: "company reached the successful application limit",
  judged_unavailable: "judged unavailable by an earlier search (posting refuses visa sponsorship)",
  judged_low: "judged low by an earlier search (same resume and query)",
};

function listExcluded() {
  const applied = appliedJobs(ROOT).map((job) => ({ ...job, reason: "applied" }));
  const excluded = readExcludedJobs(ROOT).map((job) => ({ ...job, reason: excludedOrigin(job) }));
  const all = [...applied, ...excluded];
  if (!all.length) {
    console.log("No jobs to skip: nothing has been applied to and nothing is excluded.");
    return;
  }
  const LIMIT = 400;
  const count = (reason) => all.filter((job) => job.reason === reason).length;
  console.log(`${all.length} job(s) to skip (${count("applied")} already applied to, ${count("manual")} excluded by the user, ${count("skipped")} skipped by an application for a hard requirement of the posting). Do not open or collect a posting that has the same link, or the same company, title and location; \`prepare\` drops any that slip through.`);
  console.log("reason | company | title | location | url");
  for (const job of all.slice(0, LIMIT)) {
    console.log([job.reason, job.company || "-", job.title || "-", job.location || "-", job.url || "-"].join(" | "));
  }
  if (all.length > LIMIT) console.log(`… and ${all.length - LIMIT} more; \`prepare\` drops them.`);
}

function prepare(runDir) {
  const rows = readJson(join(runDir, "jobs.json"), "jobs.json");
  if (!Array.isArray(rows)) {
    fail("jobs.json must be a JSON array of jobs.");
  }
  const lost = rows.flatMap((row, i) => lostJobText(row).map((path) => `#${i + 1} ${JSON.stringify(row?.title ?? "")} -> ${path}`));
  if (lost.length) {
    fail(`jobs.json holds lost text in ${lost.length} place(s):\n${lost.slice(0, 12).join("\n")}${lost.length > 12 ? "\n…" : ""}\n${LOST_TEXT_ADVICE}`);
  }

  const verdict = historyVerdict(dataRoot(runDir), runDir);
  const seen = new Set();
  const usedKeys = new Set();
  const prepared = [];
  const leftOut = [];
  let duplicates = 0;

  for (const row of rows) {
    const title = String(row.title ?? "").trim();
    const company = String(row.company ?? "").trim();
    const url = String(row.url ?? "").trim();
    const location = String(row.location ?? "").trim();
    // A job the user already applied to, or excluded by hand, is left out before anything is judged. This runs on every
    // prepare, so a re-judge also drops what was excluded since, and brings back what the user restored.
    const hit = verdict({ title, company, location, url });
    if (hit) {
      leftOut.push({ title, company, location, url, board: row.board ?? "", ...hit });
      continue;
    }
    // The same posting found twice has the same link, or the same company, title and place.
    const identity = [url, jobPlaceKey({ title, company, location })];
    if (identity.some((id) => id && seen.has(id))) {
      duplicates++;
      continue;
    }
    for (const id of identity) seen.add(id);

    let key = slug(`${company}-${title}`) || "job";
    for (let n = 2; usedKeys.has(key); n++) key = `${slug(`${company}-${title}`) || "job"}-${n}`;
    usedKeys.add(key);

    prepared.push({
      key,
      title,
      company,
      location: row.location ?? "",
      url,
      postedAt: row.postedAt ?? "",
      board: row.board ?? "",
      brief: { title, company, location: row.location, ...(row.brief ?? {}) },
    });
  }

  // Rows `known` told the agent not to open never reached jobs.json; they are recorded as left out all the same.
  const knownPath = join(runDir, KNOWN_SKIPPED_FILE);
  const known = existsSync(knownPath) ? readJson(knownPath, KNOWN_SKIPPED_FILE) : [];
  if (Array.isArray(known)) {
    const have = jobIndex([...prepared, ...leftOut]);
    for (const row of known) {
      if (have.find(row)) continue;
      have.add(row);
      leftOut.push(row);
    }
  }

  writeJson(join(runDir, "prepared.json"), prepared);
  // Always written, so a list from an earlier prepare never outlives the history it was built from.
  writeJson(join(runDir, "history-excluded.json"), leftOut);

  console.log(`Prepared ${prepared.length} jobs (${duplicates} duplicates dropped).`);
  console.log("key | title | company | location");
  for (const job of prepared) {
    console.log([job.key, job.title, job.company, job.location || "-"].join(" | "));
  }
  if (leftOut.length) {
    console.log(`\n${leftOut.length} more job(s) left out because they were already applied to, excluded by the user, skipped by an earlier application, reached the company application limit, or judged low/unavailable by an earlier search. Do not judge or collect them again (saved in history-excluded.json):`);
    for (const job of leftOut) console.log([HISTORY_LABELS[job.reason], job.title, job.company, job.location || "-"].join(" | "));
  }
  const unread = prepared.filter(lacksPostingBody);
  if (unread.length) {
    console.log(`\nNo posting body in these briefs (requirements and responsibilities are empty); \`initial\` will refuse them: ${unread.map(job => job.key).join(", ")}`);
    console.log(NO_BODY_ADVICE);
  }
}

const KNOWN_ROWS_FILE = "rows.json";
const KNOWN_SKIPPED_FILE = "known-skipped.json";

/**
 * Between collecting result rows and reading their postings: which rows are not worth opening because they were already applied
 * to, excluded, from companies at the application limit, or judged low/unavailable by an earlier search. Reads <runDir>/rows.json (the rows as the board lists them,
 * no brief yet) and writes <runDir>/known-skipped.json, which `prepare` adds to history-excluded.json.
 */
function knownRows(runDir) {
  const rows = readJson(join(runDir, KNOWN_ROWS_FILE), KNOWN_ROWS_FILE);
  if (!Array.isArray(rows)) fail(`${KNOWN_ROWS_FILE} must be a JSON array of { title, company, location, url } rows.`);
  const lost = rows.flatMap((row, i) => lostJobText(row).map((path) => `#${i + 1} ${JSON.stringify(row?.title ?? "")} -> ${path}`));
  if (lost.length) fail(`${KNOWN_ROWS_FILE} holds lost text in ${lost.length} place(s):\n${lost.slice(0, 12).join("\n")}${lost.length > 12 ? "\n…" : ""}\n${LOST_TEXT_ADVICE}`);

  const verdict = historyVerdict(dataRoot(runDir), runDir);
  const open = [];
  const skipped = [];
  for (const row of rows) {
    const job = {
      title: String(row.title ?? "").trim(), company: String(row.company ?? "").trim(),
      location: String(row.location ?? "").trim(), url: String(row.url ?? "").trim(),
    };
    const hit = verdict(job);
    if (hit) skipped.push({ ...job, board: row.board ?? "", ...hit });
    else open.push(job);
  }
  writeJson(join(runDir, KNOWN_SKIPPED_FILE), skipped);

  console.log(`${rows.length} row(s): ${open.length} to read, ${skipped.length} skipped as already known.`);
  if (skipped.length) {
    console.log("Do NOT open these, do not add them to jobs.json and do not count them toward maxJobs (reason | title | company | location):");
    for (const job of skipped) console.log([HISTORY_LABELS[job.reason], job.title, job.company, job.location || "-"].join(" | "));
  }
  if (open.length) {
    console.log("Read these (title | company | location | url):");
    for (const job of open) console.log([job.title, job.company, job.location || "-", job.url || "-"].join(" | "));
  }
}

function csvCell(value) {
  const text = Array.isArray(value) ? value.join("; ") : String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function textList(value) {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function initialResults(runDir) {
  const prepared = readJson(join(runDir, "prepared.json"), "prepared.json");
  const reviewPath = join(runDir, "review.json");
  const review = existsSync(reviewPath) ? readJson(reviewPath, "review.json") : {};
  if (review === null || typeof review !== "object" || Array.isArray(review)) {
    fail("review.json must be an object keyed by job key.");
  }

  const lost = lostTextPaths(review);
  if (lost.length) fail(`review.json holds lost text in: ${lost.slice(0, 12).join(", ")}\n${LOST_TEXT_ADVICE}`);

  const unknownKeys = Object.keys(review).filter((key) => !prepared.some((job) => job.key === key));
  // Recheck just before the first-stage snapshot: a company may have reached the limit since prepare.
  const companyVerdict = companyApplicationPolicy(appliedJobs(dataRoot(runDir)), readRunMeta(runDir).companyApplicationLimit);
  const leftOut = [];
  const eligible = prepared.filter((job) => {
    const hit = companyVerdict(job);
    if (hit) leftOut.push({ title: job.title, company: job.company, location: job.location, url: job.url, board: job.board, ...hit });
    return !hit;
  });

  const results = eligible.map((job, order) => {
    const verdict = review[job.key] ?? {};
    if ([verdict.matchReason, verdict.skipReason, ...textList(verdict.strongMatches), ...textList(verdict.gaps)]
      .some(text => requiresEnglish(text, process.env.AUTO_JOB_LOCALE))) {
      fail(`Write the first-stage explanation for ${job.key} in English. Keep original quotations in their evidence fields.`);
    }
    return enforceSponsorshipPolicy({
      order,
      key: job.key,
      priority: PRIORITIES.includes(verdict.priority) ? verdict.priority : null,
      title: job.title,
      company: job.company,
      location: job.location,
      url: job.url,
      postedAt: job.postedAt,
      board: job.board,
      matchReason: String(verdict.matchReason ?? ""),
      skipReason: String(verdict.skipReason ?? ""),
      strongMatches: textList(verdict.strongMatches),
      gaps: textList(verdict.gaps),
      brief: job.brief,
    });
  });

  // Skipped jobs stay in the list for the record but sink below every reviewable one. Within a
  // priority the board's own order is kept: it is the board's idea of relevance.
  const rank = (job) => (job.priority === null ? PRIORITIES.length : PRIORITIES.indexOf(job.priority));
  results.sort(
    (a, b) => Number(Boolean(a.skipReason)) - Number(Boolean(b.skipReason)) || rank(a) - rank(b) || a.order - b.order,
  );
  results.forEach((job, index) => {
    job.rank = index + 1;
    delete job.order;
  });

  if (unknownKeys.length) fail(`Unknown initial review keys: ${unknownKeys.join(", ")}`);
  const missing = results.filter(job => !PRIORITIES.includes(job.priority));
  if (missing.length) fail(`Missing first-stage verdicts: ${missing.map(job => job.key).join(", ")}`);
  const unread = results.filter(job => !job.skipReason && lacksPostingBody(job));
  if (unread.length) {
    fail(`These jobs have no posting body (requirements and responsibilities are empty), so their pay, engagement and fit were never read: ${unread.map(job => job.key).join(", ")}\n${NO_BODY_ADVICE}`);
  }
  if (leftOut.length) {
    const path = join(runDir, "history-excluded.json");
    const previous = existsSync(path) ? readJson(path, "history-excluded.json") : [];
    const index = jobIndex(leftOut);
    writeJson(path, [...previous.filter((job) => !index.find(job)), ...leftOut]);
  }
  return results;
}

function saveResults(runDir, results, screening) {
  writeJson(join(runDir, "results.json"), results);
  const lines = [CSV_COLUMNS.join(",")];
  for (const job of results) {
    const row = {
      ...job,
      priority: PRIORITY_LABELS[job.priority] ?? NO_VERDICT_LABEL,
      applicationLevel: APPLICATION_LABELS[job.applicationLevel] ?? "",
    };
    lines.push(CSV_COLUMNS.map(column => csvCell(row[column])).join(","));
  }
  writeFileSync(join(runDir, "results.csv"), `\uFEFF${lines.join("\r\n")}\r\n`, "utf8");
  console.log(`Saved ${results.length} jobs. Reference screening: ${screening.status}, ${screening.reviewedCount}/${screening.eligibleCount}.`);
  console.log("# | initial priority | application level | title | company | location");
  for (const job of results.filter(job => !job.skipReason)) {
    console.log(`${job.rank} | ${job.priority} | ${APPLICATION_LABELS[job.applicationLevel] ?? job.screeningStatus} | ${job.title} | ${job.company} | ${job.location}`);
  }
}

function initialRun(runDir) {
  const { results, state } = initializeScreening(runDir, initialResults(runDir), readRunMeta(runDir).companyScreeningLimit);
  // What these verdicts were judged with, so a later search can tell whether a "low" still applies to it.
  stampJudgedWith(runDir, dataRoot(runDir));
  saveResults(runDir, results, state);
  const handedOff = publishWorkflowSignal(runDir, "handoff", state);
  console.log(handedOff
    ? "First-stage results are saved. Stop here; the UI will close this conversation and start reference screening in a fresh session. Do not read reference files in this session."
    : `First-stage results are saved. Start a new conversation following SCREEN.md for ${runDir}; do not continue screening in this conversation.`);
}

function screenRun(runDir) {
  const { state, files, candidates, ruled, lost, wrongLanguage } = prepareScreening(runDir, ROOT);
  console.log(`Second-stage candidates: ${candidates.length}; state: ${state.status}.`);
  if (lost.length) {
    console.log(`screening.json holds lost text for ${lost.length} job(s), so their verdicts do not count and are pending again: ${lost.join(", ")}\n${LOST_TEXT_ADVICE}`);
  }
  if (wrongLanguage?.length) console.log(`Rewrite the pending screening explanations in English: ${wrongLanguage.join(", ")}.`);
  if (ruled.length) {
    console.log(`Already marked cannot_apply by the hourly-contract rule (no verdict from you; do not add them to screening.json): ${ruled.join(", ")}`);
  }
  if (!candidates.length) {
    console.log("No initial high/medium jobs need reference screening. Run export to finish.");
  } else if (!files.length) {
    console.log("No reference files are available. Do not invent application levels. Run export and tell the user to add reference files.");
  } else {
    console.log("Now read every reference file below in full; use their contents to screen only screening-input.json. Do not change review.json or initial-results.json.");
    for (const file of files) console.log(`- ${REFERENCE_DIR_NAME}/${file.name} (${file.chars} characters)`);
    console.log(`Input: ${join(runDir, "screening-input.json")}`);
    console.log(`Write ${join(runDir, "screening.json")}: {jobKey: {applicationLevel: priority_apply|try_apply|cannot_apply, screeningReason: reference-based reason, strongMatches: [nonempty text], gaps: [nonempty text]}}. Both lists are required; explicitly state when none is identifiable.`);
    console.log(`Pending keys: ${state.missingKeys.join(", ") || "none"}`);
  }
}

function exportRun(runDir) {
  const { results, state } = finalizeScreening(runDir, ROOT);
  saveResults(runDir, results, state);
  if (state.status === "in_progress") fail(`Second-stage verdicts still required: ${state.missingKeys.join(", ")}`);
  if (state.status === "no_reference") console.log("Reference screening is incomplete because reference files are missing. Initial results are preserved.");
  publishWorkflowSignal(runDir, "finished", state);
}

const [command, runDirArg] = process.argv.slice(2);

if (command === "context") {
  context(process.argv.includes("--include-reference"));
} else if (command === "excluded") {
  try { listExcluded(); } catch (error) { fail(error.message); }
} else if (["prepare", "known", "initial", "screen", "export"].includes(command)) {
  if (!runDirArg) {
    fail(`Usage: node scripts/jobs.mjs ${command} <runDir>`);
  }
  const runDir = resolve(runDirArg);
  try {
    if (command === "prepare") prepare(runDir);
    else if (command === "known") knownRows(runDir);
    else if (command === "initial") initialRun(runDir);
    else if (command === "screen") screenRun(runDir);
    else exportRun(runDir);
  } catch (error) {
    fail(error.message);
  }
} else {
  fail(`Unknown command "${command ?? ""}". Use context, excluded, known, prepare, initial, screen or export.`);
}
