"use strict";

// The renderer's IPC for agent actions on the desktop's Mac Chrome: this
// device's id, whether Chrome can run here, the session's consent, and the
// actions themselves. Only main's native dialog can allow a session; each
// action must carry the server's claim for it and still have time left.
//
// Trust model. Main never calls the server (the renderer holds the sign-in and
// knows which replica has the session), so what an action carries is the
// renderer's word: its claim token, user, step, deadline, and whether the
// server picked this device or the session is eligible at all. Main checks
// their shape, never their truth. So none of them is a security boundary: any
// script running in the server's web app can make up actions for any session
// the user allowed (and used in the last 90 days). The single-use key stops an
// action running twice; it doesn't authorize one. What holds is: the sender
// must be a server window's own top frame, only main's dialog can allow a
// session, and every page the agent sees is held to the navigation policy
// (macChromeWatch.js).

const { createMacChromeAgent, EXPIRED_ERROR } = require("./macChromeAgent");

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9._~:-]{1,256}$/;
const USER_ID_MAX = 256;
const MAX_RUN_ACTIONS = 512;
// The server waits this long for an action's result after its claim; nothing runs later.
const MAX_ACTION_MS = 30 * 1000;
// One relay action is a navigate, a screenshot or a page action, with at most a retry.
const MAX_STEPS_PER_ACTION = 4;
const OPS = new Set(["navigate", "screenshot", "perform", "tabs"]);
// Errors meaning this Mac's Chrome can't run the action now, so the relay uses the embedded
// browser instead: not installed or can't be (platform, path), or failing to start (a crash
// loop backing off, or a Chrome that shows no page), whose cause the error names.
const UNAVAILABLE_REASONS = new Set([
  "chrome_not_installed",
  "unsupported_platform",
  "unsafe_path",
  "restarting",
  "launch_failed",
  "no_page",
]);

function sessionIdOf(args) {
  const sessionId = args?.sessionId;
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    throw new Error("A valid sessionId is required");
  }
  return sessionId;
}

function userIdOf(args) {
  const userId = args?.userId;
  return typeof userId === "string" && userId && userId.length <= USER_ID_MAX ? userId : "local";
}

function registerMacChromeAgentIpc(
  host,
  { ipcMain, BrowserWindow, resolveHost, resolveProxy, log = () => {} },
) {
  const agents = new WeakMap();
  // Claims seen, by server, session and action: each one runs one action, its steps in order.
  const claims = new Map();

  async function agentFor(owner, server) {
    const { connection, tabs } = await host.tabsFor(owner, server);
    let agent = agents.get(connection);
    if (!agent) {
      agent = createMacChromeAgent(connection, tabs, {
        resolveHost,
        resolveProxy,
        // The viewer says why a page in an agent's tab didn't load.
        onBlocked: (blocked) =>
          host.events.emit("agent-tab-blocked", {
            server,
            sessionId: tabs.ownerOf(blocked.targetId),
            ...blocked,
          }),
        log,
      });
      agents.set(connection, agent);
    }
    return agent;
  }

  /**
   * The deadline this step of the claim's one action runs to, or null when it may not run:
   * the token and deadline are fixed by its first step, and steps only go forward, a few.
   */
  function spend(server, sessionId, { actionId, claimToken, step, deadlineAt }) {
    const key = `${server}|${sessionId}|${actionId}`;
    const claim = claims.get(key);
    if (!claim) {
      const fixed = Math.min(deadlineAt, Date.now() + MAX_ACTION_MS);
      claims.set(key, { claimToken, step, steps: 1, deadlineAt: fixed });
      if (claims.size > MAX_RUN_ACTIONS) claims.delete(claims.keys().next().value);
      return fixed;
    }
    if (
      claim.claimToken !== claimToken ||
      step <= claim.step ||
      claim.steps >= MAX_STEPS_PER_ACTION
    ) {
      return null;
    }
    claim.step = step;
    claim.steps += 1;
    return claim.deadlineAt;
  }

  ipcMain.handle("omnigent:mac-chrome:device-id", (event) => {
    host.serverOf(event);
    return host.deviceId();
  });

  ipcMain.handle("omnigent:mac-chrome:available", (event) => {
    host.serverOf(event);
    return host.available();
  });

  ipcMain.handle("omnigent:mac-chrome:consent", async (event, args) => {
    const server = host.serverOf(event);
    const sessionId = sessionIdOf(args);
    switch (args?.op) {
      case "get":
        return host.consent.get(server, sessionId) ?? null;
      // Allowing is only ever the user's answer to main's own dialog; `again` re-asks after a no.
      case "ask":
        return host.consent.ask(server, sessionId, {
          window: BrowserWindow.fromWebContents(event.sender) ?? undefined,
          sessionTitle:
            typeof args.sessionTitle === "string" ? args.sessionTitle.slice(0, 120) : undefined,
          again: args.again === true,
        });
      case "revoke":
        return host.consent.revoke(server, sessionId);
      default:
        throw new Error(`Unknown consent operation ${String(args?.op)}`);
    }
  });

  ipcMain.handle("omnigent:mac-chrome:agent", async (event, args) => {
    try {
      const server = host.serverOf(event);
      const sessionId = sessionIdOf(args);
      // Main re-checks what the renderer did: no consent, no Chrome.
      if (!host.consent.use(server, sessionId)) {
        return { ok: false, error: "this session's agent may not use your Mac's Chrome" };
      }
      // Shaped like the server's claim; main can't check it with the server (see the top).
      const { actionId, claimToken } = args ?? {};
      if (
        typeof actionId !== "string" ||
        !TOKEN_RE.test(actionId) ||
        typeof claimToken !== "string" ||
        !TOKEN_RE.test(claimToken)
      ) {
        return {
          ok: false,
          error: "an action needs the server's claim to run on the Mac's Chrome",
        };
      }
      if (!OPS.has(args.op)) {
        return { ok: false, error: `Unknown Mac Chrome operation ${String(args.op)}` };
      }
      const step = Number(args.step ?? 1);
      const requestedDeadline = Number(args.deadlineAt);
      if (!Number.isInteger(step) || step < 1 || !Number.isFinite(requestedDeadline)) {
        return { ok: false, error: "an action needs its step and deadline" };
      }
      if (Date.now() >= requestedDeadline) return { ok: false, error: EXPIRED_ERROR };
      const deadlineAt = spend(server, sessionId, {
        actionId,
        claimToken,
        step,
        deadlineAt: requestedDeadline,
      });
      if (deadlineAt === null) return { ok: false, error: "that browser action already ran" };
      if (Date.now() >= deadlineAt) return { ok: false, error: EXPIRED_ERROR };
      const owner = host.ownerFor(event, userIdOf(args));
      owner.touch();
      const agent = await agentFor(owner, server);
      switch (args.op) {
        case "navigate":
          return await agent.navigate(sessionId, String(args.url ?? ""), { deadlineAt });
        case "screenshot":
          return await agent.screenshot(sessionId, { deadlineAt });
        case "perform":
          return await agent.perform(sessionId, String(args.action ?? ""), args.params ?? {}, {
            deadlineAt,
          });
        case "tabs":
          return await agent.tabs(sessionId, args.params ?? {}, { deadlineAt });
        default:
          return { ok: false, error: `Unknown Mac Chrome operation ${String(args.op)}` };
      }
    } catch (error) {
      // The user's sign-in window is never the agent's: it waits until the window closes.
      if (error?.reason === "signing_in") {
        return {
          ok: false,
          error:
            "the user is signing in to their Mac's Chrome; try again once they close its window",
        };
      }
      if (UNAVAILABLE_REASONS.has(error?.reason)) {
        return { ok: false, error: error.message, unavailable: true };
      }
      return { ok: false, error: error?.message ?? String(error) };
    }
  });
}

module.exports = { registerMacChromeAgentIpc, userIdOf };
