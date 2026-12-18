// Tests for src/macChromeConsent.js, run with `node --test`: the per-session
// consent for an agent to use the desktop's Mac Chrome.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createMacChromeConsent, macChromeConsentDialog } = require("../src/macChromeConsent");

const SERVER = "https://omnigent.example.com";

function setup(answers = []) {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "mac-chrome-consent-")),
    "consent.json",
  );
  const shown = [];
  const consent = createMacChromeConsent({
    file,
    showDialog: async (options) => {
      shown.push(options);
      return answers.shift();
    },
  });
  return { consent, file, shown };
}

describe("macChromeConsent", () => {
  it("asks once per session and remembers the answer on this device", async () => {
    const { consent, file, shown } = setup([true, false]);
    assert.equal(consent.get(SERVER, "s1"), undefined);
    assert.equal(await consent.ask(SERVER, "s1", { sessionTitle: "Fix the build" }), true);
    assert.equal(await consent.ask(SERVER, "s1"), true);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].sessionTitle, "Fix the build");
    assert.equal(await consent.ask(SERVER, "s2"), false);
    assert.equal(shown.length, 2);
    const reread = createMacChromeConsent({ file, showDialog: () => assert.fail("asked again") });
    assert.equal(reread.get(SERVER, "s1"), true);
    assert.equal(reread.get(SERVER, "s2"), false);
    assert.equal(reread.get("https://other.example.com", "s1"), undefined, "per server");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it("shows one dialog for asks that overlap, as every window hears the action", async () => {
    let release;
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mac-chrome-consent-")), "c.json");
    let shown = 0;
    const consent = createMacChromeConsent({
      file,
      showDialog: () => {
        shown += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const asks = [consent.ask(SERVER, "s1"), consent.ask(SERVER, "s1"), consent.ask(SERVER, "s1")];
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    release(true);
    assert.deepEqual(await Promise.all(asks), [true, true, true]);
    assert.equal(shown, 1);
  });

  it("is revocable, and isn't asked again once revoked", async () => {
    const { consent, shown } = setup([true]);
    await consent.ask(SERVER, "s1");
    consent.revoke(SERVER, "s1");
    assert.equal(consent.get(SERVER, "s1"), false);
    assert.equal(await consent.ask(SERVER, "s1"), false);
    assert.equal(shown.length, 1);
    consent.set(SERVER, "s1", true);
    assert.equal(consent.get(SERVER, "s1"), true);
  });

  it("remembers nothing when the dialog gives no answer, and reads a corrupt file as unasked", async () => {
    const { consent, file } = setup([undefined]);
    assert.equal(await consent.ask(SERVER, "s1"), false);
    assert.equal(consent.get(SERVER, "s1"), undefined);
    fs.writeFileSync(file, "{not json");
    assert.equal(consent.get(SERVER, "s1"), undefined);
  });

  it("defaults the native dialog to Don't Allow", async () => {
    const calls = [];
    const dialog = {
      showMessageBox: async (...args) => {
        calls.push(args);
        return { response: 1 };
      },
    };
    assert.equal(
      await macChromeConsentDialog(dialog)({ server: SERVER, sessionTitle: "T" }),
      false,
    );
    const options = calls[0].at(-1);
    assert.deepEqual(options.buttons, ["Allow", "Don't Allow"]);
    assert.equal(options.defaultId, 1);
    assert.equal(options.cancelId, 1);
    assert.match(options.detail, /"T" on https:\/\/omnigent\.example\.com/);
  });
});
