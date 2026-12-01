// The agent's Chrome window opens minimized, and comes back when the user takes the job over (手动填写). Opened in front, it
// pulls the user away from whatever they are doing. Playwright MCP runs initPage for every page the agent's browser opens
// (browser.initPage in ui/agent.mjs); scripts/browser-mcp.mjs calls showWindows at the handover.
// This runs in the MCP process, whose stdout carries the MCP protocol, so it never writes to stdout.

/**
 * The windows of one agent browser: the pages in each, and whether the user has taken the browser over. A window is
 * minimized when its first page opens; after the takeover, new windows are left as Chrome opens them.
 */
function createWindows() {
  const windows = new Map(); // Chrome window id -> the open pages in it
  let handedOver = false;

  /** Runs action with a CDP session on the window of the page, and that window's id. */
  async function inWindow(page, action) {
    const session = await page.context().newCDPSession(page);
    try {
      const { windowId } = await session.send("Browser.getWindowForTarget");
      return await action(session, windowId);
    } finally {
      await session.detach().catch(() => { /* The page closed with its session. */ });
    }
  }

  function forget(windowId, page) {
    const pages = windows.get(windowId);
    if (!pages) return;
    pages.delete(page);
    if (pages.size === 0) windows.delete(windowId);
  }

  /** Playwright MCP runs this when it opens a page. A page in a window already seen joins that window. */
  async function initPage({ page }) {
    try {
      await inWindow(page, async (session, windowId) => {
        if (!windows.has(windowId)) {
          windows.set(windowId, new Set());
          if (!handedOver) await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
        }
        windows.get(windowId).add(page);
        page.once("close", () => forget(windowId, page));
      });
    } catch {
      // The page closed, or Chrome did not answer: the window stays as Chrome opened it.
    }
  }

  /** The user takes the browser over: every window the agent opened is restored and brought forward, as Windows allows. */
  async function showWindows() {
    handedOver = true;
    await Promise.all([...windows.values()].map(async pages => {
      const [page] = pages;
      if (!page) return;
      try {
        // Target.activateTarget restores a minimized window and brings it forward. Page.bringToFront and
        // Browser.setWindowBounds (normal) did not reliably restore one on Windows.
        const session = await page.context().newCDPSession(page);
        try {
          const { targetInfo } = await session.send("Target.getTargetInfo");
          await session.send("Target.activateTarget", { targetId: targetInfo.targetId });
        } finally {
          await session.detach().catch(() => { /* The page closed with its session. */ });
        }
      } catch {
        // The window closed meanwhile: there is nothing to bring up.
      }
    }));
  }

  return { initPage, showWindows };
}

const shared = createWindows();
exports.createWindows = createWindows;
exports.default = shared.initPage;
exports.showWindows = shared.showWindows;
