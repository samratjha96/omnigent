"use strict";

// Whether a session's agent may use this desktop's Mac Chrome, signed in as the
// user. Asked once per session with a native dialog, remembered on this device
// (keyed by server and session), and revocable.

const fs = require("node:fs");

const CONSENT_FILE_VERSION = 1;

function sessionKey(server, sessionId) {
  return `${server}|${sessionId}`;
}

function createMacChromeConsent({ file, showDialog, now = Date.now }) {
  const asking = new Map();

  function read() {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        value?.version === CONSENT_FILE_VERSION &&
        value.sessions &&
        typeof value.sessions === "object"
      ) {
        return value;
      }
    } catch {
      /* missing or unreadable: nothing decided yet */
    }
    return { version: CONSENT_FILE_VERSION, sessions: {} };
  }

  function write(state) {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  /** `true` or `false` once decided for this session, else `undefined`. */
  function get(server, sessionId) {
    const entry = read().sessions[sessionKey(server, sessionId)];
    return typeof entry?.allowed === "boolean" ? entry.allowed : undefined;
  }

  function set(server, sessionId, allowed) {
    const state = read();
    state.sessions[sessionKey(server, sessionId)] = {
      allowed: Boolean(allowed),
      at: new Date(now()).toISOString(),
    };
    write(state);
    return Boolean(allowed);
  }

  /**
   * The saved answer, else the user's answer to the dialog, which is saved. Every
   * window gets the session's actions, so concurrent asks share one dialog.
   */
  function ask(server, sessionId, { window, sessionTitle } = {}) {
    const saved = get(server, sessionId);
    if (saved !== undefined) return Promise.resolve(saved);
    const key = sessionKey(server, sessionId);
    let pending = asking.get(key);
    if (!pending) {
      pending = (async () => {
        const allowed = await showDialog({ window, server, sessionTitle });
        // Only a real answer is remembered: a dialog that failed to show asks again next time.
        if (allowed === true || allowed === false) set(server, sessionId, allowed);
        return allowed === true;
      })().finally(() => asking.delete(key));
      asking.set(key, pending);
    }
    return pending;
  }

  /** Stop the session's agent using the Mac's Chrome; it isn't asked again until re-allowed. */
  function revoke(server, sessionId) {
    return set(server, sessionId, false);
  }

  return { ask, get, revoke, set };
}

/** The consent dialog, as Electron's `dialog.showMessageBox` shows it. */
function macChromeConsentDialog(dialog) {
  return async ({ window, server, sessionTitle }) => {
    const options = {
      type: "question",
      buttons: ["Allow", "Don't Allow"],
      defaultId: 1,
      cancelId: 1,
      message: "Let this session's agent use your Mac's Chrome?",
      detail:
        `${sessionTitle ? `"${sessionTitle}" ` : "This session "}on ${server} wants its agent to browse in ` +
        "Omnigent's Chrome on this Mac, signed in as you on the sites you signed in to there. " +
        "It can't reach this Mac's own or private network addresses. You can turn this off from the session's Chrome browser tab.",
    };
    const { response } = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return response === 0;
  };
}

module.exports = { createMacChromeConsent, macChromeConsentDialog };
