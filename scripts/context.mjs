// Profile files shared by the web UI and agent context listing.
// Searches use the newest resume only; reference files remain available for other workflows.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export const RESUME_DIR_NAME = "resume";
export const REFERENCE_DIR_NAME = "reference";
export const RESUME_EXTENSIONS = [".pdf", ".docx", ".txt", ".md"];
export const REFERENCE_EXTENSIONS = [".txt", ".md"];

// Keep file-count and filename constraints; reference content has no character-count limit.
export const REFERENCE_LIMITS = { maxFiles: 10, nameMaxChars: 100 };

function filesIn(dir, extensions) {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && extensions.includes(extname(entry.name).toLowerCase()))
    .map((entry) => {
      const stat = statSync(join(dir, entry.name));
      return { name: entry.name, size: stat.size, updatedAt: stat.mtime.toISOString() };
    });
}

/** Newest first: the first one is the resume the agent reads. */
export function listResumes(root) {
  return filesIn(join(root, RESUME_DIR_NAME), RESUME_EXTENSIONS).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
}

/** Oldest first, so the list keeps the order the user added the files in. */
export function listReference(root) {
  const dir = join(root, REFERENCE_DIR_NAME);
  return filesIn(dir, REFERENCE_EXTENSIONS)
    .map((file) => {
      // Editors on Windows like to prepend a BOM.
      const content = readFileSync(join(dir, file.name), "utf8").replace(/^\uFEFF/, "").trim();
      return { ...file, content, chars: content.length };
    })
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
}

export function hasContext(root) {
  return listResumes(root).length > 0 || listReference(root).length > 0;
}

/** Reference files alone are not context for a new search. */
export function hasSearchContext(root) {
  return listResumes(root).length > 0;
}
