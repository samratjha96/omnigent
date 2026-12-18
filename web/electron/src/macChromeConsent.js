"use strict";

// Whether a session's agent may use this desktop's Mac Chrome, signed in as the
// user. Asked once per session with a native dialog, remembered on this device
// (keyed by server and session), and revocable.

const fs = require("node:fs");

const CONSENT_FILE_VERSION = 1;

function sessionKey(server, sessionId) {
  return `${server}|${sessionId}`;
}

// Answers kept, newest first; an old session's is dropped once it's this stale.
const MAX_SESSIONS = 1000;
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

function createMacChromeConsent({ file, showDialog, now = Date.now }) {
  const asking = new Map();
  // Bumped by every answer written, so a revoke while a dialog is open wins over its Allow.
  const generations = new Map();
  let state = null;

  function read() {
    if (state) return state;
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        value?.version === CONSENT_FILE_VERSION &&
        value.sessions &&
        typeof value.sessions === "object"
      ) {
        state = value;
        return state;
      }
    } catch {
      /* missing or unreadable: nothing decided yet */
    }
    state = { version: CONSENT_FILE_VERSION, sessions: {} };
    return state;
  }

  function write() {
    const cutoff = now() - MAX_AGE_MS;
    const kept = Object.entries(state.sessions)
      .filter(([, entry]) => Date.parse(entry?.at ?? "") >= cutoff)
      .sort(([, a], [, b]) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, MAX_SESSIONS);
    state = { version: CONSENT_FILE_VERSION, sessions: Object.fromEntries(kept) };
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  /** `true` or `false` once decided for this session, else `undefined`. */
  function get(server, sessionId) {
    const entry = read().sessions[sessionKey(server, sessionId)];
    return typeof entry?.allowed === "boolean" ? entry.allowed : undefined;
  }

  function record(server, sessionId, allowed) {
    const key = sessionKey(server, sessionId);
    read().sessions[key] = { allowed, at: new Date(now()).toISOString() };
    generations.set(key, (generations.get(key) ?? 0) + 1);
    write();
    return allowed;
  }

  /**
   * The saved answer, else the user's answer to the dialog, which is saved. Every
   * window gets the session's actions, so concurrent asks share one dialog.
   * `again` asks even after a "Don't Allow", so the user can change their mind.
   */
  function ask(server, sessionId, { window, sessionTitle, again = false } = {}) {
    const saved = get(server, sessionId);
    if (saved === true || (saved === false && !again)) return Promise.resolve(saved);
    const key = sessionKey(server, sessionId);
    let pending = asking.get(key);
    if (!pending) {
      const generation = generations.get(key) ?? 0;
      pending = (async () => {
        const allowed = await showDialog({ window, server, sessionTitle });
        // A revoke while the dialog was open is the newer answer.
        if ((generations.get(key) ?? 0) !== generation) return get(server, sessionId) === true;
        // Only a real answer is remembered: a dialog that failed to show asks again next time.
        if (allowed === true || allowed === false) record(server, sessionId, allowed);
        return allowed === true;
      })().finally(() => asking.delete(key));
      asking.set(key, pending);
    }
    return pending;
  }

  /**
   * Stop the session's agent using the Mac's Chrome: the answer is forgotten,
   * so its next action asks again (and a dialog open now no longer counts).
   */
  function revoke(server, sessionId) {
    const key = sessionKey(server, sessionId);
    generations.set(key, (generations.get(key) ?? 0) + 1);
    if (read().sessions[key]) {
      const { [key]: _forgotten, ...kept } = state.sessions;
      state.sessions = kept;
      write();
    }
    return false;
  }

  return { ask, get, revoke };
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
        "It can't reach this Mac's own or private network addresses. You can change this from the session's Chrome browser tab menu.",
    };
    const { response } = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return response === 0;
  };
}

module.exports = { createMacChromeConsent, macChromeConsentDialog };
