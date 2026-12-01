// Jobs an earlier search already judged "not worth it", so a later search does not open and judge them again.
// Derived on read from the earlier runs' own initial-results.json: nothing is written to those hash-guarded files and no
// list is kept. Only a run's judged-with.json (the resume and query its verdicts were made with) is added beside them.
//   unavailable  the posting explicitly refuses visa sponsorship, with a quote: independent of resume and query, so it is reused always.
//   low          depends on the resume and on what was searched for: reused only for the same resume and query, for a limited time.
// A job whose newest verdict is medium or high is never reused: it goes through judging and screening again.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { listResumes, RESUME_DIR_NAME } from "./context.mjs";
import { jobIndex } from "./excluded-jobs.mjs";

export const JUDGED_WITH_FILE = "judged-with.json";
/** A "low" verdict is reused for this long: postings are reposted and rewritten. */
export const LOW_REUSE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function readJsonFile(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); } catch { return null; }
}

/** What identifies the resume the agent reads: a hash of the newest resume file's bytes. Null without a resume. */
export function resumeFingerprint(root) {
  const newest = listResumes(root)[0];
  if (!newest) return null;
  try { return createHash("sha256").update(readFileSync(join(root, RESUME_DIR_NAME, newest.name))).digest("hex").slice(0, 16); } catch { return null; }
}

const normalizeQuery = (query) => String(query ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** Called when a run's first-stage verdicts are saved: records what they were judged with. */
export function stampJudgedWith(runDir, root, now = new Date()) {
  const meta = readJsonFile(join(runDir, "run.json")) ?? {};
  const stamp = { resume: resumeFingerprint(root), query: String(meta.query ?? ""), judgedAt: now.toISOString() };
  writeFileSync(join(runDir, JUDGED_WITH_FILE), `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
  return stamp;
}

/** A search that judges everything again: the user asked for it at the start, or its first stage is already saved (a re-judge). */
export function ignoresJudgedHistory(runDir) {
  return readJsonFile(join(runDir, "run.json"))?.reevaluate === true || existsSync(join(runDir, "initial-results.json"));
}

/** Every earlier search's judged jobs, newest search first. The run being prepared never counts. */
function judgedRecords(root, skipRunDir) {
  const runsDir = join(root, "runs");
  if (!existsSync(runsDir)) return [];
  const records = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(runsDir, entry.name);
    if (skipRunDir && resolve(dir) === resolve(skipRunDir)) continue;
    const meta = readJsonFile(join(dir, "run.json")) ?? {};
    if (["applications", "test"].includes(meta.kind)) continue;
    const results = readJsonFile(join(dir, "initial-results.json"));
    if (!Array.isArray(results)) continue;
    const judgedWith = readJsonFile(join(dir, JUDGED_WITH_FILE));
    const judgedAt = String(judgedWith?.judgedAt ?? meta.createdAt ?? "");
    for (const job of results) {
      // A job that was set aside (spam, unreadable body) was never judged.
      if (!job || typeof job !== "object" || job.skipReason) continue;
      records.push({ ...job, runId: entry.name, judgedAt, judgedWith });
    }
  }
  return records.sort((a, b) => b.judgedAt.localeCompare(a.judgedAt));
}

const hasSponsorshipRefusal = (job) =>
  job.brief?.visaSponsorship === "not_provided" && Boolean(String(job.brief?.visaSponsorshipEvidence ?? "").trim());

/**
 * `find(job)` is `{ reason: "judged_unavailable" | "judged_low", runId, priority, judgedAt }` when an earlier search's newest
 * verdict for this posting can be reused for a search with this resume fingerprint and query, else null.
 */
export function judgedHistory(root, { skipRunDir, resume, query, now = new Date() } = {}) {
  // Newest first, and a job is looked up by the first record that has one of its keys: the newest verdict decides.
  const index = jobIndex(judgedRecords(root, skipRunDir));
  const wantedQuery = normalizeQuery(query);
  return {
    find(job) {
      const record = index.find(job);
      if (!record) return null;
      const detail = { runId: record.runId, priority: record.priority, judgedAt: record.judgedAt };
      if (record.priority === "unavailable") return hasSponsorshipRefusal(record) ? { reason: "judged_unavailable", ...detail } : null;
      if (record.priority !== "low") return null;
      const same = record.judgedWith?.resume && record.judgedWith.resume === resume
        && normalizeQuery(record.judgedWith.query) === wantedQuery;
      const age = now.getTime() - Date.parse(record.judgedAt);
      return same && Number.isFinite(age) && age <= LOW_REUSE_DAYS * DAY_MS ? { reason: "judged_low", ...detail } : null;
    },
  };
}
