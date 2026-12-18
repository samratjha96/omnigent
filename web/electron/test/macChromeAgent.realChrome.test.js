// Opt-in check of the agent's Mac Chrome guard against the Mac's real Google
// Chrome, in a throwaway profile, with a local "victim" server on 127.0.0.1:
//   OMNIGENT_REAL_CHROME_TEST=1 node --test test/macChromeAgent.realChrome.test.js
// Skipped everywhere else, CI included.

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { CHROME_EXECUTABLE } = require("../src/macChrome");
const { createMacChromeHost } = require("../src/macChromeHost");
const { registerMacChromeAgentIpc } = require("../src/macChromeAgentIpc");

const enabled =
  process.env.OMNIGENT_REAL_CHROME_TEST === "1" &&
  process.platform === "darwin" &&
  fs.existsSync(CHROME_EXECUTABLE);
const SERVER = "https://omnigent.example.com";

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The pixel size in a JPEG's start-of-frame marker. */
function jpegSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  for (let offset = 2; offset < bytes.length;) {
    const marker = bytes[offset + 1];
    const length = bytes.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

describe(
  "macChrome agent — real Google Chrome",
  { skip: !enabled && "set OMNIGENT_REAL_CHROME_TEST=1 on a Mac with Chrome" },
  () => {
    const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "mac-chrome-agent-real-"));
    const hits = [];
    let victim;
    let port;
    let host;
    let invoke;
    let nextAction = 1;

    before(async () => {
      victim = http.createServer((request, response) => {
        hits.push(`${request.method} ${request.url}`);
        response.end("victim");
      });
      await new Promise((resolve) => {
        victim.listen(0, "127.0.0.1", resolve);
      });
      port = victim.address().port;
      host = createMacChromeHost({
        userDataPath,
        isServerSender: () => true,
        showConsentDialog: async () => true,
      });
      const handlers = new Map();
      registerMacChromeAgentIpc(host, {
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        BrowserWindow: { fromWebContents: () => null },
      });
      const mainFrame = { url: `${SERVER}/c/s1` };
      const event = { sender: { getURL: () => mainFrame.url, mainFrame }, senderFrame: mainFrame };
      invoke = (channel, args) => handlers.get(channel)(event, args);
      await invoke("omnigent:mac-chrome:consent", { sessionId: "s1", op: "ask" });
    });

    after(async () => {
      await host.quitAll();
      victim.close();
      fs.rmSync(userDataPath, { recursive: true, force: true });
    });

    const agent = (op, extra = {}) =>
      invoke("omnigent:mac-chrome:agent", {
        sessionId: "s1",
        op,
        actionId: `baction_real_${nextAction++}`,
        claimToken: "tok",
        deadlineAt: Date.now() + 20000,
        ...extra,
      });

    /** Run script in the agent's tab, as the page itself would. */
    async function inAgentTab(expression) {
      const { connection, tabs } = await host.tabsFor(host.ownerForServer(SERVER), SERVER);
      const page = await connection.attachToTarget(await tabs.agentTab("s1"));
      try {
        return await page.sendCommand("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        });
      } finally {
        await page.detach();
      }
    }

    it("keeps pop-ups an agent tab opens away from the Mac's localhost", async () => {
      assert.deepEqual(await agent("navigate", { url: "about:blank" }), { ok: true });
      await inAgentTab(`document.body.innerHTML = '<a id="link" target="_blank" href="http://127.0.0.1:${port}/link-blank">link</a>' +
        '<form id="form" method="POST" target="_blank" action="http://127.0.0.1:${port}/form-post"></form>'; true`);
      const click = await agent("perform", { action: "click", params: { selector: "#link" } });
      assert.equal(click.ok, true, JSON.stringify(click));
      await inAgentTab(
        `window.open("http://127.0.0.1:${port}/popup-open"); document.getElementById("form").submit(); true`,
      );
      await sleep(2000);
      assert.deepEqual(hits, []);
    });

    it("keeps a tab with a dedicated worker usable, and the worker's fetches held", async () => {
      await inAgentTab(`window.worker = new Worker(URL.createObjectURL(new Blob(
        ["fetch('http://127.0.0.1:${port}/worker-fetch').catch(() => {})"], { type: "text/javascript" })));
        true`);
      await sleep(1000);
      const snapshot = await agent("perform", { action: "snapshot" });
      assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
      assert.deepEqual(hits, []);
    });

    it("sizes screenshots in CSS pixels, at most 1568 on the long side", async () => {
      const shot = await agent("screenshot");
      assert.equal(shot.ok, true, JSON.stringify(shot));
      const size = jpegSize(shot.dataUrl.split(",")[1]);
      assert.ok(size && Math.max(size.width, size.height) <= 1568, JSON.stringify(size));
      const css = (await inAgentTab("[innerWidth, innerHeight]")).result.value;
      assert.ok(
        Math.abs(size.width - Math.min(css[0], 1568)) <= 2,
        `${JSON.stringify(size)} vs ${css}`,
      );
    });
  },
);
