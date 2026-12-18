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

const { CHROME_EXECUTABLE, launchPipeChrome } = require("../src/macChrome");
const { createMacChromeHost } = require("../src/macChromeHost");
const { registerMacChromeAgentIpc } = require("../src/macChromeAgentIpc");

const enabled =
  process.env.OMNIGENT_REAL_CHROME_TEST === "1" &&
  process.platform === "darwin" &&
  fs.existsSync(CHROME_EXECUTABLE);
const SERVER = "https://omnigent.example.com";
// A public-looking site, served by a local forward proxy as the Mac's proxy would.
const BENIGN = "benign.example.com";
const BENIGN_ADDRESS = "93.184.215.14";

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
    let proxy;
    let proxyPort;
    const proxied = [];
    const benignPages = new Map();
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
      proxy = http.createServer((request, response) => {
        const url = new URL(request.url);
        proxied.push(url.pathname);
        const page = benignPages.get(url.pathname);
        response.setHeader("content-type", page?.type ?? "text/html");
        response.end(page?.body ?? "<title>benign</title><p>benign</p>");
      });
      await new Promise((resolve) => {
        proxy.listen(0, "127.0.0.1", resolve);
      });
      proxyPort = proxy.address().port;
      const extraArgs = [
        `--proxy-server=http://127.0.0.1:${proxyPort}`,
        `--unsafely-treat-insecure-origin-as-secure=http://${BENIGN}`,
      ];
      host = createMacChromeHost({
        userDataPath,
        isServerSender: () => true,
        showConsentDialog: async () => true,
        ownerOptions: {
          launcher: (options) =>
            launchPipeChrome({ ...options, args: [...extraArgs, ...options.args] }),
        },
      });
      const handlers = new Map();
      registerMacChromeAgentIpc(host, {
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        BrowserWindow: { fromWebContents: () => null },
        resolveHost: async (hostname) => (hostname === BENIGN ? [BENIGN_ADDRESS] : []),
        resolveProxy: async (url) =>
          new URL(url).hostname === BENIGN ? `PROXY 127.0.0.1:${proxyPort}` : "DIRECT",
      });
      const mainFrame = { url: `${SERVER}/c/s1` };
      const event = { sender: { getURL: () => mainFrame.url, mainFrame }, senderFrame: mainFrame };
      invoke = (channel, args) => handlers.get(channel)(event, args);
      await invoke("omnigent:mac-chrome:consent", { sessionId: "s1", op: "ask" });
    });

    after(async () => {
      await host.quitAll();
      victim.close();
      proxy.close();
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

    it("lets a public pop-up an agent's click opens load, and the agent use it", async () => {
      benignPages.set("/opener", {
        body: `<a id="open" target="_blank" href="http://${BENIGN}/popup">open</a>`,
      });
      benignPages.set("/popup", { body: "<title>the pop-up</title><p>popped</p>" });
      assert.deepEqual(await agent("navigate", { url: `http://${BENIGN}/opener` }), { ok: true });
      const click = await agent("perform", { action: "click", params: { selector: "#open" } });
      assert.equal(click.ok, true, JSON.stringify(click));
      const deadline = Date.now() + 10000;
      // oxlint-disable-next-line no-await-in-loop -- waits for the pop-up's page to load
      while (!proxied.includes("/popup") && Date.now() < deadline) await sleep(100);
      assert.ok(proxied.includes("/popup"), JSON.stringify(proxied));
      const listed = await agent("tabs", { params: { action: "list" } });
      const popup = listed.data.tabs.find((tab) => tab.url === `http://${BENIGN}/popup`);
      assert.ok(popup, JSON.stringify(listed.data.tabs));
      await agent("tabs", { params: { action: "select", tab_id: popup.tab_id } });
      const snapshot = await agent("perform", { action: "snapshot" });
      assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
      assert.match(snapshot.result, /the pop-up/);
      assert.deepEqual(hits, []);
    });

    it("keeps a service worker a page registers from the Mac's localhost", async () => {
      benignPages.set("/sw-page", {
        body: `<script>navigator.serviceWorker.register("/sw.js")
          .then(() => navigator.serviceWorker.ready)
          .then(() => { document.title = "registered"; })
          .catch((error) => { document.title = "failed " + error; });</script>`,
      });
      benignPages.set("/sw.js", {
        type: "text/javascript",
        body: `self.addEventListener("install", (event) => event.waitUntil(
          fetch("http://127.0.0.1:${port}/sw-install").catch(() => {})));
          fetch("http://127.0.0.1:${port}/sw-start").catch(() => {});`,
      });
      assert.deepEqual(await agent("navigate", { url: `http://${BENIGN}/sw-page` }), { ok: true });
      await sleep(3000);
      assert.ok(proxied.includes("/sw.js"), "the worker was fetched");
      assert.equal((await inAgentTab("document.title")).result.value, "registered");
      assert.deepEqual(hits, []);
    });

    it("keeps a service worker from the Mac's localhost after its tab has left", async () => {
      benignPages.set("/linger-page", {
        body: `<script>navigator.serviceWorker.register("/linger-sw.js");</script>`,
      });
      benignPages.set("/linger-sw.js", {
        type: "text/javascript",
        body: `self.addEventListener("install", (event) => event.waitUntil(
          new Promise((resolve) => setTimeout(resolve, 1500)).then(() =>
            fetch("http://127.0.0.1:${port}/linger").catch(() => {}))));`,
      });
      assert.deepEqual(await agent("navigate", { url: `http://${BENIGN}/linger-page` }), {
        ok: true,
      });
      const deadline = Date.now() + 5000;
      // oxlint-disable-next-line no-await-in-loop -- waits for the worker's script to load
      while (!proxied.includes("/linger-sw.js") && Date.now() < deadline) await sleep(50);
      // The tab leaves while the worker is still installing.
      assert.deepEqual(await agent("navigate", { url: "about:blank" }), { ok: true });
      await sleep(3000);
      assert.ok(proxied.includes("/linger-sw.js"), "the worker was fetched");
      assert.deepEqual(hits, []);
    });

    it("acts in a background tab as fast as in the front one", async () => {
      assert.deepEqual(await agent("navigate", { url: `http://${BENIGN}/front` }), { ok: true });
      const first = (await agent("tabs", { params: { action: "list" } })).data.current_tab_id;
      await agent("tabs", { params: { action: "new", url: `http://${BENIGN}/second` } });
      await agent("tabs", { params: { action: "select", tab_id: first } });
      await inAgentTab(
        `document.body.innerHTML = '<button id="b" onclick="this.textContent=1">b</button>'; true`,
      );
      const startedAt = Date.now();
      const click = await agent("perform", { action: "click", params: { selector: "#b" } });
      const clickMs = Date.now() - startedAt;
      assert.equal(click.ok, true, JSON.stringify(click));
      console.log(`click in a tab that was in the background: ${clickMs} ms`);
      assert.ok(clickMs < 2000, `${clickMs} ms`);
    });

    it("sizes screenshots in CSS pixels, at most 1568 on the long side", async () => {
      const shot = await agent("screenshot");
      assert.equal(shot.ok, true, JSON.stringify(shot));
      const size = jpegSize(shot.dataUrl.split(",")[1]);
      assert.ok(size && Math.max(size.width, size.height) <= 1568, JSON.stringify(size));
      const css = (await inAgentTab("[innerWidth, innerHeight]")).result.value;
      // The long side is capped, so a tall window scales its width down too.
      const expectedWidth = css[0] * Math.min(1, 1568 / Math.max(css[0], css[1]));
      assert.ok(Math.abs(size.width - expectedWidth) <= 2, `${JSON.stringify(size)} vs ${css}`);
    });
  },
);
