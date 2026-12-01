import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { initializeScreening, prepareScreening, finalizeScreening, validateInitialSnapshot } from "../scripts/screening.mjs";

// All postings are invented. Test output stays under this run; no real profiles or web requests.
const root = resolve("runs", `.initial-matching-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
write(join(root, "run.json"), { kind: "test" });
test.after(() => {
  assert.equal(dirname(root), resolve("runs"));
  rmSync(root, { recursive: true, force: true });
});
const read = path => JSON.parse(readFileSync(path, "utf8"));
let index = 0;
function fixture() {
  const dir = join(root, String(++index));
  mkdirSync(dir, { recursive: true });
  return dir;
}
const evidence = "This fictional position does not offer visa sponsorship now or in the future.";
function job(key, priority, policy) {
  return {
    key, priority, rank: 1, title: `Mock ${key}`, company: "Fictional Labs",
    location: "Local test", url: `http://127.0.0.1/mock/jobs/${key}`, board: "localhost",
    matchReason: "虚构职位：技能符合。", skipReason: "",
    brief: {
      skills: ["Python"], requirements: policy === "not_provided" ? [evidence] : ["Python"],
      ...(policy ? { visaSponsorship: policy, visaSponsorshipEvidence: policy === "not_provided" ? evidence : "" } : {}),
    },
  };
}

test("initial CLI overrides no-sponsorship high/medium/low, preserves unknown policy and exports 不可用", () => {
  const dir = fixture();
  const jobs = [
    job("no-high", "high", "not_provided"), job("no-medium", "medium", "not_provided"),
    job("no-low", "low", "not_provided"), job("unknown", "medium", "unstated"),
    job("sponsored", "high", "provided"), job("legacy", "medium"),
    job("low", "low", "unstated"), job("unavailable", "unavailable"),
    { ...job("skipped", "high"), skipReason: "Expired mock posting" },
  ];
  write(join(dir, "jobs.json"), jobs);
  write(join(dir, "prepared.json"), jobs);
  write(join(dir, "review.json"), Object.fromEntries(jobs.map(row => [row.key, { priority: row.priority, matchReason: row.matchReason, skipReason: row.skipReason }])));
  const result = spawnSync(process.execPath, [resolve("scripts/jobs.mjs"), "initial", dir], {
    cwd: resolve("."), encoding: "utf8",
    env: { ...process.env, AUTO_JOB_WORKFLOW_ID: "", AUTO_JOB_PHASE: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  const initial = read(join(dir, "initial-results.json"));
  for (const key of ["no-high", "no-medium", "no-low"]) {
    const row = initial.find(row => row.key === key);
    assert.equal(row.priority, "unavailable");
    assert.ok(row.matchReason.includes(evidence));
  }
  assert.deepEqual(initial.map(row => row.key), ["sponsored", "unknown", "legacy", "low", "no-high", "no-medium", "no-low", "unavailable", "skipped"]);
  const input = read(join(dir, "screening-input.json"));
  assert.deepEqual(input.map(row => row.key), ["sponsored", "unknown"]);
  assert.ok(input.every(row => !Object.hasOwn(row, "priority") && !Object.hasOwn(row, "matchReason")));
  assert.equal(read(join(dir, "screening-state.json")).eligibleCount, 2);
  const exported = read(join(dir, "results.json"));
  assert.equal(exported.find(row => row.key === "legacy").screeningStatus, "company_limit");
  assert.ok(exported.filter(row => row.priority === "unavailable")
    .every(row => row.screeningStatus === "not_selected" && row.applicationLevel === null));
  assert.match(readFileSync(join(dir, "results.csv"), "utf8"), /不可用,Mock no-medium/);
  assert.equal(validateInitialSnapshot(dir).initial.length, jobs.length);
});

test("stage two excludes unavailable jobs, rejects their decisions and preserves both categories", () => {
  const dir = fixture();
  const profile = fixture();
  mkdirSync(join(profile, "reference"));
  writeFileSync(join(profile, "reference", "mock.md"), "Fictional candidate: Python projects. TEST ONLY.", "utf8");
  initializeScreening(dir, [job("no-visa", "medium", "not_provided"), job("unknown", "medium", "unstated"), job("low", "low")]);
  const initialBytes = readFileSync(join(dir, "initial-results.json"), "utf8");
  const { state, candidates } = prepareScreening(dir, profile);
  assert.equal(state.eligibleCount, 1);
  assert.deepEqual(candidates.map(row => row.key), ["unknown"]);
  const decision = { applicationLevel: "try_apply", screeningReason: "虚构职位：赞助政策待确认。", strongMatches: ["Python 项目"], gaps: ["赞助政策待确认"] };
  write(join(dir, "screening.json"), { unknown: decision, "no-visa": decision });
  assert.throws(() => finalizeScreening(dir, profile), /not an eligible/);
  write(join(dir, "screening.json"), { unknown: decision });
  const final = finalizeScreening(dir, profile);
  assert.equal(final.state.status, "complete");
  assert.equal(final.state.reviewedCount, 1);
  assert.deepEqual(final.results.map(row => row.key), ["unknown", "low", "no-visa"]);
  assert.equal(final.results.at(-1).priority, "unavailable");
  assert.equal(final.results.at(-1).screeningStatus, "not_selected");
  assert.equal(final.results.at(-1).applicationLevel, null);
  assert.equal(readFileSync(join(dir, "initial-results.json"), "utf8"), initialBytes);
});

test("a second-stage verdict whose Chinese text was lost is pending on screen and refused on export", () => {
  const dir = fixture();
  const profile = fixture();
  mkdirSync(join(profile, "reference"));
  writeFileSync(join(profile, "reference", "mock.md"), "Fictional candidate: Python projects. TEST ONLY.", "utf8");
  initializeScreening(dir, [job("garbled", "medium", "unstated"), job("intact", "high", "unstated")]);
  prepareScreening(dir, profile);
  const good = { applicationLevel: "try_apply", screeningReason: "虚构职位：赞助政策待确认。", strongMatches: ["Python 项目"], gaps: ["需确认签证"] };
  const garbled = { applicationLevel: "try_apply", screeningReason: "??????????? H-1B ??????", strongMatches: ["Python ????"], gaps: ["待确认"] };
  write(join(dir, "screening.json"), { garbled, intact: good });
  assert.throws(() => finalizeScreening(dir, profile), /lost text in: garbled/);
  const again = prepareScreening(dir, profile);
  assert.deepEqual(again.lost, ["garbled"]);
  assert.equal(again.state.status, "in_progress");
  assert.deepEqual(again.state.missingKeys, ["garbled"]);
  write(join(dir, "screening.json"), { garbled: good, intact: good });
  assert.deepEqual(prepareScreening(dir, profile).lost, []);
  const final = finalizeScreening(dir, profile);
  assert.equal(final.state.status, "complete");
  assert.ok(final.results.every(row => !row.screeningReason.includes("???")));
});

test("reference screening requires nonempty match and gap lists", () => {
  const dir = fixture();
  const profile = join(dir, "profile");
  mkdirSync(join(profile, "reference"), { recursive: true });
  writeFileSync(join(profile, "reference", "mock.md"), "Fictional candidate: Python projects. TEST ONLY.", "utf8");
  initializeScreening(dir, [job("candidate", "medium", "unstated")]);
  prepareScreening(dir, profile);
  const decision = { applicationLevel: "try_apply", screeningReason: "虚构职位：待确认。", strongMatches: ["Python 项目"], gaps: ["条件待确认"] };
  for (const [field, invalid] of [["strongMatches", undefined], ["gaps", []], ["gaps", [" "]], ["strongMatches", [12]]]) {
    write(join(dir, "screening.json"), { candidate: { ...decision, [field]: invalid } });
    assert.throws(() => finalizeScreening(dir, profile), new RegExp(`nonempty ${field}`));
  }
  write(join(dir, "screening.json"), { candidate: decision });
  const result = finalizeScreening(dir, profile).results[0];
  assert.deepEqual(result.screeningMatches, decision.strongMatches);
  assert.deepEqual(result.screeningGaps, decision.gaps);
});

test("a real question mark in a second-stage reason is not lost text", () => {
  const dir = fixture();
  const profile = fixture();
  mkdirSync(join(profile, "reference"));
  writeFileSync(join(profile, "reference", "mock.md"), "Fictional candidate: Python projects. TEST ONLY.", "utf8");
  initializeScreening(dir, [job("asks", "medium", "unstated")]);
  prepareScreening(dir, profile);
  write(join(dir, "screening.json"), { asks: { applicationLevel: "try_apply", screeningReason: "岗位是否接受 OPT？JD 写 “Open to OPT?” 需确认。", strongMatches: ["Python 项目"], gaps: ["OPT 待确认"] } });
  assert.equal(finalizeScreening(dir, profile).state.status, "complete");
});

test("a run containing only unavailable jobs needs neither references nor second-stage decisions", () => {
  const dir = fixture();
  const { state } = initializeScreening(dir, [job("no-visa", "high", "not_provided")]);
  assert.equal(state.status, "not_needed");
  assert.equal(state.eligibleCount, 0);
  assert.deepEqual(read(join(dir, "screening-input.json")), []);
  assert.deepEqual(prepareScreening(dir, join(dir, "nonexistent-profile")).files, []);
  const final = finalizeScreening(dir, join(dir, "nonexistent-profile"));
  assert.equal(final.state.status, "not_needed");
  assert.equal(final.results[0].priority, "unavailable");
});

test("prepare keeps one title posted in several places and drops only the same posting found twice", () => {
  const dir = fixture();
  const posting = (id, location, extra = {}) => ({ title: "Mock ML Engineer", company: "Fictional Labs", location,
    url: `http://127.0.0.1/mock/jobs/${id}`, board: "localhost", ...extra });
  write(join(dir, "jobs.json"), [
    posting("nyc", "New York, NY"), posting("sea", "Seattle, WA"), posting("remote", "Remote"),
    posting("nyc", "New York, NY"), // the same link again
    posting("nyc-tracked", " new york,  NY "), // the same company, title and place under another link
    { ...posting("other", "New York, NY"), title: "Mock Data Analyst" },
    // A board repeating one remote role once per state.
    posting("remote-wv", "West Virginia, United States (Remote)"), posting("remote-tn", "Tennessee, United States (Remote)"),
    { ...posting("other-remote", "Tennessee, United States (Remote)"), title: "Mock Data Analyst" },
  ]);
  const result = spawnSync(process.execPath, [resolve("scripts/jobs.mjs"), "prepare", dir], { cwd: resolve("."), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Prepared 5 jobs \(4 duplicates dropped\)/);
  const prepared = read(join(dir, "prepared.json"));
  assert.deepEqual(prepared.map(row => `${row.title} @ ${row.location}`), ["Mock ML Engineer @ New York, NY", "Mock ML Engineer @ Seattle, WA",
    "Mock ML Engineer @ Remote", "Mock Data Analyst @ New York, NY", "Mock Data Analyst @ Tennessee, United States (Remote)"]);
  assert.equal(new Set(prepared.map(row => row.key)).size, 5);
});

test("no-sponsorship requires evidence and inconsistent snapshots cannot enter screening", () => {
  const dir = fixture();
  const row = job("no-visa", "medium", "not_provided");
  assert.throws(() => initializeScreening(dir, [{ ...row, brief: { visaSponsorship: "not_provided" } }]), /Evidence quote/);
  assert.throws(() => initializeScreening(dir, [job("bad-policy", "high", "unknown")]), /Invalid visaSponsorship/);
  assert.throws(() => initializeScreening(dir, [job("bad-priority", "other")]), /Finish all first-stage/);
  initializeScreening(dir, [row]);
  const initial = read(join(dir, "initial-results.json"));
  initial[0].priority = "medium";
  write(join(dir, "initial-results.json"), initial);
  assert.throws(() => prepareScreening(dir, root), /must be unavailable/);
});

const runCli = (command, dir) => spawnSync(process.execPath, [resolve("scripts/jobs.mjs"), command, dir], {
  cwd: resolve("."), encoding: "utf8", env: { ...process.env, AUTO_JOB_WORKFLOW_ID: "", AUTO_JOB_PHASE: "" },
});

test("initial refuses briefs with no posting body, unless skipped or proven read by a no-sponsorship quote", () => {
  const dir = fixture();
  // The board showed only a header: the skills came from the title and the pay and engagement were never read.
  const unread = { ...job("unread", "medium"), brief: { skills: ["Analytics"], employmentType: "Full-time",
    descriptionExcerpt: "No job-description text was available.", payBasis: "unstated", engagement: "employee" } };
  const jobs = [unread, job("read", "high"), { ...unread, key: "unread-low", priority: "low" }];
  const review = rows => Object.fromEntries(rows.map(row => [row.key, { priority: row.priority, matchReason: row.matchReason, skipReason: row.skipReason }]));
  write(join(dir, "prepared.json"), jobs);
  write(join(dir, "review.json"), review(jobs));
  const refused = runCli("initial", dir);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /no posting body.*unread, unread-low/s);
  assert.ok(!existsSync(join(dir, "initial-results.json")), "nothing is saved when a brief is refused");

  // Skipped with a reason, and an explicit no-sponsorship quote that proves the body was read, both pass.
  const quoted = { ...job("quoted", "medium", "not_provided"), brief: { skills: ["Go"], visaSponsorship: "not_provided", visaSponsorshipEvidence: evidence } };
  const fixed = [{ ...unread, skipReason: "职位正文无法读取（已重试）" }, job("read", "high"), { ...unread, key: "unread-low", priority: "low", skipReason: "unreadable" }, quoted];
  write(join(dir, "prepared.json"), fixed);
  write(join(dir, "review.json"), review(fixed));
  const saved = runCli("initial", dir);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(read(join(dir, "screening-input.json")).map(row => row.key), ["read"]);

  // A responsibility alone counts as a body.
  const dir2 = fixture();
  const duties = { ...unread, brief: { ...unread.brief, responsibilities: ["Evaluate AI-generated analyses"] } };
  write(join(dir2, "prepared.json"), [duties]);
  write(join(dir2, "review.json"), review([duties]));
  assert.equal(runCli("initial", dir2).status, 0);
});

test("prepare lists the briefs that have no posting body", () => {
  const dir = fixture();
  write(join(dir, "jobs.json"), [
    { title: "Mock Header Only", company: "Fictional Labs", location: "Remote", url: "http://127.0.0.1/mock/jobs/a", board: "localhost", brief: { employmentType: "Full-time" } },
    { title: "Mock Full Posting", company: "Fictional Labs", location: "Remote", url: "http://127.0.0.1/mock/jobs/b", board: "localhost", brief: { requirements: ["Python"] } },
  ]);
  const result = runCli("prepare", dir);
  assert.equal(result.status, 0, result.stderr);
  const warning = result.stdout.split("\n").find(line => line.startsWith("No posting body"));
  assert.ok(warning?.endsWith(": fictional-labs-mock-header-only"), warning);
});

test("prepare refuses a title whose dash was lost to a single question mark, and keeps real ones", () => {
  const dir = fixture();
  const posting = (id, title, extra = {}) => ({ title, company: "Fictional Labs", location: "Remote",
    url: `http://127.0.0.1/mock/jobs/${id}?ref=feed`, board: "localhost", ...extra });
  write(join(dir, "jobs.json"), [posting("a", "Mock Engineer ? Voice AI"), posting("b", "Mock Planner, Z?rich"),
    posting("c", "Mock Analyst – Fine"), posting("d", "Mock Lead — Fine", { brief: { requirements: ["Do you know Python? Required"], payEvidence: "$90–$120/hour" } })]);
  const refused = runCli("prepare", dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /lost text in 2 place\(s\)/);
  assert.match(refused.stderr, /#1 "Mock Engineer \? Voice AI" -> title/);
  assert.match(refused.stderr, /#2 .* -> title/);
  assert.ok(!existsSync(join(dir, "prepared.json")));
  write(join(dir, "jobs.json"), [posting("a", "Mock Engineer – Voice AI"), posting("c", "Mock Analyst – Fine"),
    posting("d", "Mock Lead — Fine", { brief: { requirements: ["Do you know Python? Required"], payEvidence: "$90–$120/hour" } })]);
  const saved = runCli("prepare", dir);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(read(join(dir, "prepared.json")).map(row => row.title), ["Mock Engineer – Voice AI", "Mock Analyst – Fine", "Mock Lead — Fine"]);
});

test("initial refuses a review whose Chinese reason became question marks", () => {
  const dir = fixture();
  write(join(dir, "prepared.json"), [job("lost", "high")]);
  write(join(dir, "review.json"), { lost: { priority: "high", matchReason: "?????????", strongMatches: ["Python"], gaps: [] } });
  const refused = runCli("initial", dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /review\.json holds lost text in: lost\.matchReason/);
});

const payEvidence = "Hourly contract: $90–$120/hour for this fictional role.";
const paid = (key, priority, payBasis, engagement) =>
  ({ ...job(key, priority), brief: { skills: ["Python"], requirements: ["Python"], payBasis, engagement, payEvidence: payBasis === "hourly" && engagement === "contract" ? payEvidence : "" } });

test("stage two marks hourly contract jobs cannot_apply by rule, without references or an agent verdict", () => {
  const dir = fixture();
  const profile = fixture();
  mkdirSync(join(profile, "reference"));
  writeFileSync(join(profile, "reference", "mock.md"), "Fictional candidate: Python projects. TEST ONLY.", "utf8");
  const jobs = [
    paid("hourly-contract", "high", "hourly", "contract"), paid("salaried-contract", "medium", "salaried", "contract"),
    paid("hourly-employee", "medium", "hourly", "employee"), paid("unknown-pay", "medium", "unstated", "unstated"),
    paid("low-hourly-contract", "low", "hourly", "contract"),
  ];
  const { results, state } = initializeScreening(dir, jobs, 0);
  assert.deepEqual(read(join(dir, "screening-input.json")).map(row => row.key), ["salaried-contract", "hourly-employee", "unknown-pay"]);
  assert.equal(state.eligibleCount, 4);
  assert.equal(state.reviewedCount, 1);
  assert.deepEqual(state.missingKeys, ["salaried-contract", "hourly-employee", "unknown-pay"]);
  const ruled = results.find(row => row.key === "hourly-contract");
  assert.equal(ruled.priority, "high");
  assert.equal(ruled.applicationLevel, "cannot_apply");
  assert.equal(ruled.screeningStatus, "complete");
  assert.ok(ruled.screeningReason.includes(payEvidence));
  assert.equal(results.find(row => row.key === "low-hourly-contract").screeningStatus, "not_selected");

  const prepared = prepareScreening(dir, profile);
  assert.deepEqual(prepared.ruled, ["hourly-contract"]);
  assert.deepEqual(prepared.candidates.map(row => row.key), ["salaried-contract", "hourly-employee", "unknown-pay"]);
  const decision = { applicationLevel: "try_apply", screeningReason: "虚构职位：待确认。", strongMatches: ["Python 项目"], gaps: ["条件待确认"] };
  write(join(dir, "screening.json"), { "hourly-contract": decision });
  assert.throws(() => finalizeScreening(dir, profile), /not an eligible/);
  write(join(dir, "screening.json"), Object.fromEntries(["salaried-contract", "hourly-employee", "unknown-pay"].map(key => [key, decision])));
  const final = finalizeScreening(dir, profile);
  assert.equal(final.state.status, "complete");
  assert.equal(final.state.reviewedCount, 4);
  assert.deepEqual(final.results.map(row => row.key), ["salaried-contract", "hourly-employee", "unknown-pay", "hourly-contract", "low-hourly-contract"]);
  assert.equal(final.results.find(row => row.key === "hourly-contract").applicationLevel, "cannot_apply");
});

test("a run whose only eligible jobs are hourly contract jobs completes without references", () => {
  const dir = fixture();
  const nowhere = join(dir, "nonexistent-profile");
  const { state } = initializeScreening(dir, [paid("hourly-contract", "medium", "hourly", "contract"), job("low", "low")]);
  assert.equal(state.status, "pending");
  assert.deepEqual(read(join(dir, "screening-input.json")), []);
  const prepared = prepareScreening(dir, nowhere);
  assert.deepEqual(prepared.candidates, []);
  assert.deepEqual(prepared.files, []);
  assert.equal(prepared.state.status, "complete");
  const final = finalizeScreening(dir, nowhere);
  assert.equal(final.state.status, "complete");
  assert.equal(final.state.reviewedCount, 1);
  assert.equal(final.results[0].applicationLevel, "cannot_apply");
  assert.equal(final.results[0].priority, "medium");
});

test("the saved company limit governs handoff and export without consuming slots for hourly contracts", () => {
  const dir = fixture();
  const profile = fixture();
  mkdirSync(join(profile, "reference"));
  writeFileSync(join(profile, "reference", "mock.md"), "Fictional candidate: Python projects. TEST ONLY.", "utf8");
  const jobs = [
    job("medium", "medium"),
    { ...job("high-later", "high"), rank: 3, company: "Ｆｉｃｔｉｏｎａｌ  LABS" },
    { ...job("high-first", "high"), rank: 2 },
    paid("hourly-contract", "high", "hourly", "contract"),
    { ...job("other", "medium"), company: "Other Co" },
  ];
  write(join(dir, "run.json"), { companyScreeningLimit: 1 });
  write(join(dir, "prepared.json"), jobs);
  write(join(dir, "review.json"), Object.fromEntries(jobs.map(({ key, priority, matchReason }) => [key, { priority, matchReason }])));
  // The CLI keeps board order for jobs of the same priority.
  const saved = runCli("initial", dir);
  assert.equal(saved.status, 0, saved.stderr);
  const initial = readFileSync(join(dir, "initial-results.json"), "utf8");
  const keys = ["high-later", "other"];
  assert.deepEqual(read(join(dir, "screening-input.json")).map(row => row.key), keys);
  assert.equal(read(join(dir, "screening-state.json")).companyScreeningLimit, 1);
  const prepared = prepareScreening(dir, profile);
  assert.deepEqual(prepared.state.missingKeys, keys);
  assert.deepEqual(prepared.ruled, ["hourly-contract"]);
  const decision = { applicationLevel: "try_apply", screeningReason: "Fictional fit.", strongMatches: ["Python"], gaps: ["Availability"] };
  const decisions = Object.fromEntries(keys.map(key => [key, decision]));
  write(join(dir, "screening.json"), { ...decisions, medium: decision });
  assert.throws(() => finalizeScreening(dir, profile), /not an eligible.*medium/);
  write(join(dir, "screening.json"), decisions);
  const final = finalizeScreening(dir, profile);
  assert.equal(final.state.status, "complete");
  assert.equal(final.state.eligibleCount, 3);
  assert.equal(final.state.reviewedCount, 3);
  assert.equal(final.results.find(row => row.key === "hourly-contract").applicationLevel, "cannot_apply");
  assert.deepEqual(final.results.filter(row => row.screeningStatus === "company_limit").map(row => [row.key, row.priority, row.applicationLevel]),
    [["high-first", "high", null], ["medium", "medium", null]]);
  assert.equal(readFileSync(join(dir, "initial-results.json"), "utf8"), initial);
});

test("the hourly contract facts must be valid and quoted", () => {
  const dir = fixture();
  assert.throws(() => initializeScreening(dir, [paid("bad-pay", "high", "weekly", "contract")]), /Invalid payBasis/);
  assert.throws(() => initializeScreening(dir, [paid("bad-engagement", "high", "hourly", "freelance")]), /Invalid engagement/);
  const unquoted = paid("no-quote", "high", "hourly", "contract");
  unquoted.brief.payEvidence = " ";
  assert.throws(() => initializeScreening(dir, [unquoted]), /payEvidence quote is required/);
  assert.doesNotThrow(() => initializeScreening(dir, [paid("low-bad", "low", "weekly", "freelance"), job("legacy", "medium")]));
});
