"use strict";

// The agent's browser actions on a session's Mac Chrome tabs. The existing
// agent modules (agentBrowserActions.js, browserInput.js) take an Electron
// webContents; MacChromePageContents is the part of one they use, built over a
// persistent CDP page session (macChromeCdp.js). Every tab the agent acts in is
// held to the agent navigation policy by a MacChromeWatch.

const { EventEmitter } = require("node:events");
const { performAgentBrowserAction } = require("./agentBrowserActions");
const { buildBrowserActionScript } = require("./browserActionScript.mjs");
const { MacChromeWatch } = require("./macChromeWatch");

const LOAD_POLL_MS = 50;
// After an input or history step, a navigation it started has this long to begin.
const NAVIGATION_START_MS = 150;
const SCREENSHOT_QUALITY = 80;
const SCREENSHOT_MAX_SIDE = 1568;
// Actions that read or drive the current document, so its provenance must be known.
const NAVIGATING_ACTIONS = new Set(["go_back", "go_forward", "reload"]);

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The webContents surface the agent modules use, over one CDP page session. */
class MacChromePageContents extends EventEmitter {
  constructor(page) {
    super();
    this.debugger = page;
    this.page = page;
    this.url = "about:blank";
    this.title = "";
    this.loading = false;
    this.mainFrameId = null;
    this.loaderId = null;
    this.destroyed = false;
    page.on("message", (_event, method, params, sessionId) => {
      if (!sessionId || sessionId === page.sessionId) this.onEvent(method, params);
    });
    page.on("detach", () => {
      this.destroyed = true;
    });
  }

  async init() {
    await this.page.sendCommand("Page.enable");
    await this.page.sendCommand("Runtime.enable");
    const { frameTree } = await this.page.sendCommand("Page.getFrameTree");
    this.mainFrameId = frameTree?.frame?.id ?? null;
    this.loaderId = frameTree?.frame?.loaderId ?? null;
    this.url = frameTree?.frame?.url ?? this.url;
    await this.refreshTitle();
  }

  onEvent(method, params) {
    const frameId = params?.frameId ?? params?.frame?.id;
    const main = frameId !== undefined && frameId === this.mainFrameId;
    if (method === "Page.frameStartedLoading" && main) {
      this.loading = true;
      this.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    } else if (method === "Page.frameStoppedLoading" && main) {
      this.loading = false;
      void this.refreshTitle();
    } else if (method === "Page.frameNavigated" && !params.frame.parentId) {
      this.mainFrameId = params.frame.id;
      this.loaderId = params.frame.loaderId;
      this.url = params.frame.url + (params.frame.urlFragment ?? "");
      this.emit("did-navigate", {}, this.url);
    } else if (method === "Page.navigatedWithinDocument" && main) {
      this.url = params.url;
    }
  }

  async refreshTitle() {
    try {
      this.title = String((await this.executeJavaScript("document.title")) ?? "");
    } catch {
      /* between documents */
    }
  }

  getURL() {
    return this.url;
  }

  getTitle() {
    return this.title;
  }

  isLoading() {
    return this.loading;
  }

  isLoadingMainFrame() {
    return this.loading;
  }

  isDestroyed() {
    return this.destroyed;
  }

  async executeJavaScript(js, userGesture = false) {
    const answer = await this.page.sendCommand("Runtime.evaluate", {
      expression: js,
      awaitPromise: true,
      returnByValue: true,
      userGesture,
    });
    if (answer.exceptionDetails) {
      const description =
        answer.exceptionDetails.exception?.description ??
        answer.exceptionDetails.text ??
        "script failed";
      throw new Error(
        String(description)
          .split("\n")[0]
          .replace(/^[A-Za-z]*Error: /, ""),
      );
    }
    return answer.result?.value;
  }

  /** Wait for the document `loaderId` to commit and stop loading, up to `deadlineAt`. */
  async loaded(loaderId, deadlineAt) {
    while (Date.now() < deadlineAt) {
      if (this.loaderId === loaderId && !this.loading) return true;
      // oxlint-disable-next-line no-await-in-loop -- polls until the load ends
      await sleep(LOAD_POLL_MS);
    }
    return false;
  }

  /** Wait for the main frame to stop loading, up to `deadlineAt`. */
  async settled(deadlineAt, { atLeastMs = 0 } = {}) {
    const startedAt = Date.now();
    while (Date.now() < deadlineAt) {
      if (!this.loading && Date.now() - startedAt >= atLeastMs) return true;
      // oxlint-disable-next-line no-await-in-loop -- polls until the load ends
      await sleep(LOAD_POLL_MS);
    }
    return !this.loading;
  }
}

/** One agent tab: its page contents, watch and the registry methods agentBrowserActions.js calls. */
async function openAgentTab(connection, targetId, { resolveHost, log }) {
  const page = await connection.attachToTarget(targetId);
  const contents = new MacChromePageContents(page);
  const watch = new MacChromeWatch(page, { resolveHost, log });
  try {
    await watch.start();
    await contents.init();
  } catch (error) {
    await page.detach().catch(() => {});
    throw error;
  }
  const registry = {
    checkAgentNavigation: (_conversationId, url) => watch.verdictFor(url),
    async agentNavigateHistory(_conversationId, action, { deadlineAt }) {
      if (action === "reload") {
        await page.sendCommand("Page.reload");
      } else {
        const history = await page.sendCommand("Page.getNavigationHistory");
        const entry = history.entries?.[history.currentIndex + (action === "go_back" ? -1 : 1)];
        if (!entry)
          return { ok: false, error: `there's no page to ${action.replace("_", " ")} to` };
        await page.sendCommand("Page.navigateToHistoryEntry", { entryId: entry.id });
      }
      await contents.settled(deadlineAt, { atLeastMs: NAVIGATION_START_MS });
      return { ok: true, url: contents.getURL(), title: contents.getTitle() };
    },
  };
  return { targetId, page, contents, watch, registry, entry: { view: { webContents: contents } } };
}

/**
 * The agent's operations for one Mac Chrome connection, in each session's own
 * tabs (macChromeTabs.js), shaped like the desktop bridge's results so the
 * renderer's relay reads them unchanged.
 */
function createMacChromeAgent(connection, tabs, { resolveHost, log = () => {} } = {}) {
  const open = new Map();
  tabs.on("reset", () => open.clear());

  async function agentTab(sessionId) {
    const targetId = await tabs.agentTab(sessionId);
    let pending = open.get(targetId);
    if (!pending) {
      pending = openAgentTab(connection, targetId, { resolveHost, log });
      open.set(targetId, pending);
      pending.then(
        (tab) => tab.page.once("detach", () => open.delete(targetId)),
        () => open.delete(targetId),
      );
    }
    const tab = await pending;
    tabs.markUsed(sessionId, targetId);
    return tab;
  }

  async function navigateTab(tab, url, deadlineAt) {
    const verdict = await tab.watch.verdictFor(url);
    if (!verdict.ok) return { ok: false, error: verdict.error };
    const answer = await tab.page.sendCommand("Page.navigate", { url });
    if (answer.errorText) {
      return { ok: false, error: `navigation failed: ${answer.errorText}` };
    }
    // Events may come before or after the reply: wait for this navigation's own document.
    if (answer.loaderId) await tab.contents.loaded(answer.loaderId, deadlineAt);
    else await tab.contents.settled(deadlineAt);
    return { ok: true };
  }

  async function screenshot(tab) {
    const metrics = await tab.page.sendCommand("Page.getLayoutMetrics");
    const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport ?? {};
    const width = viewport.clientWidth || 1280;
    const height = viewport.clientHeight || 800;
    // CSS size, capped at the long side models read best: a 2x Chrome would send four times the bytes.
    const scale = Math.min(1, SCREENSHOT_MAX_SIDE / Math.max(width, height));
    const shot = await tab.page.sendCommand("Page.captureScreenshot", {
      format: "jpeg",
      quality: SCREENSHOT_QUALITY,
      clip: { x: viewport.pageX ?? 0, y: viewport.pageY ?? 0, width, height, scale },
    });
    return { ok: true, dataUrl: `data:image/jpeg;base64,${shot.data}` };
  }

  async function manageTabs(sessionId, args, deadlineAt) {
    const current = await tabs.agentTab(sessionId);
    switch (args?.action ?? "list") {
      case "list":
        return {
          ok: true,
          data: {
            tabs: tabs.sessionTabs(sessionId).map(({ targetId, url, title }) => ({
              tab_id: targetId,
              url,
              title,
              current: targetId === current,
            })),
            current_tab_id: current,
          },
        };
      case "new": {
        const url = typeof args.url === "string" && args.url ? args.url : null;
        if (url) {
          const tab = await agentTab(sessionId);
          const verdict = await tab.watch.verdictFor(url);
          if (!verdict.ok) return { ok: false, error: verdict.error };
        }
        const targetId = await tabs.openTab(sessionId);
        tabs.markUsed(sessionId, targetId);
        if (url) {
          const navigated = await navigateTab(await agentTab(sessionId), url, deadlineAt);
          if (!navigated.ok) return navigated;
        }
        return { ok: true, data: { tab_id: targetId, ...(url ? { url } : {}) } };
      }
      case "select": {
        const tabId = typeof args.tab_id === "string" ? args.tab_id : null;
        if (!tabId) return { ok: false, error: "tab_id is required to select a tab" };
        if (tabs.ownerOf(tabId) !== sessionId)
          return { ok: false, error: `there's no tab ${tabId}` };
        tabs.markUsed(sessionId, tabId);
        return { ok: true, data: { tab_id: tabId } };
      }
      case "close": {
        const tabId = typeof args.tab_id === "string" ? args.tab_id : current;
        if (tabs.ownerOf(tabId) !== sessionId)
          return { ok: false, error: `there's no tab ${tabId}` };
        await tabs.closeTab(sessionId, tabId);
        return {
          ok: true,
          data: { closed_tab_id: tabId, current_tab_id: await tabs.agentTab(sessionId) },
        };
      }
      default:
        return { ok: false, error: "action must be one of list, new, select, close" };
    }
  }

  return {
    async navigate(sessionId, url, { deadlineAt }) {
      return navigateTab(await agentTab(sessionId), url, deadlineAt);
    },
    async screenshot(sessionId) {
      const tab = await agentTab(sessionId);
      const refused = tab.watch.documentError();
      if (refused) return { ok: false, error: refused };
      return screenshot(tab);
    },
    async perform(sessionId, action, params, { deadlineAt }) {
      const tab = await agentTab(sessionId);
      if (!NAVIGATING_ACTIONS.has(action)) {
        const refused = tab.watch.documentError();
        if (refused) return { ok: false, error: refused };
      }
      const agent = await performAgentBrowserAction(
        tab.registry,
        tab.entry,
        sessionId,
        action,
        params,
        { agentContextFor: () => ({ agentRequested: true }), deadlineAt },
      );
      if (agent) return agent;
      // snapshot and the basic scripts, as browserIpc's fallback.
      const { provenance: _provenance, ...actionParams } = params ?? {};
      const result = await tab.contents.executeJavaScript(
        buildBrowserActionScript(action, actionParams),
        false,
      );
      return { ok: true, result: typeof result === "string" ? result : JSON.stringify(result) };
    },
    tabs: manageTabs,
  };
}

module.exports = { MacChromePageContents, createMacChromeAgent };
