// The agent reads sponsorship facts; this rule enforces the user's explicit exclusion.
// Best first. Unavailable jobs remain visible after low matches.
export const PRIORITIES = ["high", "medium", "low", "unavailable"];
export const PRIORITY_LABELS = { high: "高", medium: "中", low: "低", unavailable: "不可用" };

// A brief with no requirement and no responsibility has no posting body behind it: its skills come from the title and
// its pay and engagement from the board's header label, so the hourly-contract rule can never fire. An explicit
// no-sponsorship quote proves the body was read, so that job is not counted as unread.
export function lacksPostingBody(job) {
  const { requirements, responsibilities, visaSponsorship, visaSponsorshipEvidence } = job.brief ?? {};
  const filled = (list) => Array.isArray(list) && list.some((item) => String(item ?? "").trim());
  if (filled(requirements) || filled(responsibilities)) return false;
  return !(visaSponsorship === "not_provided" && String(visaSponsorshipEvidence ?? "").trim());
}

// Windows PowerShell 5.1 encodes whatever it pipes to node as ASCII, so every character outside ASCII reaches the file as "?".
// Chinese text then shows as runs of question marks, but a single dash or accented letter is one lone "?" that no run test
// finds: "AI Engineer – Voice AI" was saved as "AI Engineer ? Voice AI". A job's own title, company and place are English
// text where a "?" with a space on both sides, or squeezed between two letters ("Z?rich"), is never meant, so those fields
// are checked for it too. Everything else is checked for runs only: a posting quoted in a brief may contain a real "?".
const LOST_RUN = /\?{3,}|�/;
const LOST_CHARACTER = /(?<=\s)\?(?=\s)|(?<=[\p{L}\p{N}])\?(?=[\p{L}\p{N}])/u;
const IDENTITY_FIELDS = ["title", "company", "location", "postedAt"];
/** Paths inside `node` whose text was lost on the way in. Addresses are skipped: a link's query string holds a real "?". */
export function lostTextPaths(node, { strict = false, path = "" } = {}) {
  if (typeof node === "string") {
    const text = node.replace(/https?:\/\/\S+/gi, " ");
    return LOST_RUN.test(text) || (strict && LOST_CHARACTER.test(text)) ? [path || "(text)"] : [];
  }
  if (Array.isArray(node)) return node.flatMap((item, i) => lostTextPaths(item, { strict, path: `${path}[${i}]` }));
  if (node && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) => lostTextPaths(value, { strict, path: path ? `${path}.${key}` : key }));
  }
  return [];
}
/** The lost-text paths of one jobs.json row: strict for what names the job, runs only for the rest of the brief. */
export function lostJobText(row) {
  if (!row || typeof row !== "object") return [];
  return Object.entries(row).flatMap(([key, value]) => lostTextPaths(value, { strict: IDENTITY_FIELDS.includes(key), path: key }));
}
export const LOST_TEXT_ADVICE =
  "Text was lost before it reached the file: a dash, accent or Chinese character became \"?\". That is what happens when JSON is piped " +
  "to node through Windows PowerShell (@'...'@ | node -), redirected, or saved with Set-Content/Add-Content. Do not write the file that way. " +
  "Write the JSON again as UTF-8 with your file-writing tool (apply_patch in Codex, Write in Claude Code), keeping every character " +
  "exactly as the board shows it, then run this command again. 文字在写入时丢失（破折号、重音字母或中文被写成了 ?）。";

export function enforceSponsorshipPolicy(job) {
  const policy = job.brief?.visaSponsorship;
  if (policy !== undefined && !["provided", "not_provided", "unstated"].includes(policy)) {
    throw new Error(`Invalid visaSponsorship for ${job.key}; use provided, not_provided or unstated.`);
  }
  if (policy !== "not_provided") return job;
  const evidence = job.brief.visaSponsorshipEvidence;
  if (typeof evidence !== "string" || !evidence.trim()) {
    throw new Error(`A verbatim visaSponsorshipEvidence quote is required for ${job.key}.`);
  }
  return {
    ...job,
    priority: "unavailable",
    matchReason: `职位明确不提供签证赞助，按搜索规则归为不可用：${evidence.trim()}`,
  };
}
