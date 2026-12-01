import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { initializeScreening, prepareScreening, finalizeScreening } from "../scripts/screening.mjs";
import { applicationCommand, writeApplicationJson } from "../scripts/applications.mjs";
import { knowledgeSections, sectionDigest } from "../scripts/application-qa.mjs";

// A 1x1 PNG standing in for a screenshot of a local mock form.
export const FIXTURE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A filled local mock form, stopped before its final submit and saved for the user's review. */
export function fixtureReviewDraft(input, overrides = {}) {
  const shot = join(input.workDir, "browser", "review-step-1.png");
  mkdirSync(join(input.workDir, "browser"), { recursive: true });
  writeFileSync(shot, FIXTURE_PNG);
  return { pageUrl: `${input.job.url}/apply`, employer: input.job.company, jobTitle: input.job.title,
    // Without a registered resume, the review command itself must refuse.
    resumeVersion: input.tailoredResume?.version ?? 0, steps: [{ title: "Local mock application", url: `${input.job.url}/apply`,
      screenshot: "browser/review-step-1.png", fields: [
        { question: "Full name", type: "text", required: true, value: "Fictional Candidate", origin: "question_bank", evidence: "Fictional Candidate" },
        { question: "Resume", type: "file", required: true, value: basename(input.tailoredResume?.pdfPath ?? "missing.pdf"), origin: "resume_file", evidence: "Registered fictional version" },
        { question: "Gender (optional)", type: "select", required: false, value: null, origin: "left_blank" },
      ] }], warnings: ["Local fictitious test data only."], ...overrides };
}
export function prepareFixtureReview(batchDir, env, overrides) {
  const input = applicationCommand("context", batchDir, null, env);
  const path = join(input.workDir, "submit-review-draft.json");
  writeApplicationJson(path, fixtureReviewDraft(input, overrides));
  return applicationCommand("review", batchDir, path, env);
}

function fictionalBasePdf() {
  const text = "BT /F1 12 Tf 50 740 Td (TEST DATA ONLY - Fictional Candidate - fixture@example.invalid) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${text.length} >>\nstream\n${text}\nendstream`];
  let pdf = "%PDF-1.4\n"; const offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

// Actual local rendering exercises the production artifact checks using invented facts only.
export function prepareFixtureResume(batchDir, env) {
  const command = (name, argument) => applicationCommand(name, batchDir, argument, env);
  const input = command("context");
  const postingPath = join(input.workDir, "posting-draft.json");
  writeApplicationJson(postingPath, { jobUrl: input.job.url, sourceUrl: input.job.url,
    title: input.job.title, company: input.job.company, description: `Local fictional full JD for ${input.job.title}: JavaScript projects, invented research, and local-only testing.`, complete: true });
  command("posting", postingPath);
  const source = join(input.workDir, "resume-draft.json");
  writeApplicationJson(source, fictionalResumeDraft(input.job.title));
  const artifact = command("render", source);
  const review = join(input.workDir, "review-draft.json");
  writeApplicationJson(review, fixtureReview(artifact));
  command("register-resume", review);
  return artifact;
}
export function fixtureReview(artifact) {
  return { artifactPath: artifact.artifactPath, factsChecked: true, summaryChecked: true, sectionsChecked: true,
    linksChecked: true, visualChecked: true, pagesReviewed: Array.from({ length: artifact.pageCount }, (_, i) => i + 1),
    notes: "Automated local fixture registration only; human visual QA is tested separately. No real candidate facts." };
}
export function fictionalResumeDraft(role = "Mock role") {
  return { name: "Fictional Candidate", contact: [{ text: "TEST DATA ONLY" }, { text: "fixture@example.invalid" },
    { text: "Mock Scholar", url: "https://example.invalid/scholar" }], sections: [
    { heading: "PROFESSIONAL SUMMARY", text: `Fictional candidate for ${role}. Builds local JavaScript fixtures and evaluates invented examples. All claims are test data.` },
    { heading: "TECHNICAL SKILLS", text: "JavaScript; Python; local fixtures." },
    { heading: "SELECTED AI PROJECTS", entries: [{ title: "Local Application Fixture", org: "Imaginary University", dates: "2026",
      bullets: [`Built a local-only prototype for ${role}.`] }] },
    { heading: "ACADEMIC RESEARCH", entries: [{ title: "Fictional Research", bullets: ["Evaluated invented methods using local test fixtures."] }] },
    { heading: "EDUCATION", entries: [{ title: "Invented Degree", org: "Imaginary University", dates: "2026" }] },
    { heading: "SELECTED PUBLICATIONS & PREPRINTS", pageBreakBefore: true,
      entries: Array.from({ length: 7 }, (_, i) => ({ title: `Invented publication ${i + 1}`, text: `Fictional Candidate. Imaginary Test Workshop, 2026. Test data only.` })) },
  ] };
}

// Every candidate and employer in these fixtures is invented; every posting points to localhost.
export function seedApplicationFixtures(root, origin = "http://127.0.0.1:4207") {
  mkdirSync(join(root, "resume"), { recursive: true });
  mkdirSync(join(root, "reference"), { recursive: true });
  writeApplicationJson(join(root, "run.json"), { kind: "test" });
  writeFileSync(join(root, "resume", "Resume.pdf"), fictionalBasePdf());
  const knowledge = "# Fictional knowledge base\nTEST DATA ONLY\nFictional Candidate; invented research and seven invented publications.\n";
  writeFileSync(join(root, "knowledge-base.md"), knowledge);
  writeApplicationJson(join(root, "application_qa.json"), fictionalQuestionBank(knowledge));
  writeFileSync(join(root, "reference", "fictional-profile.md"), "Fictional candidate for local tests only. Available in two weeks.\n");
  const jobs = [
    { key: "priority", title: "Mock Software Engineer", company: "Fictional Labs", priority: "high", level: "priority_apply" },
    { key: "try", title: "Mock Data Analyst", company: "Imaginary Analytics", priority: "medium", level: "try_apply" },
    { key: "cannot", title: "Mock Restricted Role", company: "Fictional Restricted", priority: "high", level: "cannot_apply" },
    { key: "low", title: "Mock Low Match", company: "Fictional Low", priority: "low" },
    { key: "unavailable", title: "Mock Unavailable Role", company: "Fictional Unavailable", priority: "unavailable" },
    { key: "skipped", title: "Mock Expired Role", company: "Fictional Expired", priority: "high", skipReason: "Expired fixture" },
  ].map(({ level, ...job }) => ({ ...job, location: "Local test", url: `${origin}/mock/jobs/${job.key}`,
    board: "localhost", brief: { skills: ["JavaScript"], requirements: ["Fictional requirement"], responsibilities: ["Local testing only"] } }));
  const runId = "mock-search";
  const dir = join(root, "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeApplicationJson(join(dir, "run.json"), { query: "Fictional job search", board: "localhost", createdAt: new Date().toISOString() });
  writeApplicationJson(join(dir, "jobs.json"), jobs);
  initializeScreening(dir, jobs);
  prepareScreening(dir, root);
  writeApplicationJson(join(dir, "screening.json"), {
    priority: { applicationLevel: "priority_apply", screeningReason: "The candidate meets the main requirements.",
      strongMatches: ["JavaScript experience", "Relevant projects"], gaps: ["Industry knowledge"] },
    try: { applicationLevel: "try_apply", screeningReason: "Related experience, with one requirement to verify.",
      strongMatches: ["Relevant project experience"], gaps: ["Reporting experience to verify"] },
    cannot: { applicationLevel: "cannot_apply", screeningReason: "A mandatory requirement is unmet.",
      strongMatches: ["Relevant project experience"], gaps: ["Required certification"] },
  });
  const { results } = finalizeScreening(dir, root);
  writeApplicationJson(join(dir, "results.json"), results);
  return { root, runId, dir, jobs };
}

/** Version 2 binds each knowledge-base section; version 1 (older queue snapshots) binds the whole file. */
export function fictionalQuestionBank(knowledge, version = 2) {
  const source = { section: "# Fictional knowledge base", quote: "Fictional Candidate" };
  const common = { category: "fixture", conditions: ["Local fictitious application only."], sources: [source] };
  const file = "knowledge-base.md";
  const bound = version === 1 ? { file, sha256: createHash("sha256").update(knowledge).digest("hex") }
    : { file, sections: Object.fromEntries([...knowledgeSections(knowledge)].map(([heading, text]) => [heading, sectionDigest(text)])) };
  return { schemaVersion: version, updatedAt: "2026-10-15", source: bound, entries: [
    { ...common, id: "name", questions: ["Full name", "What is your full name?"], status: "ready", shortAnswer: "Fictional Candidate", longAnswer: "Fictional Candidate." },
    { ...common, id: "project", questions: ["Describe your research project."], status: "adapt", shortAnswer: "Invented research.", longAnswer: "Invented research for a local test.", draftingInstructions: "Match the local fictitious role." },
    { ...common, id: "start", questions: ["When can you start?"], status: "needs_confirmation", shortAnswer: null, longAnswer: null, confirmationQuestion: "Please provide a fictional start date." },
  ] };
}
