import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { APPLICATION_QA_LEDGER, applicationQaInfo, lookupApplicationQa, qaReviewDate, readApplicationQa, validateApplicationQa } from "../scripts/application-qa.mjs";
import { ApplicationController, applicationCandidates, applicationCommand, readApplicationJson, writeApplicationJson } from "../scripts/applications.mjs";
import { applicationMaterials, assertFrozenMaterials } from "../scripts/application-resumes.mjs";
import { addManualQaEntry, decideQaProposal, expireConfirmedAnswer, matchQaQuestion, qaOverview, retireConfirmedAnswer } from "../scripts/application-qa-confirm.mjs";
import { createApp } from "../ui/server.mjs";
import { fixtureReviewDraft, prepareFixtureResume, seedApplicationFixtures } from "./application-fixtures.mjs";

// Invented candidate, invented employers, local files only.
const root = resolve("runs", `.qa-ledger-tests-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeApplicationJson(join(root, "run.json"), { kind: "test" });
test.after(() => { assert.equal(dirname(root), resolve("runs")); rmSync(root, { recursive: true, force: true }); });
let counter = 0;
function fixture() {
  const seeded = seedApplicationFixtures(join(root, String(++counter)));
  const controller = new ApplicationController({ root: seeded.root, launch: async () => {}, stop: async () => {} });
  const selection = key => ({ runId: seeded.runId, key, fingerprint: applicationCandidates(seeded.root).find(row => row.key === key)?.fingerprint });
  const paths = { bank: join(seeded.root, "application_qa.json"), kb: join(seeded.root, "knowledge-base.md"), ledger: join(seeded.root, APPLICATION_QA_LEDGER) };
  const effective = () => readApplicationQa(paths.bank, paths.kb, { ledgerPath: paths.ledger });
  return { ...seeded, controller, selection, paths, effective };
}
async function started(f, options = {}) {
  await f.controller.start(["priority"].map(f.selection), "codex", "", options.materials ?? null);
  const queue = f.controller.active;
  const dir = join(f.root, "runs", queue.id);
  const item = queue.items.find(row => row.id === queue.currentId);
  const env = { AUTO_JOB_APPLICATION_TOKEN: item.token };
  const command = (name, argument) => applicationCommand(name, dir, argument, env);
  const input = command("context");
  const write = (name, value) => { const path = join(input.workDir, name); writeApplicationJson(path, value); return path; };
  return { queue, dir, item, env, command, input, write,
    answer: query => command("answer", write("question.json", query)),
    propose: list => command("propose", write(`proposal-${randomUUID()}.json`, list)),
    decide: (proposal, decision, extra = {}) => decideQaProposal(f.root, { queueId: queue.id, itemId: item.id, proposalId: proposal.proposalId,
      sha256: proposal.sha256, decision, ...extra }) };
}
const startProposal = (overrides = {}) => ({ question: "When can you start?", value: "2027-01-04", replyQuote: "I can start on January 4, 2027.",
  factKind: "availability", category: "availability", conditions: ["Fictional availability fact."], matchedEntryId: "start", ...overrides });
const pendingFor = (f, question) => qaOverview(f.root).pending.find(row => row.question === question);
const eeoProposal = (question, value, extra = {}) => ({ question, value, replyQuote: `${value}.`, factKind: "sensitive", category: "eeo",
  conditions: ["Optional fictional EEO."], ...extra });

test("review dates follow the fact kind: work authorization 30 days, pay and start date 90, stable facts never", () => {
  assert.equal(qaReviewDate("work_authorization", "2026-10-15"), "2026-11-14");
  assert.equal(qaReviewDate("compensation", "2026-10-15"), "2027-01-13");
  assert.equal(qaReviewDate("availability", "2026-10-15"), "2027-01-13");
  assert.equal(qaReviewDate("stable", "2026-10-15"), null);
  assert.equal(qaReviewDate("sensitive", "2026-10-15"), null);
});

test("a worker can only propose: unsafe or unsupported proposals are refused and the shared files never change", async () => {
  const f = fixture(); const w = await started(f);
  const before = readFileSync(f.paths.bank);
  assert.throws(() => w.propose([startProposal({ question: "Enter the one-time verification code", value: "123456" })]), /认证信息/);
  assert.throws(() => w.propose([startProposal({ value: "123-45-6789" })]), /标识信息/);
  assert.throws(() => w.propose([startProposal({ replyQuote: "My card number is 4111 1111 1111 1111" })]), /标识信息/);
  assert.throws(() => w.propose([startProposal({ question: "Passport number", value: "X0000000" })]), /标识信息/);
  // Ordinary yes/no questions that merely mention a document, or a language called Swift, are not identifiers.
  assert.equal(w.propose([startProposal({ question: "Do you hold a valid driver's license?", value: "Yes", matchedEntryId: undefined }),
    startProposal({ question: "Which languages do you use besides Python?", value: "Swift", matchedEntryId: undefined })]).saved, 2);
  assert.throws(() => w.propose([startProposal({ factKind: "job_specific" })]), /职位专属/);
  assert.throws(() => w.propose([startProposal({ factKind: "forever" })]), /factKind/);
  assert.throws(() => w.propose([startProposal({ conditions: [] })]), /conditions/);
  assert.throws(() => w.propose([startProposal({ countries: ["usa"] })]), /countries/);
  assert.throws(() => w.propose({ proposals: [] }), /1 到 50/);
  const saved = w.propose([startProposal()]);
  assert.equal(saved.saved, 1); assert.equal(saved.proposals[0].willAskUser, true);
  // An answer that is not kept leaves no copy of the user's words or value on disk.
  w.propose([{ question: "Have you worked for Fictional Labs?", factKind: "job_specific", doNotSave: "Specific to this employer",
    replyQuote: "Yes, SECRET-REPLY", value: "Yes" }]);
  const file = readFileSync(w.input.qaProposalsPath, "utf8");
  assert.doesNotMatch(file, /SECRET-REPLY/);
  assert.equal(readApplicationJson(w.input.qaProposalsPath).proposals.length, 4);
  // A newer proposal for the same undecided question replaces the earlier one.
  w.propose([startProposal({ value: "2027-02-01" })]);
  const proposals = readApplicationJson(w.input.qaProposalsPath).proposals;
  assert.equal(proposals.length, 4); assert.equal(proposals.find(row => row.question === "When can you start?").value, "2027-02-01");
  assert.ok(!existsSync(f.paths.ledger));
  assert.deepEqual(readFileSync(f.paths.bank), before);
  await f.controller.pause(true);
});

test("a proposal from an old queue stays listed, and a malformed region edit is refused with a readable message", async () => {
  const f = fixture(); const w = await started(f);
  w.propose([startProposal({ countries: ["US"] })]);
  await f.controller.pause(true);
  // Twenty-five newer queues push this one far down the list.
  const template = readApplicationJson(join(w.dir, "application-queue.json"));
  for (let i = 0; i < 25; i++) {
    const id = `newer-queue-${i}`;
    mkdirSync(join(f.root, "runs", id), { recursive: true });
    writeApplicationJson(join(f.root, "runs", id, "application-queue.json"), { ...template, id, status: "complete", items: [],
      createdAt: new Date(Date.now() + (i + 1) * 1000).toISOString() });
  }
  const proposal = pendingFor(f, "When can you start?");
  assert.ok(proposal, "the old queue's proposal is still listed");
  assert.throws(() => w.decide(proposal, "supersede", { entryId: "start", edits: { countries: "US" } }), /地区码列表/);
  // null keeps the regions the worker proposed.
  assert.equal(w.decide(proposal, "supersede", { entryId: "start", edits: { countries: null } }).decision, "confirmed");
  assert.deepEqual(f.effective().entries.find(entry => entry.id === "start").countries, ["US"]);
});

test("review refuses terminal-supplied answers that were never proposed, and accepts them once proposed or declined", async () => {
  const f = fixture(); const w = await started(f);
  prepareFixtureResume(w.dir, w.env);
  const input = w.command("context");
  const draftWith = fields => {
    const draft = fixtureReviewDraft(input);
    draft.steps[0].fields.push(...fields);
    return w.write("review-draft.json", draft);
  };
  const start = { question: "When can you start?", type: "text", required: true, value: "2027-01-04", origin: "user_reply", evidence: "User said January 4, 2027" };
  const employer = { question: "Have you worked for Fictional Labs?", type: "radio", required: true, value: "Yes", origin: "user_reply", evidence: "User said yes" };
  assert.throws(() => w.command("review", draftWith([start])), /propose/);
  w.propose([startProposal()]);
  assert.throws(() => w.command("review", draftWith([start, employer])), /Fictional Labs/);
  w.propose([{ question: employer.question, factKind: "job_specific", doNotSave: "Specific to this employer", replyQuote: "yes" }]);
  assert.equal(w.command("review", draftWith([start, employer])).status, "awaiting_review");
});

test("a user_reply field may omit evidence, but any other filled field still needs it", async () => {
  const f = fixture(); const w = await started(f);
  prepareFixtureResume(w.dir, w.env);
  const input = w.command("context");
  const draftWith = field => {
    const draft = fixtureReviewDraft(input);
    draft.steps[0].fields.push(field);
    return w.write("review-draft.json", draft);
  };
  const { evidence, ...start } = { question: "When can you start?", type: "text", required: true, value: "2027-01-04", origin: "user_reply", evidence: null };
  w.propose([startProposal()]);
  assert.equal(w.command("review", draftWith(start)).status, "awaiting_review");
  assert.throws(() => w.command("review", draftWith({ ...start, origin: "generated" })), /evidence/);
});

test("confirming a proposal in the UI fills a pending entry without touching the bank file or the knowledge base", async () => {
  const f = fixture(); const w = await started(f);
  const bankBytes = readFileSync(f.paths.bank); const kbBytes = readFileSync(f.paths.kb);
  assert.equal(applicationQaInfo(f.root, f.paths.kb).counts.needs_confirmation, 1);
  w.propose([startProposal()]);
  const overview = qaOverview(f.root);
  assert.equal(overview.usable, true); assert.equal(overview.pending.length, 1);
  const proposal = overview.pending[0];
  assert.equal(proposal.suggestion.decision, "supersede"); assert.equal(proposal.suggestion.entryId, "start");
  assert.equal(proposal.suggestedReviewOn, qaReviewDate("availability"));
  assert.throws(() => w.decide({ ...proposal, sha256: "0".repeat(64) }, "supersede", { entryId: "start" }), /提议已变化/);
  assert.throws(() => w.decide(proposal, "supersede", { entryId: "start", edits: { reviewOn: "2020-01-01" } }), /复核日期/);
  assert.throws(() => w.decide(proposal, "supersede", { entryId: "missing" }), /不存在/);
  assert.throws(() => w.decide(proposal, "remember"), /未知的决定/);
  const done = w.decide(proposal, "supersede", { entryId: "start", edits: { value: "2027-01-05" } });
  assert.equal(done.decision, "confirmed");
  const entry = f.effective().entries.find(row => row.id === "start");
  assert.equal(entry.origin, "user_confirmed"); assert.equal(entry.status, "ready");
  assert.equal(entry.shortAnswer, "2027-01-05"); assert.equal(entry.reviewOn, qaReviewDate("availability"));
  assert.equal(entry.sources[0].quote, "I can start on January 4, 2027.");
  assert.equal(lookupApplicationQa(f.effective(), { question: "When can you start?" }).canUseDirectly, true);
  const info = applicationQaInfo(f.root, f.paths.kb);
  assert.equal(info.usable, true); assert.equal(info.confirmed, 1); assert.equal(info.counts.needs_confirmation, 0); assert.ok(info.ledgerSha256);
  assert.deepEqual(readFileSync(f.paths.bank), bankBytes); assert.deepEqual(readFileSync(f.paths.kb), kbBytes);
  assert.throws(() => w.decide(proposal, "supersede", { entryId: "start" }), /已经处理/);
  const after = qaOverview(f.root);
  assert.equal(after.pending.length, 0); assert.equal(after.confirmed.length, 1); assert.equal(after.confirmed[0].shortAnswer, "2027-01-05");
  await f.controller.pause(true);
});

test("an answer the user confirms replaces an entry whose knowledge-base section changed", async () => {
  const f = fixture();
  writeFileSync(f.paths.kb, `${readFileSync(f.paths.kb, "utf8")}Another fictional fact.\n`);
  const stale = f.effective().entries.find(row => row.id === "name");
  assert.equal(stale.status, "needs_confirmation"); assert.equal(stale.staleFrom, "ready");
  const w = await started(f);
  w.propose([startProposal({ question: "Full name", value: "Fictional Candidate", replyQuote: "My name is Fictional Candidate.",
    factKind: "stable", category: "identity", matchedEntryId: "name" })]);
  const proposal = pendingFor(f, "Full name");
  assert.equal(proposal.suggestion.decision, "supersede"); assert.equal(proposal.suggestion.entryId, "name");
  w.decide(proposal, "supersede", { entryId: "name" });
  const entry = f.effective().entries.find(row => row.id === "name");
  assert.equal(entry.origin, "user_confirmed"); assert.equal(entry.status, "ready"); assert.equal(entry.staleSections, undefined);
  assert.equal(lookupApplicationQa(f.effective(), { question: "Full name" }).canUseDirectly, true);
  assert.equal(applicationQaInfo(f.root, f.paths.kb).stale, 2);
  await f.controller.pause(true);
});

test("new questions, new wordings of a known answer, sensitive facts and dismissals each take their own path", async () => {
  const f = fixture(); const w = await started(f);
  w.propose([
    { question: "What is your preferred working language?", value: "English", replyQuote: "English is fine.", factKind: "stable", category: "preferences", conditions: ["Fictional preference."], countries: ["US"] },
    { question: "Candidate name exactly as shown on your ID", value: "Fictional Candidate", replyQuote: "Use my usual name.", factKind: "stable", category: "identity", conditions: ["Fictional identity."], matchedEntryId: "name" },
    { question: "Gender identity", value: "Prefer not to say", replyQuote: "Prefer not to say.", factKind: "sensitive", category: "eeo", conditions: ["Optional fictional EEO."] },
    { question: "Preferred nickname", value: "Fic", replyQuote: "Call me Fic.", factKind: "stable", category: "identity", conditions: ["Fictional nickname."] },
  ]);
  const [language, aliasFor, sensitive, nickname] = ["What is your preferred working language?", "Candidate name exactly as shown on your ID", "Gender identity", "Preferred nickname"]
    .map(question => pendingFor(f, question));
  assert.equal(language.suggestion.decision, "create");
  assert.equal(aliasFor.suggestion.decision, "alias"); assert.equal(aliasFor.suggestion.entryId, "name");
  assert.equal(sensitive.suggestion.decision, "create");

  w.decide(language, "create");
  const created = f.effective().entries.find(row => row.origin === "user_confirmed");
  assert.match(created.id, /^confirmed_what_is_your_preferred_working_language/); assert.deepEqual(created.countries, ["US"]);
  assert.equal(lookupApplicationQa(f.effective(), { question: "What is your preferred working language?", country: "US" }).canUseDirectly, true);
  assert.equal(lookupApplicationQa(f.effective(), { question: "What is your preferred working language?", country: "CA" }).canUseDirectly, false);
  assert.throws(() => w.decide(nickname, "alias", { entryId: "name" }), /答案相同/);

  w.decide(aliasFor, "alias", { entryId: "name" });
  const name = f.effective().entries.find(row => row.id === "name");
  assert.ok(name.questions.includes("Candidate name exactly as shown on your ID")); assert.equal(name.confirmedAliases.length, 1);
  assert.equal(lookupApplicationQa(f.effective(), { question: "Candidate name exactly as shown on your ID" }).canUseDirectly, true);
  w.decide(pendingFor(f, "Gender identity"), "create");
  assert.equal(f.effective().entries.find(row => row.sensitive === true).category, "eeo");

  const before = readFileSync(f.paths.ledger, "utf8");
  w.decide(nickname, "dismiss");
  assert.equal(readFileSync(f.paths.ledger, "utf8"), before);
  assert.equal(qaOverview(f.root).pending.length, 0);
  // A proposed wording that the bank already owns is never added twice.
  w.propose([{ question: "Full name", value: "Someone Else", replyQuote: "No, use Someone Else.", factKind: "stable", category: "identity", conditions: ["Fictional."] }]);
  const duplicate = pendingFor(f, "Full name");
  assert.equal(duplicate.suggestion.decision, "supersede");
  assert.throws(() => w.decide(duplicate, "create"), /已有这个问法/);
  await f.controller.pause(true);
});

test("the ledger is tamper-evident and a hand-edited bank cannot claim the user's confirmation", async () => {
  const f = fixture(); const w = await started(f);
  w.propose([startProposal(), { question: "Preferred nickname", value: "Fic", replyQuote: "Call me Fic.", factKind: "stable", category: "identity", conditions: ["Fictional."] }]);
  w.decide(pendingFor(f, "When can you start?"), "supersede", { entryId: "start" });
  w.decide(pendingFor(f, "Preferred nickname"), "create");
  const original = readFileSync(f.paths.ledger, "utf8");
  assert.equal(original.trim().split("\n").length, 2);
  const broken = text => { writeFileSync(f.paths.ledger, text); assert.throws(() => f.effective(), /账本/); assert.equal(applicationQaInfo(f.root, f.paths.kb).usable, false); };
  broken(original.replace("2027-01-04", "2028-02-02"));
  broken(original.split("\n").slice(1).join("\n"));
  broken(original.split("\n").filter(Boolean).reverse().join("\n"));
  writeFileSync(f.paths.ledger, original);
  assert.equal(f.effective().entries.filter(row => row.origin === "user_confirmed").length, 2);
  const bank = JSON.parse(readFileSync(f.paths.bank, "utf8"));
  const knowledge = readFileSync(f.paths.kb, "utf8");
  bank.entries[0].origin = "user_confirmed";
  assert.throws(() => validateApplicationQa(bank, knowledge), /不能包含用户确认/);
  delete bank.entries[0].origin; bank.entries[0].confirmedAliases = [{ question: "Name", ledgerId: "lg_forged" }];
  assert.throws(() => validateApplicationQa(bank, knowledge), /不能包含用户确认/);
  await f.controller.pause(true);
});

test("confirmed answers expire on their review date and can be stopped without rewriting history", async () => {
  const f = fixture(); const w = await started(f);
  w.propose([startProposal()]);
  w.decide(pendingFor(f, "When can you start?"), "supersede", { entryId: "start" });
  assert.equal(lookupApplicationQa(f.effective(), { question: "When can you start?" }, "2026-10-15").canUseDirectly, true);
  const expired = lookupApplicationQa(f.effective(), { question: "When can you start?" }, qaReviewDate("availability"));
  assert.equal(expired.canUseDirectly, false); assert.equal(expired.candidates[0].shortAnswer, null);
  const before = readFileSync(f.paths.ledger, "utf8");
  expireConfirmedAnswer(f.root, "start");
  const after = readFileSync(f.paths.ledger, "utf8");
  assert.ok(after.startsWith(before)); assert.equal(after.trim().split("\n").length, 2);
  assert.equal(lookupApplicationQa(f.effective(), { question: "When can you start?" }).canUseDirectly, false);
  assert.throws(() => expireConfirmedAnswer(f.root, "name"), /没有这条已确认/);
  await f.controller.pause(true);
});

test("a running queue sees answers confirmed after it froze its bank, without invalidating its resumes or frozen files", async () => {
  const f = fixture(); const before = applicationMaterials(f.root);
  const w = await started(f, { materials: before });
  const fingerprint = w.queue.frozen.materials.fingerprint;
  assert.equal(w.answer({ question: "When can you start?" }).canUseDirectly, false);
  w.propose([startProposal()]);
  w.decide(pendingFor(f, "When can you start?"), "supersede", { entryId: "start" });
  assert.equal(f.controller.syncQaOverlay(), true);
  assert.ok(existsSync(join(w.dir, "qa-overlay.jsonl")));
  const found = w.answer({ question: "When can you start?" });
  assert.equal(found.canUseDirectly, true); assert.equal(found.candidates[0].shortAnswer, "2027-01-04");
  // The overlay is outside the frozen files, the fingerprint and the notes that resume reuse is keyed on.
  assert.doesNotThrow(() => assertFrozenMaterials(w.queue.frozen));
  assert.equal(f.controller.active.frozen.materials.fingerprint, fingerprint);
  assert.notEqual(applicationMaterials(f.root).fingerprint, fingerprint);
  // The worker cannot use the overlay to forge a confirmation: any edit breaks its hash chain.
  const overlay = join(w.dir, "qa-overlay.jsonl"); const text = readFileSync(overlay, "utf8");
  writeFileSync(overlay, text.replace("2027-01-04", "2030-01-01"));
  const forged = w.answer({ question: "When can you start?" });
  assert.equal(forged.match, "unavailable"); assert.match(forged.reason, /账本/);
  writeFileSync(overlay, text);
  assert.equal(w.answer({ question: "When can you start?" }).canUseDirectly, true);
  // A queue started before the confirmation cannot be restarted on stale materials; the next one freezes the ledger itself.
  await f.controller.pause(true);
  await assert.rejects(f.controller.start(["priority"].map(f.selection), "codex", "", before), /问答库.*变化/);
  await f.controller.start(["priority"].map(f.selection), "codex", "", applicationMaterials(f.root));
  const next = f.controller.active;
  assert.ok(next.frozen.applicationQaLedgerPath.startsWith(join(f.root, "runs", next.id)));
  assert.ok(!existsSync(join(f.root, "runs", next.id, "qa-overlay.jsonl")));
  const item = next.items.find(row => row.id === next.currentId);
  const answer = applicationCommand("answer", join(f.root, "runs", next.id), (() => {
    const path = join(f.root, "runs", next.id, item.id, "question.json"); writeApplicationJson(path, { question: "When can you start?" }); return path;
  })(), { AUTO_JOB_APPLICATION_TOKEN: item.token });
  assert.equal(answer.candidates[0].shortAnswer, "2027-01-04");
  await f.controller.pause(true);
});

const GENDER = "With which of the following gender categories do you identify?";
const ARMED = "Have you served in the Armed Forces?";
async function confirmed(f, w, proposals) {
  w.propose(proposals);
  for (const proposal of proposals) w.decide(pendingFor(f, proposal.question), "create");
}

test("a new wording of a known fact is offered as a peer's new wording, but only the agent's hint preselects it", async () => {
  const f = fixture(); const w = await started(f);
  await confirmed(f, w, [eeoProposal("Gender", "Male"), eeoProposal("Are you Hispanic/Latino?", "No"), eeoProposal("Do you identify as LGBTQ+?", "No")]);
  // The proposing agent invents its own category label, so the peer is found through the sensitive flag.
  w.propose([eeoProposal(GENDER, "Male", { category: "self_identification" }), eeoProposal(ARMED, "No", { category: "self_identification" })]);
  const gender = pendingFor(f, GENDER); const armed = pendingFor(f, ARMED);
  assert.deepEqual(gender.related.map(row => [row.id, row.match, row.sameAnswer]), [["confirmed_gender", "peer", true]]);
  assert.equal(gender.suggestion.decision, "create"); assert.match(gender.suggestion.why, /同类、答案相同/);
  // Several entries answer "No": none of them is evidence of the same question.
  assert.deepEqual(armed.related.map(row => row.id).sort(), ["confirmed_are_you_hispanic_latino", "confirmed_do_you_identify_as_lgbtq"].sort());
  assert.equal(armed.suggestion.decision, "create");
  // A different answer is no peer, and an exact wording keeps its own replace flow without peers.
  w.propose([eeoProposal(GENDER, "Female", { category: "self_identification" }), eeoProposal("Gender", "Female")]);
  assert.deepEqual(pendingFor(f, GENDER).related, []);
  assert.deepEqual(pendingFor(f, "Gender").related.map(row => row.match), ["exact"]);
  // The agent says which entry holds the fact: that preselects the new wording.
  w.propose([eeoProposal(GENDER, "Male", { category: "self_identification", matchedEntryId: "confirmed_gender" })]);
  const hinted = pendingFor(f, GENDER);
  assert.deepEqual([hinted.suggestion.decision, hinted.suggestion.entryId], ["alias", "confirmed_gender"]);
  assert.deepEqual(hinted.related.map(row => row.match), ["hinted"]);
  w.decide(hinted, "alias", { entryId: "confirmed_gender" });
  assert.ok(f.effective().entries.find(row => row.id === "confirmed_gender").questions.includes(GENDER));
  // Choosing a peer by hand works the same way, and its answer must still match.
  w.propose([eeoProposal(ARMED, "No", { category: "self_identification" })]);
  assert.throws(() => w.decide(pendingFor(f, ARMED), "alias", { entryId: "confirmed_gender" }), /答案相同/);
  w.decide(pendingFor(f, ARMED), "alias", { entryId: "confirmed_are_you_hispanic_latino" });
  await f.controller.pause(true);
});

test("a differently worded question gets the category's entries to judge by meaning; exact matches are unchanged", async () => {
  const f = fixture(); const w = await started(f);
  await confirmed(f, w, [eeoProposal("Gender", "Male"), eeoProposal(GENDER, "Male", { category: "self_identification" })]);
  const bank = f.effective();
  const none = lookupApplicationQa(bank, { question: ARMED });
  assert.equal(none.match, "none"); assert.equal(none.categories.fixture, 3); assert.equal(none.categories.eeo, 1);
  assert.equal(none.categoryEntries, undefined); assert.match(none.reason, /category/);
  const listed = lookupApplicationQa(bank, { question: ARMED, category: "EEO" });
  assert.equal(listed.categories, undefined);
  assert.deepEqual(listed.categoryEntries.map(row => row.id).sort(), ["confirmed_gender", "confirmed_with_which_of_the_following_gender"].sort());
  assert.deepEqual(listed.categoryEntries[0], { id: listed.categoryEntries[0].id, category: listed.categoryEntries[0].category, status: "ready",
    questions: listed.categoryEntries[0].questions, shortAnswer: "Male", sensitive: true });
  // An entry waiting for confirmation is listed without an answer.
  const pending = lookupApplicationQa(bank, { question: ARMED, category: "fixture" }).categoryEntries.find(row => row.id === "start");
  assert.equal(pending.status, "needs_confirmation"); assert.equal(pending.shortAnswer, null);
  const exact = lookupApplicationQa(bank, { question: "Gender", category: "eeo" });
  assert.equal(exact.match, "exact"); assert.equal(exact.categories, undefined); assert.equal(exact.categoryEntries, undefined);
  assert.throws(() => lookupApplicationQa(bank, { question: ARMED, category: " " }), /category/);
  // The worker's own command sees it through the queue's overlay.
  assert.equal(f.controller.syncQaOverlay(), true);
  assert.equal(w.answer({ question: ARMED, category: "eeo" }).categoryEntries.length, 2);
  await f.controller.pause(true);
});

test("a duplicate confirmed entry is removed for good; its wordings can move to the entry with the same answer, history stays", async () => {
  const f = fixture(); const w = await started(f);
  await confirmed(f, w, [eeoProposal("Gender", "Male"), eeoProposal(GENDER, "Male", { category: "self_identification" }), eeoProposal(ARMED, "No")]);
  const [kept, duplicate, other] = ["confirmed_gender", "confirmed_with_which_of_the_following_gender", "confirmed_have_you_served_in_the_armed"];
  const before = readFileSync(f.paths.ledger, "utf8");
  // Only the user's confirmed entries can go, and only into a usable entry that holds the same answer. Refusals write nothing.
  assert.throws(() => retireConfirmedAnswer(f.root, "name"), /没有这条已确认/);
  assert.throws(() => retireConfirmedAnswer(f.root, duplicate, other), /答案相同/);
  assert.throws(() => retireConfirmedAnswer(f.root, duplicate, duplicate), /答案相同/);
  assert.throws(() => retireConfirmedAnswer(f.root, duplicate, "nothing"), /答案相同/);
  assert.throws(() => retireConfirmedAnswer(f.root, duplicate, "start"), /答案相同/);
  assert.equal(readFileSync(f.paths.ledger, "utf8"), before);

  const result = retireConfirmedAnswer(f.root, duplicate, kept);
  assert.deepEqual(result.moved, [GENDER]); assert.equal(result.ledgerIds.length, 2);
  const after = readFileSync(f.paths.ledger, "utf8");
  assert.ok(after.startsWith(before)); assert.equal(after.trim().split("\n").length, before.trim().split("\n").length + 2);
  const bank = f.effective();
  assert.equal(bank.entries.some(row => row.id === duplicate), false);
  const survivor = bank.entries.find(row => row.id === kept);
  assert.deepEqual(survivor.questions, ["Gender", GENDER]); assert.equal(survivor.confirmedAliases.length, 1);
  const found = lookupApplicationQa(bank, { question: GENDER });
  assert.equal(found.canUseDirectly, true); assert.equal(found.candidates[0].id, kept);

  // Without a target the wordings simply go, and the question is unknown again.
  retireConfirmedAnswer(f.root, other);
  assert.equal(lookupApplicationQa(f.effective(), { question: ARMED }).match, "none");
  // A running queue sees both removals through its overlay.
  assert.equal(f.controller.syncQaOverlay(), true);
  assert.equal(w.answer({ question: GENDER }).candidates[0].id, kept);
  assert.equal(w.answer({ question: ARMED }).match, "none");
  // The removal is part of the tamper-evident chain: changing or dropping it invalidates the ledger.
  const text = readFileSync(f.paths.ledger, "utf8");
  for (const broken of [text.replace('"action":"retire"', '"action":"supersede"'), text.split("\n").filter(line => !line.includes('"action":"retire"')).join("\n")]) {
    writeFileSync(f.paths.ledger, broken); assert.throws(() => f.effective(), /账本/);
  }
  writeFileSync(f.paths.ledger, text);
  await f.controller.pause(true);
});

test("HTTP: the page's origin is required to confirm or stop an answer; the worker's own token is not enough", async () => {
  const f = fixture();
  const app = createApp({ root: f.root, port: 4231, applicationLaunch: async () => {} });
  if (!app.server.listening) await once(app.server, "listening");
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    await app.applications.start(["priority"].map(f.selection), "codex", "", applicationMaterials(f.root));
    const queue = app.applications.active; const item = queue.items.find(row => row.id === queue.currentId);
    const env = { AUTO_JOB_APPLICATION_TOKEN: item.token }; const dir = join(f.root, "runs", queue.id);
    const input = applicationCommand("context", dir, null, env);
    const path = join(input.workDir, "proposal.json"); writeApplicationJson(path, [startProposal()]);
    applicationCommand("propose", dir, path, env);
    const overview = await (await fetch(`${base}/api/applications/qa`)).json();
    assert.equal(overview.pending.length, 1);
    const body = { queueId: queue.id, itemId: item.id, proposalId: overview.pending[0].proposalId, sha256: overview.pending[0].sha256, decision: "supersede", entryId: "start" };
    assert.equal((await post("/api/applications/qa/decide", body, {})).status, 403);
    assert.equal((await post("/api/applications/qa/decide", body, { origin: "https://employer.example" })).status, 403);
    assert.equal((await post("/api/applications/qa/decide", { ...body, sha256: "0".repeat(64) })).status, 409);
    assert.ok(!existsSync(join(f.root, APPLICATION_QA_LEDGER)));
    const decided = await post("/api/applications/qa/decide", body);
    assert.equal(decided.status, 200);
    const reply = await decided.json();
    assert.equal(reply.qa.confirmed.length, 1); assert.equal(reply.qa.pending.length, 0);
    // The running queue's overlay was refreshed by the same click.
    assert.ok(existsSync(join(dir, "qa-overlay.jsonl")));
    assert.equal((await post("/api/applications/qa/expire", { entryId: "start" }, {})).status, 403);
    assert.equal((await post("/api/applications/qa/expire", { entryId: "nothing" })).status, 409);
    assert.equal((await post("/api/applications/qa/expire", { entryId: "start" })).status, 200);
    // A stopped answer can be deleted for good, by the page's click only; a bank entry the user never confirmed cannot.
    assert.equal((await post("/api/applications/qa/retire", { entryId: "start" }, {})).status, 403);
    assert.equal((await post("/api/applications/qa/retire", { entryId: "name" })).status, 409);
    const retired = await post("/api/applications/qa/retire", { entryId: "start" });
    assert.equal(retired.status, 200); assert.equal((await retired.json()).qa.confirmed.length, 0);
  } finally { await app.close(); }
});

const manualEntry = (overrides = {}) => ({ question: "Are you willing to relocate?", value: "Yes, within the United States.", factKind: "stable",
  category: "preferences", conditions: ["Fictional preference."], ...overrides });

test("an answer typed in by hand is saved as the user's own confirmation, without a proposal or touching the bank file", async () => {
  const f = fixture();
  const bankBytes = readFileSync(f.paths.bank); const kbBytes = readFileSync(f.paths.kb);
  const done = addManualQaEntry(f.root, manualEntry({ countries: ["us"] }));
  assert.equal(done.action, "create"); assert.match(done.entryId, /^confirmed_are_you_willing_to_relocate/);
  const entry = f.effective().entries.find(row => row.id === done.entryId);
  assert.equal(entry.origin, "user_confirmed"); assert.equal(entry.status, "ready"); assert.deepEqual(entry.countries, ["US"]);
  assert.equal(entry.shortAnswer, "Yes, within the United States."); assert.equal(entry.longAnswer, entry.shortAnswer);
  assert.equal(entry.reviewOn, undefined); assert.equal(entry.sources[0].quote, "用户在界面手动添加。");
  const record = JSON.parse(readFileSync(f.paths.ledger, "utf8").trim());
  assert.equal(record.reply.manual, true); assert.equal(record.proposal, null); assert.equal(record.reply.queueId, null);
  assert.equal(lookupApplicationQa(f.effective(), { question: "Are you willing to relocate?", country: "US" }).canUseDirectly, true);
  assert.equal(qaOverview(f.root).confirmed.length, 1);
  assert.deepEqual(readFileSync(f.paths.bank), bankBytes); assert.deepEqual(readFileSync(f.paths.kb), kbBytes);
  // Optional fields fall back to safe defaults, and facts that change get their default review date.
  const dated = addManualQaEntry(f.root, { question: "Salary expectation", value: "USD 150,000", factKind: "compensation" });
  const saved = f.effective().entries.find(row => row.id === dated.entryId);
  assert.equal(saved.category, "other"); assert.equal(saved.reviewOn, qaReviewDate("compensation")); assert.match(saved.conditions[0], /by hand/);
});

test("a hand-typed answer is refused when unsafe or incomplete, and the ledger stays as it was", async () => {
  const f = fixture();
  const refused = (overrides, pattern) => assert.throws(() => addManualQaEntry(f.root, manualEntry(overrides)), pattern);
  refused({ question: "  " }, /问题/); refused({ value: "" }, /答案/); refused({ factKind: "forever" }, /事实类型/);
  refused({ factKind: "job_specific" }, /职位专属/); refused({ countries: ["usa"] }, /countries/);
  refused({ question: "Enter the one-time verification code" }, /认证信息/); refused({ value: "123-45-6789" }, /标识信息/);
  refused({ longAnswer: "Card 4111 1111 1111 1111" }, /标识信息/);
  refused({ factKind: "availability", reviewOn: "2020-01-01" }, /复核日期/);
  refused({ factKind: "stable", reviewOn: "tomorrow" }, /复核日期/);
  assert.doesNotThrow(() => addManualQaEntry(f.root, manualEntry({ question: "Gender identity", factKind: "sensitive" })));
  assert.equal(readFileSync(f.paths.ledger, "utf8").trim().split("\n").length, 1);
});

test("a question the bank already owns is replaced only when the page names that entry", async () => {
  const f = fixture();
  assert.deepEqual(matchQaQuestion(f.root, ""), { usable: true, exact: null, related: [] });
  const match = matchQaQuestion(f.root, "When can you start?");
  assert.equal(match.usable, true); assert.equal(match.exact.id, "start"); assert.equal(match.exact.status, "needs_confirmation");
  assert.equal(match.exact.shortAnswer, null);
  assert.equal(matchQaQuestion(f.root, "Brand new question about hobbies").exact, null);
  assert.throws(() => addManualQaEntry(f.root, manualEntry({ question: "When can you start?", factKind: "availability" })), /已有这个问法.*start/);
  assert.throws(() => addManualQaEntry(f.root, manualEntry({ question: "When can you start?", factKind: "availability", replaceEntryId: "name" })), /已有这个问法/);
  assert.throws(() => addManualQaEntry(f.root, manualEntry({ replaceEntryId: "start" })), /不存在/);
  assert.ok(!existsSync(f.paths.ledger));
  const done = addManualQaEntry(f.root, manualEntry({ question: "When can you start?", value: "2027-03-01", factKind: "availability", replaceEntryId: "start" }));
  assert.equal(done.action, "supersede"); assert.equal(done.entryId, "start");
  const entry = f.effective().entries.find(row => row.id === "start");
  assert.equal(entry.origin, "user_confirmed"); assert.equal(entry.shortAnswer, "2027-03-01"); assert.equal(entry.reviewOn, qaReviewDate("availability"));
  assert.equal(lookupApplicationQa(f.effective(), { question: "When can you start?" }).canUseDirectly, true);
  assert.equal(matchQaQuestion(f.root, "when can you start").exact.shortAnswer, "2027-03-01");
  // The same wording again replaces the user's own answer, and stopping it still works on a hand-typed entry.
  addManualQaEntry(f.root, manualEntry({ question: "When can you start?", value: "2027-04-01", factKind: "availability", replaceEntryId: "start" }));
  assert.equal(f.effective().entries.find(row => row.id === "start").shortAnswer, "2027-04-01");
  expireConfirmedAnswer(f.root, "start");
  assert.equal(lookupApplicationQa(f.effective(), { question: "When can you start?" }).canUseDirectly, false);
});

test("HTTP: adding an answer by hand needs the page's origin, and a conflict is reported instead of overwriting", async () => {
  const f = fixture();
  const app = createApp({ root: f.root, port: 4232, applicationLaunch: async () => {} });
  if (!app.server.listening) await once(app.server, "listening");
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, body, headers = { origin: base }) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post("/api/applications/qa/add", manualEntry(), {})).status, 403);
    assert.equal((await post("/api/applications/qa/add", manualEntry(), { origin: "https://employer.example" })).status, 403);
    assert.ok(!existsSync(f.paths.ledger));
    const added = await post("/api/applications/qa/add", manualEntry());
    assert.equal(added.status, 200);
    const reply = await added.json();
    assert.equal(reply.result.action, "create"); assert.equal(reply.qa.confirmed.length, 1);
    const again = await post("/api/applications/qa/add", manualEntry({ value: "No." }));
    assert.equal(again.status, 409); assert.match((await again.json()).error, /已有这个问法/);
    assert.equal((await post("/api/applications/qa/add", manualEntry({ question: "Pick a password" }))).status, 409);
    const match = await (await fetch(`${base}/api/applications/qa/match?question=${encodeURIComponent("Are you willing to relocate?")}`)).json();
    assert.equal(match.exact.id, reply.result.entryId);
    assert.equal(readFileSync(f.paths.ledger, "utf8").trim().split("\n").length, 1);
  } finally { await app.close(); }
});
