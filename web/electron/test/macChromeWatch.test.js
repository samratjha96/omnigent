// Tests for src/macChromeWatch.js, run with `node --test`: an agent-used Mac
// Chrome tab held to the agent navigation policy, against an in-process fake
// DevTools endpoint. Name resolution is injected, so nothing touches DNS.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { CdpConnection } = require("../src/macChromeCdp");
const {
  CHECKING_ERROR,
  MacChromeWatch,
  UNGUARDED_ERROR,
  UNSEEN_ERROR,
} = require("../src/macChromeWatch");
const { FakeCdpBrowser } = require("./fixtures/fakeCdpBrowser");

const tick = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const ADDRESSES = {
  "public.example": ["93.184.215.14"],
  "other.example": ["151.101.1.140"],
  "intranet.corp": ["10.1.2.3"],
  "rebind.example": ["93.184.215.15"],
};

async function setup({ resolveHost, now } = {}) {
  const lookups = [];
  const browser = new FakeCdpBrowser({
    ipFor: (url) => (new URL(url).hostname === "rebind.example" ? "192.168.1.9" : "93.184.215.14"),
  });
  const connection = new CdpConnection(browser.transport());
  const [targetId] = browser.targets.keys();
  const page = await connection.attachToTarget(targetId);
  const watch = new MacChromeWatch(page, {
    resolveHost:
      resolveHost ??
      (async (hostname) => {
        lookups.push(hostname);
        return ADDRESSES[hostname] ?? [];
      }),
    now,
  });
  await watch.start();
  return { browser, connection, page, targetId, watch, lookups };
}

describe("macChromeWatch — requests", () => {
  it("lets public requests through and blocks private ones, the Mac's own localhost included", async () => {
    const { browser, targetId } = await setup();
    assert.equal(
      (await browser.request(targetId, "https://public.example/a.png")).method,
      "Fetch.continueRequest",
    );
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1:8080/",
      "http://[::1]/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "https://intranet.corp/",
      "https://unresolvable.example/",
      "file:///etc/passwd",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one request per case
      const decision = await browser.request(targetId, url);
      assert.equal(decision.method, "Fetch.failRequest", url);
      assert.equal(decision.errorReason, "BlockedByClient", url);
    }
    assert.equal(
      (await browser.request(targetId, "data:text/plain,hi")).method,
      "Fetch.continueRequest",
    );
  });

  it("reuses an origin's verdict for 30 seconds, then judges it again", async () => {
    let clock = 0;
    const { browser, targetId, lookups } = await setup({ now: () => clock });
    await browser.request(targetId, "https://public.example/1");
    await browser.request(targetId, "https://public.example/2");
    assert.deepEqual(lookups, ["public.example"]);
    clock += 31000;
    await browser.request(targetId, "https://public.example/3");
    assert.deepEqual(lookups, ["public.example", "public.example"]);
  });
});

describe("macChromeWatch — documents shown to the agent", () => {
  it("withholds a page loaded before the watch, until it loads again under it", async () => {
    const browser = new FakeCdpBrowser();
    const connection = new CdpConnection(browser.transport());
    const [targetId] = browser.targets.keys();
    browser.navigateTo(browser.targets.get(targetId), "https://public.example/");
    const page = await connection.attachToTarget(targetId);
    const watch = new MacChromeWatch(page, { resolveHost: async () => ["93.184.215.14"] });
    await watch.start();
    assert.equal(watch.documentError(), UNSEEN_ERROR);
    await page.sendCommand("Page.reload");
    await tick();
    assert.equal(watch.documentError(), null);
  });

  it("shows about:blank, and a document Chrome fetched from a public address", async () => {
    const { page, watch } = await setup();
    assert.equal(watch.documentError(), null);
    await page.sendCommand("Page.navigate", { url: "https://public.example/" });
    await tick();
    assert.equal(watch.documentError(), null);
  });

  it("withholds a document Chrome fetched from a private address after the check passed", async () => {
    const { page, watch } = await setup();
    await page.sendCommand("Page.navigate", { url: "https://rebind.example/" });
    await tick();
    assert.match(watch.documentError(), /192\.168\.1\.9|blocked|not allowed/i);
  });

  it("withholds a page that opened a WebSocket to a private host, and says so while checking", async () => {
    let release;
    const { browser, targetId, page, watch } = await setup({
      resolveHost: (hostname) =>
        hostname === "slow.example"
          ? new Promise((resolve) => {
              release = () => resolve(["10.0.0.5"]);
            })
          : Promise.resolve(ADDRESSES[hostname] ?? []),
    });
    await page.sendCommand("Page.navigate", { url: "https://public.example/" });
    await tick();
    browser.webSocket(targetId, "wss://slow.example/socket");
    await tick();
    assert.equal(watch.documentError(), CHECKING_ERROR);
    release();
    await tick();
    await tick();
    assert.match(watch.documentError(), /slow\.example/);
  });
});

describe("macChromeWatch — child frames and workers", () => {
  it("holds a child to the policy before resuming it", async () => {
    const { browser, targetId, watch } = await setup();
    browser.attachChild(targetId, "CHILD1");
    await tick();
    await tick();
    const methods = browser.commands("CHILD1").map((m) => m.method);
    assert.deepEqual(methods.slice(0, 2), ["Network.enable", "Fetch.enable"]);
    assert.equal(methods.at(-1), "Runtime.runIfWaitingForDebugger");
    assert.equal(watch.documentError(), null);
    const decision = await browser.request(targetId, "http://10.0.0.1/", { sessionId: "CHILD1" });
    assert.equal(decision.method, "Fetch.failRequest");
  });

  it("leaves a child it can't hold paused, and withholds the page", async () => {
    const { browser, targetId, watch } = await setup();
    browser.failChildCommand = "Fetch.enable";
    browser.attachChild(targetId, "CHILD2");
    await tick();
    await tick();
    const methods = browser.commands("CHILD2").map((m) => m.method);
    assert.ok(!methods.includes("Runtime.runIfWaitingForDebugger"));
    assert.equal(watch.documentError(), UNGUARDED_ERROR);
  });
});
