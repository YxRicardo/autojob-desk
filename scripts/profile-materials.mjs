import { readFileSync } from "node:fs";
import { extname, join } from "node:path";

export const MATERIALS_CONFIG = "application-materials.json";
export const DEFAULT_RESUME = "Resume.pdf";
export const DEFAULT_KNOWLEDGE_BASE = "knowledge-base.md";

function filename(value, extensions, field) {
  if (typeof value !== "string" || value !== value.trim() || /[<>:"/\\|?*\x00-\x1f]/.test(value)
    || value.startsWith(".") || !extensions.includes(extname(value).toLowerCase())) {
    throw new Error(`${MATERIALS_CONFIG}: ${field} must be a filename with extension ${extensions.join(" or ")}.`);
  }
  return value;
}

export function applicationProfile(root) {
  const configPath = join(root, MATERIALS_CONFIG);
  let config = {};
  try { config = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) { if (error.code !== "ENOENT") throw new Error(`Cannot read ${MATERIALS_CONFIG}: ${error.message}`); }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${MATERIALS_CONFIG} must be a JSON object.`);
  const resumeFile = config.resumeFile === undefined ? DEFAULT_RESUME : filename(config.resumeFile, [".pdf"], "resumeFile");
  const knowledgeBaseLocation = config.knowledgeBase === undefined
    ? DEFAULT_KNOWLEDGE_BASE
    : `local/${filename(config.knowledgeBase, [".md", ".txt"], "knowledgeBase")}`;
  return { resumePath: join(root, "resume", resumeFile), knowledgeBasePath: join(root, knowledgeBaseLocation), knowledgeBaseLocation };
}
