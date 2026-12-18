"use strict";

// Electron main's shared core for the desktop's Mac Chrome: one Chrome per
// server (macChrome.js) on a shared profile, each session's tabs
// (macChromeTabs.js), this device's id for the server's binding, and the
// per-session consent. The agent's IPC (macChromeAgentIpc.js) and the local
// viewer build on it.

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { createMacChromeOwners } = require("./macChrome");
const { MacChromeTabs } = require("./macChromeTabs");
const { createMacChromeConsent } = require("./macChromeConsent");

const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// One profile per server for now: the desktop signs in to a server as one user.
const PROFILE_USER = "default";

/**
 * @param {{ userDataPath: string, showConsentDialog: Function, isServerSender: (event) => boolean,
 *   platform?: string, log?: Function, ownerOptions?: object }} options
 */
function createMacChromeHost({
  userDataPath,
  showConsentDialog,
  isServerSender,
  platform = process.platform,
  log = () => {},
  ownerOptions = {},
}) {
  const events = new EventEmitter();
  const owners = createMacChromeOwners({ userDataPath, platform, log, ...ownerOptions });
  const deviceFile = path.join(userDataPath, "mac-chrome-device.json");
  const consent = createMacChromeConsent({
    file: path.join(userDataPath, "mac-chrome-consent.json"),
    showDialog: showConsentDialog,
  });
  const tabsByConnection = new WeakMap();
  let device = null;

  /** This desktop's own id for the server's session binding, minted once. */
  function deviceId() {
    if (device) return device;
    try {
      const saved = JSON.parse(fs.readFileSync(deviceFile, "utf8"))?.id;
      if (typeof saved === "string" && DEVICE_ID_RE.test(saved)) device = saved;
    } catch {
      /* first use */
    }
    if (!device) {
      device = `mac-${randomUUID()}`;
      fs.mkdirSync(userDataPath, { recursive: true, mode: 0o700 });
      fs.writeFileSync(deviceFile, JSON.stringify({ id: device }), { mode: 0o600 });
    }
    return device;
  }

  /** The server origin of a server window's top frame; anything else is refused. */
  function serverOf(event) {
    if (!isServerSender(event)) throw new Error("Only a server window may use the Mac's Chrome");
    if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Only a server window's own page may use the Mac's Chrome");
    }
    const { protocol, origin } = new URL(event.senderFrame?.url || event.sender.getURL());
    if (protocol !== "http:" && protocol !== "https:") throw new Error("Not a server window");
    return origin;
  }

  const ownerForServer = (server) => owners.get({ server, user: PROFILE_USER });

  /** The Mac Chrome of the sender's server. */
  function ownerFor(event) {
    return ownerForServer(serverOf(event));
  }

  /** The running Chrome's connection and its tab ownership, launching Chrome if needed. */
  async function tabsFor(owner, server) {
    const connection = await owner.ensure();
    let tabs = tabsByConnection.get(connection);
    if (!tabs) {
      tabs = new MacChromeTabs(connection, { log });
      tabsByConnection.set(connection, tabs);
      // A restarted Chrome has none of the old tabs: views reattach, the agent starts fresh.
      tabs.on("reset", (sessions) => events.emit("tabs-reset", { server, sessions }));
      tabs.on("changed", (sessionId) => events.emit("tabs-changed", { server, sessionId }));
    }
    await tabs.start();
    return { connection, tabs };
  }

  return {
    consent,
    deviceId,
    events,
    ownerFor,
    ownerForServer,
    serverOf,
    tabsFor,
    quitAll: () => owners.quitAll(),
  };
}

module.exports = { createMacChromeHost };
