// Run with npm run test:browser, then exercise http://127.0.0.1:4207 in a browser.
// Uses the real UI, API and queue controller, but a fake CLI and local mock employers.
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../ui/server.mjs";
import { applicationCommand, requestSubmit, writeApplicationJson } from "../scripts/applications.mjs";
import { prepareFixtureResume, prepareFixtureReview, seedApplicationFixtures } from "./application-fixtures.mjs";

const root = resolve("runs", `.application-browser-test-${randomUUID()}`);
mkdirSync(root, { recursive: true });
seedApplicationFixtures(root, "http://127.0.0.1:4208");
let worker = null;
const launches = [];
// The fake CLI prepares the resume and a pre-submit review at once; the page then shows the review card.
const app = createApp({ root, port: 4207, applicationLaunch: async (agent, prompt, options) => {
  worker = options.application;
  const env = { AUTO_JOB_APPLICATION_TOKEN: worker.token };
  prepareFixtureResume(join(root, "runs", worker.batchId), env);
  prepareFixtureReview(join(root, "runs", worker.batchId), env);
  launches.push({ agent, batchId: worker.batchId, itemId: worker.itemId, at: new Date().toISOString() });
  writeApplicationJson(join(root, "mock-launches.json"), launches);
} });
const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const page = content => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Local Mock Employer — Test Only</title><style>body{font:17px system-ui;max-width:720px;margin:48px auto;padding:24px;background:#f7f8fc;color:#202938}label{display:block;margin:20px 0}input{display:block;padding:9px;margin-top:7px}button,a{font:inherit}button{padding:10px 22px;background:#315fee;color:white;border:0;border-radius:6px}.banner{padding:15px;background:#fff0ca;border-radius:8px}</style><body><p class="banner">LOCAL TEST ONLY · Fictitious jobs and candidate · No external requests</p>${content}</body></html>`;
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1:4208");
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  try {
    const match = url.pathname.match(/^\/mock\/jobs\/(priority|try)(?:\/(apply|submit))?$/);
    if (!match) { res.writeHead(404); res.end(page("<h1>Mock page not found</h1>")); return; }
    const [, key, action] = match;
    const title = key === "priority" ? "Mock Software Engineer" : "Mock Data Analyst";
    const company = key === "priority" ? "Fictional Labs" : "Imaginary Analytics";
    if (req.method === "GET" && !action) {
      res.end(page(`<h1>${title}</h1><h2>${company}</h2><p>This is an invented job for local tests.</p><a href="/mock/jobs/${key}/apply">Apply to mock job</a>`)); return;
    }
    if (req.method === "GET" && action === "apply") {
      res.end(page(`<h1>Apply: ${title}</h1><p>${company}</p><form method="post" enctype="multipart/form-data" action="/mock/jobs/${key}/submit"><label>Full name<input name="name" required></label><label>Email<input name="email" type="email" required></label><label>Resume (fictional per-job PDF only)<input name="resume" type="file" accept=".pdf" required></label><button type="submit">Submit mock application</button></form>`)); return;
    }
    if (req.method === "POST" && action === "submit") {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (!body.includes("Fictional Candidate") || !body.includes("fixture@example.invalid")) throw new Error("Only the invented fixture name and email are accepted.");
      if (!worker) throw new Error("Select and start the mock queue first.");
      const batchDir = join(root, "runs", worker.batchId);
      const env = { AUTO_JOB_APPLICATION_TOKEN: worker.token };
      const input = applicationCommand("context", batchDir, null, env);
      if (input.job.key !== key) throw new Error("Serial queue guard: this job is not the current worker.");
      if (!input.resumePath || !body.includes(readFileSync(input.resumePath))) throw new Error("Upload the registered PDF for this fictional job.");
      // The same localhost check a real worker runs: it passes only after 批准提交 in the page.
      await requestSubmit(batchDir, { ...env, AUTO_JOB_UI_PORT: "4207" });
      const result = { outcome: "applied", reason: "The local mock application was submitted.", evidence: { url: `http://127.0.0.1:4208${url.pathname}`, text: `Application submitted (local mock): ${title}` } };
      const path = join(input.workDir, "mock-result.json");
      writeApplicationJson(path, result);
      applicationCommand("record", batchDir, path, env);
      writeFileSync(join(input.workDir, "mock-request.bin"), body);
      res.end(page(`<h1>Application submitted (local mock)</h1><p>${escape(title)} · ${escape(company)}</p><p>Saved only to the isolated local test directory.</p>`)); return;
    }
    res.writeHead(405); res.end(page("Method not allowed"));
  } catch (error) { res.writeHead(400); res.end(page(`<h1>Mock request rejected</h1><p>${escape(error.message)}</p>`)); }
});
mock.listen(4208, "127.0.0.1", () => console.log(`Mock employers: http://127.0.0.1:4208 · Data: ${root}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, async () => {
  await app.close(); mock.close(); process.exit(0);
});
