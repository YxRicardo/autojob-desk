#!/usr/bin/env node
// The agent's browser server: Playwright MCP (node_modules/@playwright/mcp/cli.js), run in this process with two changes
// that keep the agent's Chrome window usable for the user, who may take a job over in it (手动填写):
// - The page follows the window. browser_resize, and page.setViewportSize in browser_run_code, would fix the page at the
//   given size whatever the window does: at 1280x2400 the page has nothing left to scroll and its lower part lies below
//   the screen, out of the user's reach. Both are refused.
// - Playwright MCP catches every file chooser, so the agent can answer it with browser_file_upload; a click on an upload
//   button then opens nothing. Once the UI server writes the handover file (the user took the job over and the agent has
//   stopped), file choosers open the normal dialog again, on every page.
// - The agent's window opens minimized (scripts/browser-window.cjs, the browser.initPage hook in ui/agent.mjs), so opening
//   the browser does not pull the user away from their work. The handover restores its windows, as Windows allows.
//
//   node scripts/browser-mcp.mjs [--handover-file <path>] <Playwright MCP arguments>
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { showWindows } from "./browser-window.cjs";

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MCP_CLI = join(CODE_ROOT, "node_modules", "@playwright", "mcp", "cli.js");

export const RESIZE_REFUSED = "Resizing is turned off in this project: the user may take the job over in this same window, and a "
  + "fixed page size stops the page from scrolling there. Keep the window as it is. When a sticky header or footer covers a field, "
  + "scroll the field to the middle first (browser_evaluate on it: el => el.scrollIntoView({ block: 'center' })). To see more of a "
  + "form, scroll the page or the form's own scroll container and take another screenshot.";

/**
 * Patches Playwright's server-side Page class, which every connection in this process goes through. Returns handOver(),
 * which stops file chooser interception on every open page and on any page opened later.
 */
export function guardPages(Page) {
  const pages = new Set();
  let handedOver = false;
  const { fileChooserIntercepted, _setFileChooserInterceptedBy: setInterceptedBy } = Page.prototype;
  Page.prototype.setViewportSize = async function () {
    throw new Error(RESIZE_REFUSED);
  };
  Page.prototype.fileChooserIntercepted = function () {
    return !handedOver && fileChooserIntercepted.call(this);
  };
  // Playwright MCP subscribes each page it opens, so this sees every page whose file choosers it catches.
  Page.prototype._setFileChooserInterceptedBy = function (enabled, by) {
    if (!pages.has(this)) {
      pages.add(this);
      this.once("close", () => pages.delete(this));
    }
    return setInterceptedBy.call(this, enabled, by);
  };
  return async function handOver() {
    if (handedOver) return;
    handedOver = true;
    await Promise.all([...pages].map(page => page.delegate.updateFileChooserInterception().catch(() => { /* A closing page. */ })));
  };
}

/** Hands the browser over once the file exists; it is polled because the UI server writes it while this process runs. */
export function watchHandover(path, handOver) {
  if (existsSync(path)) {
    void handOver();
    return;
  }
  watchFile(path, { interval: 500, persistent: false }, current => {
    if (!current.mtimeMs) return;
    unwatchFile(path);
    void handOver();
  });
}

function main(argv) {
  const args = [...argv];
  const at = args.indexOf("--handover-file");
  const handoverFile = at === -1 ? null : args.splice(at, 2)[1];
  // Resolved from cli.js, so the patched class is the one Playwright MCP loads.
  const require = createRequire(MCP_CLI);
  const handOver = guardPages(require("playwright-core/lib/coreBundle").server.Page);
  if (handoverFile) watchHandover(resolve(handoverFile), async () => { await handOver(); await showWindows(); });
  process.argv = [process.argv[0], MCP_CLI, ...args];
  require(MCP_CLI);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] !== "--antigravity-session") {
    main(args);
  } else if (process.env.AUTO_JOB_AGY_SESSION === "browser" && process.env.AUTO_JOB_AGY_BROWSER_ARGS) {
    main(JSON.parse(process.env.AUTO_JOB_AGY_BROWSER_ARGS));
  }
}
