"use strict";

// The renderer's IPC for agent actions on the desktop's Mac Chrome: this
// device's id, the session's consent, and the actions themselves. The relay
// (useBrowserAgentRelay.ts) claims an action for this device before calling.

const { createMacChromeAgent } = require("./macChromeAgent");

const DEFAULT_ACTION_MS = 28000;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function sessionIdOf(args) {
  const sessionId = args?.sessionId;
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    throw new Error("A valid sessionId is required");
  }
  return sessionId;
}

function registerMacChromeAgentIpc(host, { ipcMain, BrowserWindow, resolveHost, log = () => {} }) {
  const agents = new WeakMap();

  async function agentFor(owner, server) {
    const { connection, tabs } = await host.tabsFor(owner, server);
    let agent = agents.get(connection);
    if (!agent) {
      agent = createMacChromeAgent(connection, tabs, { resolveHost, log });
      agents.set(connection, agent);
    }
    return agent;
  }

  ipcMain.handle("omnigent:mac-chrome:device-id", (event) => {
    host.serverOf(event);
    return host.deviceId();
  });

  ipcMain.handle("omnigent:mac-chrome:consent", async (event, args) => {
    const server = host.serverOf(event);
    const sessionId = sessionIdOf(args);
    switch (args?.op) {
      case "get":
        return host.consent.get(server, sessionId) ?? null;
      case "ask":
        return host.consent.ask(server, sessionId, {
          window: BrowserWindow.fromWebContents(event.sender) ?? undefined,
          sessionTitle:
            typeof args.sessionTitle === "string" ? args.sessionTitle.slice(0, 120) : undefined,
        });
      case "allow":
        return host.consent.set(server, sessionId, true);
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
      if (host.consent.get(server, sessionId) !== true) {
        return { ok: false, error: "this session's agent may not use your Mac's Chrome" };
      }
      const deadlineAt = Number.isFinite(args?.deadlineAt)
        ? args.deadlineAt
        : Date.now() + DEFAULT_ACTION_MS;
      const owner = host.ownerForServer(server);
      owner.touch();
      const agent = await agentFor(owner, server);
      switch (args?.op) {
        case "navigate":
          return await agent.navigate(sessionId, String(args.url ?? ""), { deadlineAt });
        case "screenshot":
          return await agent.screenshot(sessionId);
        case "perform":
          return await agent.perform(sessionId, String(args.action ?? ""), args.params ?? {}, {
            deadlineAt,
          });
        case "tabs":
          return await agent.tabs(sessionId, args.params ?? {}, deadlineAt);
        default:
          return { ok: false, error: `Unknown Mac Chrome operation ${String(args?.op)}` };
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
      return { ok: false, error: error?.message ?? String(error) };
    }
  });
}

module.exports = { registerMacChromeAgentIpc };
