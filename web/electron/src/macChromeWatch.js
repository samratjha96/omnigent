"use strict";

// Hold a Mac Chrome tab the agent has used to the agent navigation policy, as
// the runner's chrome_browser_agent_watch.py does for host Chrome, and from
// the Mac's own network vantage point. It fails closed:
// - every request waits for the policy (browserUrlPolicy.js, never the Mac's
//   localhost or private networks) before Chrome sends it;
// - a frame or worker it can't hold is never resumed, and while it lives the
//   page is not shown to the agent;
// - a page Chrome fetched anything for from an address the policy refuses (a
//   DNS answer that changed after the check, a redirect hop), or that opened a
//   WebSocket to such a host, is withheld from the agent.

const {
  checkAgentNavigation,
  isAgentConnectionAllowed,
  isAgentNavigationAllowed,
  isProxyAddress,
} = require("./browserUrlPolicy");

const FETCH_PATTERNS = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const VERDICT_TTL_MS = 30 * 1000;
const MAX_VERDICTS = 256;
const MAX_DOCUMENTS = 64;
const VERDICT_TIMEOUT_MS = 5000;
// Schemes that fetch nothing from the network.
const LOCAL_SCHEMES = new Set(["about:", "data:", "blob:"]);
// A dedicated worker's requests pass through its page's Fetch, and Chrome has no Fetch domain on it.
const PAGE_FETCHED_TYPES = new Set(["worker"]);
// A new service worker answers nothing until it runs, so its guard is sent, not awaited, before it does.
const PIPELINED_TYPES = new Set(["service_worker", "shared_worker"]);

const UNSEEN_ERROR =
  "the agent hasn't seen where this page was loaded from; reload it with browser_reload, or navigate to it, first";
const UNGUARDED_ERROR =
  "the desktop couldn't hold one of this page's frames or workers to the agent's network policy, so the page isn't shown to the agent";
const CHECKING_ERROR =
  "the page opened a connection the desktop is still checking; try again in a moment";
const WATCH_ENDED_ERROR = "the desktop stopped watching this tab; try again";

function withTimeout(promise, ms, value) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(value), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function protocolOf(url) {
  try {
    return new URL(url).protocol;
  } catch {
    return "";
  }
}

class MacChromeWatch {
  constructor(
    page,
    { resolveHost, resolveProxy, onBlocked = () => {}, now = Date.now, log = () => {} } = {},
  ) {
    this.page = page;
    this.onBlocked = onBlocked;
    this.resolveHost = resolveHost;
    this.resolveProxy = resolveProxy;
    this.now = now;
    this.log = log;
    this.verdicts = new Map();
    this.documents = new Map();
    this.mainFrameId = null;
    this.currentLoaderId = null;
    // Child session id → its target, and the children that couldn't be held (until they go).
    this.children = new Map();
    this.unguarded = new Set();
    this.checking = 0;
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
    if (this.unguarded.size > 0) return UNGUARDED_ERROR;
    if (this.checking > 0) return CHECKING_ERROR;
    const document = this.documents.get(this.currentLoaderId);
    if (!document) return UNSEEN_ERROR;
    return document.error;
  }

  /** Whether `targetId` is one of this tab's frames or workers, so a pop-up it opens is the agent's. */
  hasChildTarget(targetId) {
    for (const child of this.children.values()) if (child.targetId === targetId) return true;
    return false;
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
    const { origin, hostname } = new URL(httpUrl);
    const cached = this.verdicts.get(origin);
    if (cached && this.now() - cached.at < VERDICT_TTL_MS) return cached.verdict;
    const verdict = await withTimeout(
      checkAgentNavigation(httpUrl, this.resolveHost ? { resolveHost: this.resolveHost } : {}),
      VERDICT_TIMEOUT_MS,
      { ok: false, error: `navigation blocked: checking "${hostname}" took too long` },
    );
    this.verdicts.delete(origin);
    this.verdicts.set(origin, { at: this.now(), verdict });
    if (this.verdicts.size > MAX_VERDICTS) this.verdicts.delete(this.verdicts.keys().next().value);
    return verdict;
  }

  recordDocument(loaderId, url, error) {
    const earlier = this.documents.get(loaderId);
    this.documents.delete(loaderId);
    // A refused redirect hop stays against the document it led to.
    this.documents.set(loaderId, { url, error: earlier?.error ?? error });
    if (this.documents.size > MAX_DOCUMENTS) {
      this.documents.delete(this.documents.keys().next().value);
    }
  }

  taint(loaderId, error) {
    const target = loaderId ?? this.currentLoaderId;
    if (!target) return;
    const document = this.documents.get(target);
    if (document) document.error ??= error;
    else this.recordDocument(target, "", error);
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
    const own = !sessionId || sessionId === this.page.sessionId;
    switch (method) {
      case "Fetch.requestPaused":
        void this.onRequest(params, sessionId);
        return;
      case "Target.attachedToTarget":
        void this.guardChild(params);
        return;
      case "Target.detachedFromTarget":
        this.children.delete(params.sessionId);
        this.unguarded.delete(params.sessionId);
        return;
      case "Page.frameNavigated":
        // The page's own events carry "" for their session, as Electron's debugger does.
        if (!params.frame?.parentId && own) {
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
      case "Network.requestWillBeSent":
        // A redirect hop's response is judged like any other: it may have come from a refused address.
        if (params.redirectResponse) {
          void this.judgeResponse({ ...params, response: params.redirectResponse }, own);
        }
        return;
      case "Network.responseReceived":
        void this.judgeResponse(params, own);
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
    if (!verdict.ok) {
      this.log(`Mac Chrome blocked an agent tab's request: ${verdict.error}`);
      // The user's own navigations in this tab are held too; the viewer can say why.
      try {
        this.onBlocked({ targetId: this.page.targetId, url: request.url, error: verdict.error });
      } catch {
        /* a listener's own bug */
      }
    }
    await reply.catch(() => {});
  }

  // Whatever came in, by where Chrome connected for it: as the runner's _judge_response does.
  async judgeResponse({ type, frameId, loaderId, response }, own) {
    const url = String(response?.url ?? "");
    if (!/^https?:\/\//i.test(url)) return;
    const mainDocument = own && type === "Document" && frameId === this.mainFrameId;
    const ip = response.remoteIPAddress || null;
    // Without a connection (a cache, a service worker), by its URL alone.
    let verdict = ip ? isAgentConnectionAllowed(url, ip) : isAgentNavigationAllowed(url);
    if (!verdict.ok && ip && this.resolveProxy) {
      // Through a proxy the connected address is the proxy's; that one is allowed.
      this.checking += 1;
      try {
        const proxied = await isProxyAddress(ip, await this.resolveProxy(url), this.resolveHost);
        if (proxied) verdict = { ok: true };
      } catch {
        /* unknown: stays refused */
      } finally {
        this.checking -= 1;
      }
    }
    const document = mainDocument ? loaderId : this.currentLoaderId;
    if (mainDocument) this.recordDocument(loaderId, url, verdict.ok ? null : verdict.error);
    else if (!verdict.ok) this.taint(document, verdict.error);
  }

  async onWebSocket({ url }) {
    this.checking += 1;
    try {
      const verdict = await this.verdictFor(url);
      if (!verdict.ok)
        this.taint(null, `the page opened a WebSocket the agent may not: ${verdict.error}`);
    } finally {
      this.checking -= 1;
    }
  }

  // A child frame or worker waits for this before it runs; one that can't be held stays paused.
  async guardChild({ sessionId, targetInfo = {}, waitingForDebugger }) {
    const type = targetInfo.type;
    this.children.set(sessionId, { targetId: targetInfo.targetId, type });
    const guards = [
      ["Network.enable", {}],
      ...(PAGE_FETCHED_TYPES.has(type) ? [] : [["Fetch.enable", FETCH_PATTERNS]]),
      ["Target.setAutoAttach", AUTO_ATTACH],
    ];
    try {
      if (PIPELINED_TYPES.has(type)) {
        // Commands run in the order sent, so the guards are on before the worker runs.
        const sent = guards.map(([method, params]) => this.send(method, params, sessionId));
        if (waitingForDebugger)
          sent.push(this.send("Runtime.runIfWaitingForDebugger", {}, sessionId));
        await Promise.all(sent);
      } else {
        for (const [method, params] of guards) {
          // oxlint-disable-next-line no-await-in-loop -- each guard is on before the child runs
          await this.send(method, params, sessionId);
        }
        if (waitingForDebugger) await this.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
      }
    } catch (error) {
      this.unguarded.add(sessionId);
      this.log(`Mac Chrome couldn't guard a ${type ?? "child"} of an agent tab: ${error.message}`);
    }
  }

  stop() {
    this.ended = true;
    this.page.removeListener("message", this.onMessage);
  }
}

module.exports = {
  CHECKING_ERROR,
  MacChromeWatch,
  UNGUARDED_ERROR,
  UNSEEN_ERROR,
  WATCH_ENDED_ERROR,
};
