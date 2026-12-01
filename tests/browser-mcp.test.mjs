import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { guardPages, RESIZE_REFUSED, watchHandover } from "../scripts/browser-mcp.mjs";
import { createWindows } from "../scripts/browser-window.cjs";
import { agentArgs, browserArgs } from "../ui/agent.mjs";

const root = mkdtempSync(join(tmpdir(), "browser-mcp-test-"));

/** A stand-in for Playwright's server-side Page with just the parts the guard touches. */
function fakePageClass() {
  return class FakePage extends EventEmitter {
    constructor() {
      super();
      this.interceptedBy = new Set();
      this.updates = 0;
      this.delegate = { updateFileChooserInterception: async () => { this.updates++; } };
    }
    async setViewportSize() { this.resized = true; }
    fileChooserIntercepted() { return this.interceptedBy.size > 0; }
    async _setFileChooserInterceptedBy(enabled, by) {
      if (enabled) this.interceptedBy.add(by); else this.interceptedBy.delete(by);
    }
  };
}

test("the agent browser runs inside the guard, with the handover file only when one is given", () => {
  const plain = browserArgs(resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  assert.equal(plain[0], resolve("scripts", "browser-mcp.mjs"));
  assert.ok(!plain.includes("--handover-file"));
  const handoverFile = join(root, "handover");
  const args = browserArgs(resolve("."), { outputDir: join(root, "browser"), uiPort: 4321, handoverFile });
  assert.equal(args[args.indexOf("--handover-file") + 1], handoverFile);
  const claude = agentArgs("claude", root, { outputDir: join(root, "browser"), uiPort: 4321, handoverFile });
  const mcp = JSON.parse(readFileSync(claude[claude.indexOf("--mcp-config") + 1], "utf8"));
  assert.deepEqual(mcp.mcpServers.playwright.args.slice(0, 3), [resolve("scripts", "browser-mcp.mjs"), "--handover-file", handoverFile]);
  const codex = agentArgs("codex", resolve("."), { outputDir: join(root, "browser"), uiPort: 4321, handoverFile }).join(" ");
  assert.ok(codex.includes(`'--handover-file','${handoverFile}'`));
});

test("the page size cannot be fixed, and file choosers are caught until the handover", async () => {
  const Page = fakePageClass();
  const handOver = guardPages(Page);
  const page = new Page();
  await assert.rejects(page.setViewportSize({ width: 1280, height: 2400 }), error => error.message === RESIZE_REFUSED);
  assert.ok(!page.resized);
  await page._setFileChooserInterceptedBy(true, "mcp");
  assert.equal(page.fileChooserIntercepted(), true);
  const closed = new Page();
  await closed._setFileChooserInterceptedBy(true, "mcp");
  closed.emit("close");
  await handOver();
  assert.equal(page.fileChooserIntercepted(), false);
  assert.equal(page.updates, 1);
  assert.equal(closed.updates, 0);
  // A page opened after the handover is never intercepted, even when the agent's server subscribes it.
  const later = new Page();
  await later._setFileChooserInterceptedBy(true, "mcp");
  assert.equal(later.fileChooserIntercepted(), false);
  await handOver();
  assert.equal(page.updates, 1);
});

test("the handover starts when the UI server writes the file, or at once when it is already there", async () => {
  const path = join(root, "handover-later");
  let calls = 0;
  watchHandover(path, async () => { calls++; });
  await new Promise(done => setTimeout(done, 700));
  assert.equal(calls, 0);
  writeFileSync(path, new Date().toISOString());
  for (let waited = 0; calls === 0 && waited < 3000; waited += 100) await new Promise(done => setTimeout(done, 100));
  assert.equal(calls, 1);
  let early = 0;
  watchHandover(path, async () => { early++; });
  assert.equal(early, 1);
});

/** Stands in for Chrome behind the pages: a page sits in a window, and each window state change is recorded. */
function fakeChrome() {
  const commands = [];
  const states = new Map();
  return {
    commands,
    states,
    page(windowId, { failing = false } = {}) {
      const page = new EventEmitter();
      page.context = () => ({
        newCDPSession: async () => {
          if (failing) throw new Error("Target closed");
          return {
            send: async (method, params) => {
              if (method === "Browser.getWindowForTarget") return { windowId };
              if (method === "Target.getTargetInfo") return { targetInfo: { targetId: `page-${windowId}` } };
              if (method === "Target.activateTarget") {
                commands.push({ windowId, state: "activated" });
                states.set(windowId, "normal");
                return {};
              }
              commands.push({ windowId, state: params.bounds.windowState });
              states.set(windowId, params.bounds.windowState);
              return {};
            },
            detach: async () => {},
          };
        },
      });
      return page;
    },
  };
}

test("the agent's browser opens its windows through the window hook", () => {
  const args = browserArgs(resolve("."), { outputDir: join(root, "browser"), uiPort: 4321 });
  const config = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
  assert.deepEqual(config.browser.initPage, [resolve("scripts", "browser-window.cjs")]);
});

test("each window the agent opens is minimized once, and the takeover brings them all back", async () => {
  const chrome = fakeChrome();
  const { initPage, showWindows } = createWindows();
  const first = chrome.page(1);
  await initPage({ page: first });
  const tab = chrome.page(1);
  await initPage({ page: tab });
  const popup = chrome.page(2);
  await initPage({ page: popup });
  assert.deepEqual(chrome.commands, [{ windowId: 1, state: "minimized" }, { windowId: 2, state: "minimized" }]);
  await showWindows();
  assert.deepEqual(chrome.commands.slice(2), [{ windowId: 1, state: "activated" }, { windowId: 2, state: "activated" }]);
  assert.equal(chrome.states.get(1), "normal");
  assert.equal(chrome.states.get(2), "normal");
  // A window opened after the takeover is left as Chrome opens it.
  await initPage({ page: chrome.page(3) });
  assert.equal(chrome.states.has(3), false);
});

test("a window with no open page is not brought up, and a page Chrome does not answer for is left alone", async () => {
  const chrome = fakeChrome();
  const { initPage, showWindows } = createWindows();
  const page = chrome.page(4);
  await initPage({ page });
  page.emit("close");
  await showWindows();
  assert.deepEqual(chrome.commands, [{ windowId: 4, state: "minimized" }]);
  await initPage({ page: chrome.page(5, { failing: true }) });
  assert.equal(chrome.states.has(5), false);
});

test("Playwright still has the Page methods the guard replaces", () => {
  const require = createRequire(resolve("node_modules", "@playwright", "mcp", "cli.js"));
  const { Page } = require("playwright-core/lib/coreBundle").server;
  for (const name of ["setViewportSize", "fileChooserIntercepted", "_setFileChooserInterceptedBy"]) {
    assert.equal(typeof Page.prototype[name], "function", name);
  }
});
