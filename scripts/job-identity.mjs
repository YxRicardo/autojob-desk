// How one job posting is recognised again: by its link, or by company, title and place. Shared by the search
// (duplicates, jobs already applied to, jobs the user excluded) and the application queues.

/** A posting's link without the parts that only track the visitor, so two links to one job compare equal. */
export function applicationIdentity(raw) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("职位链接必须是 HTTP(S) 网页。");
  url.hash = "";
  for (const name of [...url.searchParams.keys()]) {
    if (/^(utm_.+|trk|trackingId|ref|refId)$/i.test(name)) url.searchParams.delete(name);
  }
  // LinkedIn puts the actual job id in currentJobId on its search page.
  const linkedin = /(^|\.)linkedin\.com$/i.test(url.hostname);
  const jobId = linkedin && (url.searchParams.get("currentJobId") || url.pathname.match(/\/jobs\/view\/(\d+)/)?.[1]);
  if (jobId) return `linkedin:${jobId}`;
  url.searchParams.sort();
  return url.href.replace(/\/$/, "");
}

/**
 * The same posting found twice has the same link, or the same company, title and place. One title offered in several
 * cities is several postings. A remote role is one place wherever it is listed: boards repeat it once per state or country.
 * Empty when the job names no company, title or place.
 */
export function jobPlaceKey(job) {
  const text = (value) => String(value ?? "").trim();
  const location = text(job?.location);
  const key = [text(job?.company), text(job?.title), /\bremote\b/i.test(location) ? "remote" : location]
    .join("|").replace(/\s+/g, " ").toLowerCase();
  return key === "||" ? "" : key;
}

/**
 * LinkedIn also links a posting as /jobs/view/<title-words>-<id>. applicationIdentity keeps that whole address, and queues
 * saved their identities that way, so it cannot change; this recovers the id for matching only.
 */
function linkedinSlugId(url) {
  try {
    const parsed = new URL(url);
    return /(^|\.)linkedin\.com$/i.test(parsed.hostname) ? parsed.pathname.match(/^\/jobs\/view\/[^/]*?-?(\d{6,})\/?$/)?.[1] ?? null : null;
  } catch { return null; }
}

/** Every way a later search or queue can recognise this job; two jobs sharing any key are the same posting. */
export function jobKeys(job) {
  const keys = [];
  const url = String(job?.url ?? "").trim();
  if (url) {
    try { keys.push(`link:${applicationIdentity(url)}`); } catch { keys.push(`link:${url.toLowerCase()}`); }
    const slugId = linkedinSlugId(url);
    if (slugId && !keys.includes(`link:linkedin:${slugId}`)) keys.push(`link:linkedin:${slugId}`);
  }
  const place = jobPlaceKey(job);
  if (place) keys.push(`place:${place}`);
  return keys;
}
