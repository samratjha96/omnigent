"use strict";

// Hold a Mac Chrome tab the agent has used to the agent navigation policy, as
// the runner's chrome_browser_agent_watch.py does for host Chrome, and from
// the Mac's own network vantage point. It fails closed:
// - every request waits for the policy (browserUrlPolicy.js, never the Mac's
//   localhost or private networks) before Chrome sends it;
// - a frame or worker it can't hold is never resumed, and the page is then
//   not shown to the agent;
// - a document Chrome fetched from an address the policy refuses (a DNS answer
//   that changed after the check), or one that opened a WebSocket to such a
//   host, is withheld from the agent.

const { checkAgentNavigation, isAgentConnectionAllowed } = require("./browserUrlPolicy");

const FETCH_PATTERNS = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const VERDICT_TTL_MS = 30 * 1000;
const MAX_VERDICTS = 256;
const MAX_DOCUMENTS = 64;
const VERDICT_TIMEOUT_MS = 5000;
// Schemes that fetch nothing from the network.
const LOCAL_SCHEMES = new Set(["about:", "data:", "blob:"]);

const UNSEEN_ERROR =
  "the agent hasn't seen where this page was loaded from; reload it with browser_reload, or navigate to it, first";
const UNGUARDED_ERROR =
  "the desktop couldn't hold one of this page's frames or workers to the agent's network policy, so the page isn't shown to the agent";
const CHECKING_ERROR =
  "the page opened a WebSocket the desktop is still checking; try again in a moment";
const WATCH_ENDED_ERROR = "the desktop stopped watching this tab; try again";

function withTimeout(promise, ms, value) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(value), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

class MacChromeWatch {
  constructor(page, { resolveHost, now = Date.now, log = () => {} } = {}) {
    this.page = page;
    this.resolveHost = resolveHost;
    this.now = now;
    this.log = log;
    this.verdicts = new Map();
    this.documents = new Map();
    this.mainFrameId = null;
    this.currentLoaderId = null;
    this.unguarded = false;
    this.checkingSockets = 0;
    this.ended = false;
    this.onMessage = (_event, method, params, sessionId) => this.onEvent(method, params, sessionId);
  }

  async start() {
    this.page.on("message", this.onMessage);
    this.page.once("detach", () => {
      this.ended = true;
    });
    await this.page.sendCommand("Page.enable");
    await this.page.sendCommand("Network.enable");
    await this.page.sendCommand("Fetch.enable", FETCH_PATTERNS);
    await this.page.sendCommand("Target.setAutoAttach", AUTO_ATTACH);
    const { frameTree } = await this.page.sendCommand("Page.getFrameTree");
    this.mainFrameId = frameTree?.frame?.id ?? null;
    this.currentLoaderId = frameTree?.frame?.loaderId ?? null;
    // Loaded before the watch began, so where it came from is unknown, unless it fetched nothing.
    const url = frameTree?.frame?.url ?? "";
    if (this.currentLoaderId) {
      this.recordDocument(
        this.currentLoaderId,
        url,
        LOCAL_SCHEMES.has(protocolOf(url)) ? null : UNSEEN_ERROR,
      );
    }
  }

  /** Why the agent may not see the page now, or null when it may. */
  documentError() {
    if (this.ended) return WATCH_ENDED_ERROR;
    if (this.unguarded) return UNGUARDED_ERROR;
    if (this.checkingSockets > 0) return CHECKING_ERROR;
    const document = this.documents.get(this.currentLoaderId);
    if (!document) return UNSEEN_ERROR;
    return document.error;
  }

  /** The policy's verdict for a URL, reused per origin for a while. */
  async verdictFor(url) {
    const protocol = protocolOf(url);
    if (LOCAL_SCHEMES.has(protocol)) return { ok: true };
    if (
      protocol !== "http:" &&
      protocol !== "https:" &&
      protocol !== "ws:" &&
      protocol !== "wss:"
    ) {
      return { ok: false, error: `navigation blocked: ${protocol || "this"} URLs aren't allowed` };
    }
    const httpUrl = url.replace(/^ws/i, "http");
    const { origin } = new URL(httpUrl);
    const cached = this.verdicts.get(origin);
    if (cached && this.now() - cached.at < VERDICT_TTL_MS) return cached.verdict;
    const verdict = await withTimeout(
      checkAgentNavigation(httpUrl, this.resolveHost ? { resolveHost: this.resolveHost } : {}),
      VERDICT_TIMEOUT_MS,
      {
        ok: false,
        error: `navigation blocked: checking "${new URL(httpUrl).hostname}" took too long`,
      },
    );
    this.verdicts.delete(origin);
    this.verdicts.set(origin, { at: this.now(), verdict });
    if (this.verdicts.size > MAX_VERDICTS) this.verdicts.delete(this.verdicts.keys().next().value);
    return verdict;
  }

  recordDocument(loaderId, url, error) {
    this.documents.delete(loaderId);
    this.documents.set(loaderId, { url, error });
    if (this.documents.size > MAX_DOCUMENTS)
      this.documents.delete(this.documents.keys().next().value);
  }

  taintCurrent(error) {
    const current = this.documents.get(this.currentLoaderId);
    if (current && !current.error) current.error = error;
    else if (!current && this.currentLoaderId) this.recordDocument(this.currentLoaderId, "", error);
  }

  send(method, params, sessionId) {
    return this.page.sendCommand(
      method,
      params,
      !sessionId || sessionId === this.page.sessionId ? undefined : sessionId,
    );
  }

  onEvent(method, params, sessionId) {
    if (this.ended) return;
    switch (method) {
      case "Fetch.requestPaused":
        void this.onRequest(params, sessionId);
        return;
      case "Target.attachedToTarget":
        void this.guardChild(params);
        return;
      case "Page.frameNavigated":
        // The page's own events carry "" for their session, as Electron's debugger does.
        if (!params.frame?.parentId && (!sessionId || sessionId === this.page.sessionId)) {
          this.mainFrameId = params.frame.id;
          this.currentLoaderId = params.frame.loaderId;
          // A document that needed no network (about:blank) has no response to judge.
          if (
            LOCAL_SCHEMES.has(protocolOf(params.frame.url)) &&
            !this.documents.has(params.frame.loaderId)
          ) {
            this.recordDocument(params.frame.loaderId, params.frame.url, null);
          }
        }
        return;
      case "Network.responseReceived":
        if (params.type === "Document") this.onDocument(params);
        return;
      case "Network.webSocketCreated":
        void this.onWebSocket(params);
        return;
      default:
    }
  }

  async onRequest(params, sessionId) {
    const { requestId, request } = params;
    let verdict;
    try {
      verdict = await this.verdictFor(request.url);
    } catch (error) {
      verdict = { ok: false, error: error.message };
    }
    const reply = verdict.ok
      ? this.send("Fetch.continueRequest", { requestId }, sessionId)
      : this.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId);
    if (!verdict.ok) this.log(`Mac Chrome blocked an agent tab's request: ${verdict.error}`);
    await reply.catch(() => {});
  }

  onDocument({ loaderId, frameId, response }) {
    const connection = isAgentConnectionAllowed(response.url, response.remoteIPAddress);
    const error = connection.ok ? null : connection.error;
    if (frameId === this.mainFrameId) {
      this.recordDocument(loaderId, response.url, error);
    } else if (error) {
      // A frame Chrome fetched from a refused address taints the page that shows it.
      this.taintCurrent(error);
    }
  }

  async onWebSocket({ url }) {
    this.checkingSockets += 1;
    try {
      const verdict = await this.verdictFor(url);
      if (!verdict.ok) this.taintCurrent(verdict.error);
    } finally {
      this.checkingSockets -= 1;
    }
  }

  // A child frame or worker waits for this before it runs; one that can't be held stays paused.
  async guardChild({ sessionId, waitingForDebugger }) {
    try {
      await this.send("Network.enable", {}, sessionId);
      await this.send("Fetch.enable", FETCH_PATTERNS, sessionId);
      await this.send("Target.setAutoAttach", AUTO_ATTACH, sessionId).catch(() => {});
      if (waitingForDebugger) await this.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    } catch (error) {
      this.unguarded = true;
      this.log(`Mac Chrome couldn't guard a child of an agent tab: ${error.message}`);
    }
  }

  stop() {
    this.ended = true;
    this.page.removeListener("message", this.onMessage);
  }
}

function protocolOf(url) {
  try {
    return new URL(url).protocol;
  } catch {
    return "";
  }
}

module.exports = {
  CHECKING_ERROR,
  MacChromeWatch,
  UNGUARDED_ERROR,
  UNSEEN_ERROR,
  WATCH_ENDED_ERROR,
};
