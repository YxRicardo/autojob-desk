// Jobs excluded from later searches and from the auto-apply candidates: by the user's hand ("manual"), or by an application
// that skipped the job because of a hard requirement of the posting itself ("skipped"). The list lives beside
// application_qa.json, outside every runs/<id>/ folder, so excluding a job never touches a search's hashed files.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobKeys } from "./job-identity.mjs";

export const EXCLUDED_JOBS_FILE = "excluded_jobs.json";
const TEXT_FIELDS = ["title", "company", "location", "url", "board", "runId", "key", "queueId"];
const REASON_LIMIT = 600;

/** "skipped" for a job an application set aside for a hard requirement of its posting; every other record, old ones included, is "manual". */
export const excludedOrigin = (record) => (record?.origin === "skipped" ? "skipped" : "manual");

function load(root) {
  const path = join(root, EXCLUDED_JOBS_FILE);
  if (!existsSync(path)) return [];
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); }
  catch (error) {
    // Reading as empty would let the next exclusion overwrite the list, and would let excluded jobs back into the search.
    throw new Error(`${EXCLUDED_JOBS_FILE} 无法读取（${error.message}）。请修复或删除该文件后再试。`);
  }
  if (!Array.isArray(parsed?.jobs)) throw new Error(`${EXCLUDED_JOBS_FILE} 格式不正确（缺少 jobs 数组）。请修复或删除该文件后再试。`);
  return parsed.jobs.filter((record) => record && typeof record === "object" && typeof record.id === "string");
}

function save(root, jobs) {
  const path = join(root, EXCLUDED_JOBS_FILE);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

/** The excluded jobs, newest first. Throws when the file exists but cannot be read: callers must not carry on without it. */
export function readExcludedJobs(root) {
  return load(root).sort((a, b) => String(b.excludedAt).localeCompare(String(a.excludedAt)));
}

/** A lookup over records: `find(job)` is the record that has the same link, or the same company, title and place. */
export function jobIndex(records) {
  const byKey = new Map();
  for (const record of records) for (const key of jobKeys(record)) if (!byKey.has(key)) byKey.set(key, record);
  return {
    find: (job) => jobKeys(job).map((key) => byKey.get(key)).find(Boolean),
    add(record) { for (const key of jobKeys(record)) if (!byKey.has(key)) byKey.set(key, record); },
  };
}

/**
 * Records the jobs as excluded. A job already on the list is left as it was; a job with neither a link nor a company,
 * title and place cannot be recognised later and is refused. Returns what was added, already there, or refused.
 * A job may carry `origin` ("skipped" or, by default, "manual"), the `reason` it is excluded for and the `queueId` it came from.
 */
export function excludeJobs(root, jobs, now = new Date()) {
  const records = load(root);
  const index = jobIndex(records);
  const result = { added: [], existing: [], refused: [] };
  for (const job of jobs) {
    const keys = jobKeys(job);
    if (!keys.length) { result.refused.push(job); continue; }
    const known = index.find(job);
    if (known) { result.existing.push(known); continue; }
    const record = { id: createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16),
      ...Object.fromEntries(TEXT_FIELDS.map((field) => [field, String(job[field] ?? "")])),
      origin: excludedOrigin(job), reason: String(job.reason ?? "").slice(0, REASON_LIMIT), excludedAt: now.toISOString() };
    records.push(record); index.add(record); result.added.push(record);
  }
  if (result.added.length) save(root, records);
  return result;
}

/** Takes the jobs with these ids off the list, so searches and the auto-apply list see them again. Returns the removed records. */
export function restoreExcludedJobs(root, ids) {
  const wanted = new Set(ids);
  const records = load(root);
  const removed = records.filter((record) => wanted.has(record.id));
  if (removed.length) save(root, records.filter((record) => !wanted.has(record.id)));
  return removed;
}
