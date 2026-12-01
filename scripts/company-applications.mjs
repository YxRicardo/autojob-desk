// Search-only limit: count successful application records across all real application queues.
// Keep legal names distinct; only normalize casing, Unicode width and whitespace.
export const companyKey = (company) => String(company ?? "").normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function parseCompanyApplicationLimit(value = 0) {
  const limit = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("公司投递次数上限 n 必须是非负整数（0 表示不限）。");
  return limit;
}

export function companyApplicationPolicy(applied, value = 0) {
  const limit = parseCompanyApplicationLimit(value);
  const counts = new Map();
  if (limit) {
    for (const job of applied) {
      const key = companyKey(job.company);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return (job) => {
    const count = counts.get(companyKey(job?.company)) ?? 0;
    return limit && count >= limit ? { reason: "company_application_limit", companyApplications: count, companyApplicationLimit: limit } : null;
  };
}
