// Tests for the desktop's agent actions on its Mac Chrome, run with `node --test`:
// src/macChromeHost.js, src/macChromeAgentIpc.js and src/macChromeAgent.js
// behind a stand-in ipcMain, with the real MacChrome owner launching an
// in-process fake DevTools endpoint through its launcher seam.

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createMacChromeHost } = require("../src/macChromeHost");
const { registerMacChromeAgentIpc } = require("../src/macChromeAgentIpc");
const { fakeLauncher } = require("./fixtures/fakeCdpBrowser");

const SERVER = "https://omnigent.example.com";
const hosts = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.quitAll()));
});

const ADDRESSES = { "public.example": ["93.184.215.14"], "second.example": ["93.184.215.20"] };

function setup({ consentAnswers = [] } = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "mac-chrome-agent-"));
  const browsers = [];
  const dialogs = [];
  const host = createMacChromeHost({
    userDataPath,
    platform: "darwin",
    isServerSender: (event) => event.trusted === true,
    showConsentDialog: async (options) => {
      dialogs.push(options);
      return consentAnswers.shift();
    },
    ownerOptions: { executablePath: process.execPath, launcher: fakeLauncher(browsers) },
  });
  hosts.push(host);
  const handlers = new Map();
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  registerMacChromeAgentIpc(host, {
    ipcMain,
    BrowserWindow: { fromWebContents: () => null },
    resolveHost: async (hostname) => ADDRESSES[hostname] ?? [],
  });
  const event = (url = `${SERVER}/c/abc`, trusted = true) => {
    const mainFrame = { url };
    return { trusted, sender: { getURL: () => url, mainFrame }, senderFrame: mainFrame };
  };
  const invoke = (channel, args, from = event()) => handlers.get(channel)(from, args);
  const agent = (sessionId, op, extra = {}) =>
    invoke("omnigent:mac-chrome:agent", { sessionId, op, deadlineAt: Date.now() + 5000, ...extra });
  const allow = (sessionId) => invoke("omnigent:mac-chrome:consent", { sessionId, op: "allow" });
  return { host, invoke, agent, allow, browsers, dialogs, event, userDataPath };
}

describe("macChrome agent IPC — who may use it", () => {
  it("answers only a server window's own page", async () => {
    const { invoke, event } = setup();
    assert.throws(
      () => invoke("omnigent:mac-chrome:device-id", {}, event(`${SERVER}/`, false)),
      /server window/,
    );
    const framed = event();
    framed.senderFrame = { url: `${SERVER}/frame` };
    assert.throws(() => invoke("omnigent:mac-chrome:device-id", {}, framed), /own page/);
    const id = await invoke("omnigent:mac-chrome:device-id", {});
    assert.match(id, /^mac-[0-9a-f-]{36}$/);
    assert.equal(await invoke("omnigent:mac-chrome:device-id", {}), id, "minted once");
  });

  it("refuses actions until the session's consent is given, without launching Chrome", async () => {
    const { agent, browsers, allow } = setup();
    const refused = await agent("s1", "navigate", { url: "https://public.example/" });
    assert.deepEqual(refused, {
      ok: false,
      error: "this session's agent may not use your Mac's Chrome",
    });
    assert.equal(browsers.length, 0);
    await allow("s1");
    assert.deepEqual(await agent("s1", "navigate", { url: "https://public.example/" }), {
      ok: true,
    });
    assert.equal(browsers.length, 1);
  });

  it("asks consent once through the dialog, and revokes it", async () => {
    const { invoke, dialogs } = setup({ consentAnswers: [true] });
    const consent = (op) =>
      invoke("omnigent:mac-chrome:consent", { sessionId: "s1", op, sessionTitle: "T" });
    assert.equal(await consent("get"), null);
    assert.equal(await consent("ask"), true);
    assert.equal(await consent("ask"), true);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].server, SERVER);
    await consent("revoke");
    assert.equal(await consent("get"), false);
  });

  it("refuses malformed session ids", async () => {
    const { agent } = setup();
    const result = await agent("../etc", "navigate", { url: "https://public.example/" });
    assert.equal(result.ok, false);
    assert.match(result.error, /valid sessionId/);
  });
});

describe("macChrome agent — actions in the session's own tabs", () => {
  it("navigates, refusing private and the Mac's own addresses before Chrome is asked", async () => {
    const { agent, allow, browsers } = setup();
    await allow("s1");
    assert.deepEqual(await agent("s1", "navigate", { url: "https://public.example/" }), {
      ok: true,
    });
    const [browser] = browsers;
    const navigations = () => browser.sent.filter((m) => m.method === "Page.navigate").length;
    for (const url of ["http://localhost:8080/", "http://10.0.0.1/", "https://unknown.example/"]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per case
      const result = await agent("s1", "navigate", { url });
      assert.equal(result.ok, false, url);
      assert.match(result.error, /blocked/, url);
    }
    assert.equal(navigations(), 1);
  });

  it("keeps each session in its own tab", async () => {
    const { agent, allow, browsers } = setup();
    await allow("s1");
    await allow("s2");
    await agent("s1", "navigate", { url: "https://public.example/" });
    await agent("s2", "navigate", { url: "https://second.example/" });
    const [browser] = browsers;
    const urls = [...browser.targets.values()].map((page) => page.url).sort();
    assert.deepEqual(urls, ["https://public.example/", "https://second.example/"]);
    const listed = await agent("s1", "tabs", { params: { action: "list" } });
    assert.equal(listed.ok, true);
    assert.deepEqual(
      listed.data.tabs.map((tab) => tab.url),
      ["https://public.example/"],
    );
  });

  it("takes a JPEG screenshot at CSS size, capped for the model", async () => {
    const { agent, allow, browsers } = setup();
    await allow("s1");
    await agent("s1", "navigate", { url: "https://public.example/" });
    const shot = await agent("s1", "screenshot");
    assert.equal(shot.ok, true);
    assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
    const capture = browsers[0].sent.find((m) => m.method === "Page.captureScreenshot");
    assert.equal(capture.params.format, "jpeg");
    assert.equal(capture.params.quality, 80);
    assert.equal(capture.params.clip.width, 1600);
    assert.equal(capture.params.clip.scale, 1568 / 1600);
  });

  it("runs a snapshot's page script, and goes back in history", async () => {
    const { agent, allow, browsers } = setup();
    await allow("s1");
    await agent("s1", "navigate", { url: "https://public.example/" });
    await agent("s1", "navigate", { url: "https://second.example/" });
    browsers[0].evaluate = () => ({
      result: { type: "string", value: '{"url":"https://second.example/","refs":[]}' },
    });
    const snapshot = await agent("s1", "perform", { action: "snapshot" });
    assert.deepEqual(snapshot, { ok: true, result: '{"url":"https://second.example/","refs":[]}' });
    const back = await agent("s1", "perform", { action: "go_back" });
    assert.equal(back.ok, true);
    assert.equal(JSON.parse(back.result).url, "https://public.example/");
  });

  it("opens, selects and closes only the session's tabs", async () => {
    const { agent, allow } = setup();
    await allow("s1");
    await allow("s2");
    const first = (await agent("s1", "tabs", { params: { action: "list" } })).data.current_tab_id;
    const opened = await agent("s1", "tabs", {
      params: { action: "new", url: "https://second.example/" },
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.data.url, "https://second.example/");
    const other = (await agent("s2", "tabs", { params: { action: "list" } })).data.current_tab_id;
    const stolen = await agent("s1", "tabs", { params: { action: "close", tab_id: other } });
    assert.equal(stolen.ok, false);
    const refusedNew = await agent("s1", "tabs", {
      params: { action: "new", url: "http://192.168.0.1/" },
    });
    assert.equal(refusedNew.ok, false);
    const selected = await agent("s1", "tabs", { params: { action: "select", tab_id: first } });
    assert.deepEqual(selected, { ok: true, data: { tab_id: first } });
    const closed = await agent("s1", "tabs", {
      params: { action: "close", tab_id: opened.data.tab_id },
    });
    assert.deepEqual(closed, {
      ok: true,
      data: { closed_tab_id: opened.data.tab_id, current_tab_id: first },
    });
  });

  it("withholds a page Chrome fetched from a private address", async () => {
    const { agent, allow, browsers } = setup();
    await allow("s1");
    await agent("s1", "navigate", { url: "https://public.example/" });
    const [browser] = browsers;
    browser.ipFor = () => "10.9.9.9";
    await agent("s1", "perform", { action: "reload" });
    const snapshot = await agent("s1", "perform", { action: "snapshot" });
    assert.equal(snapshot.ok, false);
    const shot = await agent("s1", "screenshot");
    assert.equal(shot.ok, false);
  });

  it("never acts in the user's sign-in window", async () => {
    const { agent, allow, host, browsers } = setup();
    await allow("s1");
    const owner = host.ownerForServer(SERVER);
    await owner.signInHeaded("https://accounts.google.com/");
    const result = await agent("s1", "navigate", { url: "https://public.example/" });
    assert.deepEqual(result, {
      ok: false,
      error: "the user is signing in to their Mac's Chrome; try again once they close its window",
    });
    assert.equal(
      browsers.at(-1).sent.some((m) => m.method === "Page.navigate"),
      false,
    );
  });

  it("starts fresh tabs after Chrome restarts", async () => {
    const { agent, allow, browsers, host } = setup();
    await allow("s1");
    await agent("s1", "navigate", { url: "https://public.example/" });
    const resets = [];
    host.events.on("tabs-reset", (reset) => resets.push(reset));
    browsers[0].close("crashed");
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    assert.deepEqual(resets, [{ server: SERVER, sessions: ["s1"] }]);
    assert.deepEqual(await agent("s1", "navigate", { url: "https://second.example/" }), {
      ok: true,
    });
    assert.equal(browsers.length, 2);
  });
});
