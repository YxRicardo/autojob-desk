// Per-job resume artifacts. These helpers never access the network or change screening verdicts.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { APPLICATION_QA, APPLICATION_QA_LEDGER, applicationQaInfo } from "./application-qa.mjs";
import { applicationProfile, MATERIALS_CONFIG } from "./profile-materials.mjs";

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_DIR = join(CODE_ROOT, "skills", "tailor-resume");
const SKILL_FILES = ["SKILL.md", "references/artifacts.md"];
export const digest = value => createHash("sha256").update(value).digest("hex");
export const fileDigest = path => digest(readFileSync(path));
const objectDigest = value => digest(JSON.stringify(value));
export function resumePython() {
  if (process.env.AUTO_JOB_PYTHON) return process.env.AUTO_JOB_PYTHON;
  const bundled = join(homedir(), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "python", "python.exe");
  return existsSync(bundled) ? bundled : "python";
}

export function insideFile(dir, path) {
  const base = realpathSync(dir);
  const target = realpathSync(resolve(path));
  const rel = relative(base, target);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(target).isFile()) {
    throw new Error("文件必须位于当前任务目录内，不能使用其他职位或目录外的文件。");
  }
  return target;
}
function metadata(path) {
  const stat = statSync(path);
  if (!stat.isFile() || !stat.size) throw new Error(`材料为空或不是文件：${basename(path)}`);
  return { name: basename(path), size: stat.size, updatedAt: stat.mtime.toISOString(), sha256: fileDigest(path) };
}
/** Every file applicationMaterials reads: its result holds while none of them changes. */
export function applicationMaterialsSources(root) {
  const sources = [join(root, MATERIALS_CONFIG), ...SKILL_FILES.map(file => join(SKILL_DIR, file)),
    join(CODE_ROOT, "scripts", "resume-artifacts.py"), join(root, APPLICATION_QA), join(root, APPLICATION_QA_LEDGER)];
  try {
    const profile = applicationProfile(root);
    sources.push(profile.resumePath, profile.knowledgeBasePath);
  } catch { /* applicationMaterials shows the configuration error. */ }
  return sources;
}
export function applicationMaterials(root, profile) {
  try {
    const { resumePath, knowledgeBasePath, knowledgeBaseLocation } = profile ?? applicationProfile(root);
    insideFile(root, resumePath);
    insideFile(root, knowledgeBasePath);
    const resume = metadata(resumePath);
    const knowledgeBase = { ...metadata(knowledgeBasePath), location: knowledgeBaseLocation };
    const skillHash = objectDigest(SKILL_FILES.map(file => [file, fileDigest(join(SKILL_DIR, file))]));
    const rendererHash = fileDigest(join(CODE_ROOT, "scripts", "resume-artifacts.py"));
    const questionBank = applicationQaInfo(root, knowledgeBasePath);
    return { ready: true, resume, knowledgeBase, skillHash, rendererHash, questionBank,
      fingerprint: objectDigest([resume.name, resume.sha256, knowledgeBase.location, knowledgeBase.sha256, skillHash, rendererHash,
        questionBank.sha256 ?? null, questionBank.ledgerSha256 ?? null]) };
  } catch (error) {
    return { ready: false, error: `请按 README 配置投递底稿和知识库。${error.message}` };
  }
}
export function freezeResumeMaterials(root, dir, writeJson) {
  const profile = applicationProfile(root);
  const materials = applicationMaterials(root, profile);
  if (!materials.ready) throw new Error(materials.error);
  const target = join(dir, "materials");
  mkdirSync(join(target, "skill", "references"), { recursive: true });
  const resumePath = join(target, materials.resume.name);
  // Keep the knowledge base in a separate folder from queue metadata and the uploaded PDF.
  mkdirSync(join(target, "profile"), { recursive: true });
  const knowledgeBasePath = join(target, "profile", materials.knowledgeBase.name);
  copyFileSync(insideFile(root, profile.resumePath), resumePath);
  copyFileSync(insideFile(root, profile.knowledgeBasePath), knowledgeBasePath);
  const applicationQaPath = materials.questionBank.available ? join(target, APPLICATION_QA) : null;
  if (applicationQaPath) copyFileSync(join(root, APPLICATION_QA), applicationQaPath);
  // The ledger of answers the user confirmed travels with the bank; answers confirmed later reach the worker through the queue's overlay.
  const applicationQaLedgerPath = applicationQaPath && materials.questionBank.ledgerSha256 ? join(target, APPLICATION_QA_LEDGER) : null;
  if (applicationQaLedgerPath) copyFileSync(join(root, APPLICATION_QA_LEDGER), applicationQaLedgerPath);
  const skillPaths = SKILL_FILES.map(file => {
    const path = join(target, "skill", file);
    copyFileSync(join(SKILL_DIR, file), path);
    return path;
  });
  const rendererPath = join(target, "resume-artifacts.py");
  copyFileSync(join(CODE_ROOT, "scripts", "resume-artifacts.py"), rendererPath);
  const files = [resumePath, knowledgeBasePath, ...skillPaths, rendererPath, applicationQaPath, applicationQaLedgerPath].filter(Boolean)
    .map(path => ({ path, sha256: fileDigest(path) }));
  const frozen = { materials, resumePath, knowledgeBasePath, applicationQaPath, applicationQaLedgerPath, skillPath: skillPaths[0], skillPaths, rendererPath, files };
  assertFrozenMaterials(frozen); // Detect a source changed between listing and copying.
  writeJson(join(target, "manifest.json"), frozen);
  return frozen;
}
export function assertFrozenMaterials(frozen) {
  if (!frozen?.materials?.ready || !Array.isArray(frozen.files)) throw new Error("旧队列没有逐职位定制配置，请结束旧队列后重新勾选开始。");
  for (const file of frozen.files) if (fileDigest(file.path) !== file.sha256) throw new Error("本批次材料快照发生变化，停止投递。");
  if (fileDigest(frozen.resumePath) !== frozen.materials.resume.sha256
    || fileDigest(frozen.knowledgeBasePath) !== frozen.materials.knowledgeBase.sha256
    || (frozen.applicationQaPath && fileDigest(frozen.applicationQaPath) !== frozen.materials.questionBank?.sha256)
    || (frozen.applicationQaLedgerPath && fileDigest(frozen.applicationQaLedgerPath) !== frozen.materials.questionBank?.ledgerSha256)
    || fileDigest(frozen.rendererPath) !== frozen.materials.rendererHash
    || objectDigest(SKILL_FILES.map((file, i) => [file, fileDigest(frozen.skillPaths[i])])) !== frozen.materials.skillHash) {
    throw new Error("材料在保存副本时发生变化，请重新开始。");
  }
}
export function tailoringInputHash(queue, item) {
  assertFrozenMaterials(queue.frozen);
  if (!item.posting?.sha256 || fileDigest(item.posting.path) !== item.posting.sha256) throw new Error("请先通过 posting 命令保存并核实完整职位描述。");
  return objectDigest([item.id, item.identity, queue.frozen.materials.fingerprint, queue.notes, item.posting.sha256]);
}
// Page controls copied along with a description ("… more", "Show less") are not part of the job.
const JD_PAGE_CONTROLS = [/(?:…|\.{3})\s*(?:see\s+|show\s+|read\s+)?more\b/gi, /^[ \t]*(?:see|show|read)\s+(?:more|less)[ \t]*$/gim];
/**
 * What makes two captures of a posting the same job: title, company and description text. Whitespace, page
 * controls and the tracking parameters of the page URL differ on every re-read and never change the job.
 */
export function postingContentHash(posting) {
  const text = value => String(value ?? "").normalize("NFKC");
  const body = JD_PAGE_CONTROLS.reduce((value, pattern) => value.replace(pattern, " "), text(posting?.description))
    .replace(/\s+/g, " ").trim();
  return objectDigest([text(posting?.title).replace(/\s+/g, " ").trim(), text(posting?.company).replace(/\s+/g, " ").trim(), body]);
}
export function renderResumeArtifact(queue, item, workDir, draftPath, writeJson) {
  const inputHash = tailoringInputHash(queue, item);
  const source = insideFile(workDir, draftPath);
  // Validate JSON before allocating a version. Every new render preserves earlier versions.
  JSON.parse(readFileSync(source, "utf8").replace(/^\uFEFF/, ""));
  const version = randomUUID();
  const outDir = join(workDir, "resume", version);
  mkdirSync(outDir, { recursive: true });
  const sourcePath = join(outDir, "resume.json");
  copyFileSync(source, sourcePath);
  const proc = spawnSync(resumePython(), [queue.frozen.rendererPath, sourcePath, outDir], {
    encoding: "utf8", windowsHide: true, timeout: 90000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
  });
  if (proc.error || proc.status !== 0) throw new Error(`简历生成或检查失败：${proc.error?.message ?? proc.stderr?.trim() ?? proc.stdout?.trim()}`);
  const qa = JSON.parse(readFileSync(join(outDir, "qa.json"), "utf8"));
  const pages = Array.from({ length: qa.pageCount }, (_, i) => `page-${i + 1}.png`);
  if (!pages.length || JSON.stringify(qa.pageImages) !== JSON.stringify(pages) || !qa.textExtractable) {
    throw new Error("简历必须有可提取的文字和完整的逐页渲染图。");
  }
  const files = ["resume.pdf", "resume.json", "qa.json", ...qa.pageImages].map(name => {
    const path = insideFile(outDir, join(outDir, name));
    return { path, sha256: fileDigest(path) };
  });
  const artifact = { version, itemId: item.id, identity: item.identity, inputHash, pageCount: qa.pageCount,
    pdfPath: files[0].path, sourcePath, qaPath: files[2].path, pageImages: files.slice(3).map(f => f.path), files };
  const artifactPath = join(outDir, "artifact.json");
  writeJson(artifactPath, artifact);
  return { ...artifact, artifactPath, artifactHash: fileDigest(artifactPath) };
}
export function verifyResumeArtifact(queue, item, artifact) {
  if (!artifact || artifact.itemId !== item.id || artifact.identity !== item.identity
    || artifact.inputHash !== tailoringInputHash(queue, item)) throw new Error("专属简历与当前职位、材料或补充信息不一致，请重新定制。");
  const workDir = join(dirname(queue.resumePath), "..", item.id);
  const artifactPath = insideFile(workDir, artifact.artifactPath);
  if (fileDigest(artifactPath) !== artifact.artifactHash || !Number.isSafeInteger(artifact.pageCount) || artifact.pageCount < 1
    || !Array.isArray(artifact.files) || artifact.files.length !== 3 + artifact.pageCount) {
    throw new Error("简历版本记录发生变化，请重新生成并检查。");
  }
  for (const file of artifact.files) if (fileDigest(insideFile(workDir, file.path)) !== file.sha256) throw new Error("专属简历或检查文件发生变化，请重新生成并检查。");
  return artifact;
}
/**
 * A reviewed resume that an earlier queue registered for the same job, copied into this job's work directory when
 * nothing it was made from has changed: same job identity, frozen materials fingerprint, notes and job description
 * text, and the earlier version still passes its own checks. `earlier` lists { queue, item } pairs from other queues.
 * Returns the registered record for this item, or null so the caller tailors a fresh version as usual.
 */
export function reuseRegisteredResume(queue, item, workDir, earlier, writeJson) {
  let inputHash, wanted;
  try {
    inputHash = tailoringInputHash(queue, item); // Proves the saved description is the one on disk.
    wanted = postingContentHash(JSON.parse(readFileSync(item.posting.path, "utf8").replace(/^﻿/, "")));
  } catch { return null; }
  const found = [];
  for (const { queue: other, item: old } of earlier) {
    if (other.id === queue.id || old.identity !== item.identity || !old.tailoredResume
      || other.frozen?.materials?.fingerprint !== queue.frozen.materials.fingerprint
      || String(other.notes ?? "").trim() !== String(queue.notes ?? "").trim()) continue;
    try {
      const resume = verifiedResume(other, old); // The earlier queue's files, review and frozen materials are all unchanged.
      if (postingContentHash(JSON.parse(readFileSync(old.posting.path, "utf8").replace(/^﻿/, ""))) === wanted) found.push({ other, old, resume });
    } catch { /* A changed, damaged or missing earlier version is simply not reusable. */ }
  }
  const best = found.sort((a, b) => String(b.resume.registeredAt).localeCompare(String(a.resume.registeredAt)))[0];
  if (!best) return null;
  const { other, old, resume } = best;
  const oldDir = resolve(dirname(other.resumePath), "..", old.id);
  const version = randomUUID();
  const outDir = join(workDir, "resume", version);
  try {
    mkdirSync(outDir, { recursive: true });
    const files = resume.files.map(file => {
      const from = insideFile(oldDir, file.path);
      const to = join(outDir, basename(from));
      copyFileSync(from, to);
      if (fileDigest(to) !== file.sha256) throw new Error("复用的简历文件在复制时发生变化。");
      return { path: insideFile(outDir, to), sha256: file.sha256 };
    });
    if (new Set(files.map(file => basename(file.path))).size !== files.length) throw new Error("简历版本文件名重复。");
    const reusedFrom = { batchId: other.id, itemId: old.id, version: resume.version, registeredAt: resume.registeredAt };
    const artifact = { version, itemId: item.id, identity: item.identity, inputHash, pageCount: resume.pageCount,
      pdfPath: files[0].path, sourcePath: files[1].path, qaPath: files[2].path, pageImages: files.slice(3).map(file => file.path), files, reusedFrom };
    const artifactPath = join(outDir, "artifact.json");
    writeJson(artifactPath, artifact);
    const review = JSON.parse(readFileSync(insideFile(oldDir, resume.reviewPath), "utf8").replace(/^﻿/, ""));
    const reviewPath = join(outDir, `review-${randomUUID()}.json`);
    writeJson(reviewPath, { ...review, artifactPath, reusedFrom });
    const registered = { ...artifact, artifactPath, artifactHash: fileDigest(artifactPath), reviewPath, reviewHash: fileDigest(reviewPath),
      registeredAt: new Date().toISOString() };
    verifyResumeArtifact(queue, item, registered); // The copy must stand on its own before anything points at it.
    return registered;
  } catch {
    rmSync(outDir, { recursive: true, force: true });
    return null;
  }
}
/** A rendered version that was never registered, if every input and file it was made from is unchanged. */
export function usableDraft(queue, item) {
  try { return item.draftArtifact ? verifyResumeArtifact(queue, item, item.draftArtifact) : null; } catch { return null; }
}
export function verifiedResume(queue, item) {
  if (!(queue.version === 2 || (queue.version === 3 && queue.mode === "preview")) || !item.tailoredResume) {
    throw new Error("当前职位尚未登记通过检查的专属简历，禁止提交。");
  }
  const resume = verifyResumeArtifact(queue, item, item.tailoredResume);
  const workDir = join(dirname(queue.resumePath), "..", item.id);
  if (fileDigest(insideFile(workDir, resume.reviewPath)) !== resume.reviewHash) throw new Error("简历复核记录发生变化，请重新登记。");
  return resume;
}
