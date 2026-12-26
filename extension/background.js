/**
 * Background service worker — the only part that talks to the native host.
 * Keeps ONE persistent connection so the vault's OS key is resolved once, and
 * correlates requests/responses by id. Passwords flow browser <-> vault only.
 *
 * The connection is opened at startup and kept alive, because the native host also
 * serves the bridge socket: when Claude asks to fill an entry, the host sends
 * { type:"bridge_fill" } here and this worker fills the focused field of the active tab.
 * Entries tagged MENU_TAG are offered in the right-click menu of editable fields, and
 * the keyboard shortcut fills the entry named SHORTCUT_ENTRY.
 */
const HOST = "com.mtarikucar.ccpm";
// Version of THIS worker's code. Must equal manifest.json "version" (checked by the tests):
// the popup compares it with the manifest on disk to spot a stale worker.
const WORKER_VERSION = "1.3.0";
const MENU_TAG = "kisayol"; // entries with this tag appear under "Kasadan doldur"
const SHORTCUT_ENTRY = "temel"; // entry filled by the keyboard shortcut (Alt+Shift+P)

let port = null;
let seq = 0;
const pending = new Map();

function getPort() {
  if (port) return port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    port = null;
    return null;
  }
  port.onMessage.addListener((resp) => {
    if (resp && (resp.type === "bridge_fill" || resp.type === "bridge_fill_page")) {
      onBridgeFill(resp);
      return;
    }
    if (resp && resp.type === "bridge_code_waiting") {
      onCodeWaiting(resp);
      return;
    }
    if (resp && resp.type === "bridge_fill_code") {
      onFillCode(resp);
      return;
    }
    const rid = resp && resp._rid;
    const resolve = pending.get(rid);
    if (resolve) {
      pending.delete(rid);
      resolve(resp);
    }
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : "disconnected";
    for (const resolve of pending.values()) resolve({ ok: false, error: err });
    pending.clear();
    port = null;
  });
  return port;
}

function nativeRequest(message) {
  return new Promise((resolve) => {
    const p = getPort();
    if (!p) return resolve({ ok: false, error: "native host not reachable — run `pm-cli browser-install`" });
    const rid = ++seq;
    pending.set(rid, resolve);
    try {
      p.postMessage({ ...message, _rid: rid });
    } catch (e) {
      pending.delete(rid);
      resolve({ ok: false, error: String(e) });
    }
    // Safety timeout so a stuck host doesn't hang the popup/content script.
    setTimeout(() => {
      if (pending.has(rid)) {
        pending.delete(rid);
        resolve({ ok: false, error: "timeout" });
      }
    }, 8000);
  });
}

// Extension-internal state (a login capture that must survive a page
// navigation) is kept in session storage, never sent to the native host.
async function handleInternal(msg) {
  const key = "pending:" + msg.host;
  if (msg.__internal === "stashPending") {
    await chrome.storage.session.set({ [key]: msg.cred });
    return { ok: true };
  }
  if (msg.__internal === "getPending") {
    const o = await chrome.storage.session.get(key);
    return { ok: true, cred: o[key] || null };
  }
  if (msg.__internal === "clearPending") {
    await chrome.storage.session.remove(key);
    return { ok: true };
  }
  if (msg.__internal === "workerVersion") {
    return { ok: true, version: WORKER_VERSION };
  }
  return { ok: false, error: "unknown-internal" };
}

// Content script and popup funnel their requests through here.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.__internal) handleInternal(msg).then(sendResponse);
  else
    nativeRequest(msg).then((resp) => {
      if (msg && msg.type === "save" && resp && resp.ok) scheduleMenu();
      sendResponse(resp);
    });
  return true; // keep the channel open for the async response
});

// ---- Filling a field in a tab ---------------------------------------------

async function activeWebTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !tab.id || !/^https?:/.test(tab.url || "")) return null;
  return tab;
}

/**
 * The tab to fill for a request bound to a site. An automated tab is usually not in the
 * focused window, so every window is searched; the hostname must match exactly or be a
 * subdomain. Tabs visible in their window win, then the most recently used one.
 */
async function tabOnPage(page) {
  const want = String(page || "").toLowerCase().replace(/^www\./, "");
  if (!want) return null;
  const tabs = (await chrome.tabs.query({})).filter((t) => {
    if (!t.id || !/^https?:/.test(t.url || "")) return false;
    const host = hostOf(t).replace(/^www\./, "");
    return host === want || host.endsWith("." + want);
  });
  tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0] || null;
}

function hostOf(tab) {
  try {
    return new URL(tab.url).hostname;
  } catch {
    return "";
  }
}

/**
 * Which frame should get the value. Login forms often live in an iframe (Apple, many
 * SSO pages), so look at every frame: the one whose focused element is a text field wins
 * (the page's top document then only sees the <iframe> as focused); otherwise the first
 * frame with a password field, preferring the top frame.
 */
async function pickFrame(tabId, field) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        let el = document.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
        const skip = ["hidden", "checkbox", "radio", "submit", "button", "file", "image", "reset", "range", "color"];
        const editable =
          !!el && !el.disabled && !el.readOnly &&
          (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !skip.includes(el.type)));
        return { focused: editable && document.hasFocus(), editable, password: !!document.querySelector('input[type="password"]'), otp: !!document.querySelector('input[autocomplete~="one-time-code"]') };
      },
    });
  } catch {
    return 0;
  }
  const r = (pred) => results.find((x) => x.result && pred(x.result));
  const pick =
    r((x) => x.focused) ||
    results.find((x) => x.result && x.result.editable && x.frameId !== 0) ||
    r((x) => x.editable) ||
    (field === "otp" && r((x) => x.otp)) ||
    results.find((x) => x.frameId === 0 && x.result && x.result.password) ||
    r((x) => x.password);
  return pick ? pick.frameId : 0;
}

/** Ask the content script in a tab/frame to put `value` into the focused field. */
async function fillInTab(tab, frameId, field, value) {
  const msg = { __fillValue: true, field, value };
  const opts = { frameId: frameId === undefined ? await pickFrame(tab.id, field) : frameId };
  try {
    return (await chrome.tabs.sendMessage(tab.id, msg, opts)) || { ok: false, error: "no-answer" };
  } catch {
    // The tab was opened before the extension was (re)loaded: inject the content script and retry.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [opts.frameId] }, files: ["content.js"] });
      return (await chrome.tabs.sendMessage(tab.id, msg, opts)) || { ok: false, error: "no-answer" };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
}

// A fill request from Claude, relayed by the native host. The host already read the value.
async function onBridgeFill(m) {
  const bound = m.type === "bridge_fill_page";
  const tab = bound ? await tabOnPage(m.page) : await activeWebTab();
  const r = tab
    ? await fillInTab(tab, undefined, m.field, m.value)
    : { ok: false, error: bound ? "no-matching-tab" : "no-page" };
  const p = getPort();
  if (p) p.postMessage({ type: "bridge_result", bid: m.bid, ok: !!r.ok, error: r.error, page: tab ? hostOf(tab) : undefined });
}

// ---- Codes typed by the user on the phone page -------------------------------

/** Frame of a tab that shows a one-time-code field, or null. */
async function codeFrame(tabId) {
  try {
    const target = { tabId, allFrames: true };
    await chrome.scripting.executeScript({ target, files: ["content.js"] }); // no-op where it already runs
    const results = await chrome.scripting.executeScript({
      target,
      func: () => typeof window.__ccpmHasCodeField === "function" && window.__ccpmHasCodeField(),
    });
    const hit = results.find((x) => x.result === true);
    return hit ? hit.frameId : null;
  } catch {
    return null; // a page extensions may not touch
  }
}

function bridgeReply(m, r) {
  const p = getPort();
  if (p) p.postMessage({ type: "bridge_result", bid: m.bid, ...r });
}

async function onCodeWaiting(m) {
  const tabs = (await chrome.tabs.query({ discarded: false })).filter((t) => t.id && /^https?:/.test(t.url || ""));
  // One hung tab must not hide the others.
  const limit = (p) => Promise.race([p, new Promise((res) => setTimeout(() => res(null), 3000))]);
  const frames = await Promise.all(tabs.map((t) => limit(codeFrame(t.id))));
  const waiting = tabs
    .filter((_t, i) => frames[i] !== null)
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
    .map((t) => ({ tabId: t.id, page: hostOf(t) }));
  bridgeReply(m, { ok: true, waiting });
}

async function onFillCode(m) {
  const tab = await chrome.tabs.get(m.tabId).catch(() => null);
  // The tab may have moved on since the phone listed it.
  if (!tab || hostOf(tab) !== m.page) return bridgeReply(m, { ok: false, error: "no-matching-tab" });
  const frameId = await codeFrame(tab.id);
  if (frameId === null) return bridgeReply(m, { ok: false, error: "no-field", page: m.page });
  const r = await fillInTab(tab, frameId, "otp", m.value);
  bridgeReply(m, { ok: !!r.ok, error: r.error, page: m.page });
}

// ---- Right-click menu: "Kasadan doldur" -> entries tagged MENU_TAG ---------

const ignoreError = () => void chrome.runtime.lastError;
let menuSignature = null;
let menuBuild = Promise.resolve();

async function rebuildMenu(onlyIfChanged) {
  const r = await nativeRequest({ type: "list_tag", tag: MENU_TAG });
  const entries = (r && r.ok && r.entries) || [];
  const signature = JSON.stringify(entries);
  if (onlyIfChanged && signature === menuSignature) return;
  menuSignature = signature;
  await chrome.contextMenus.removeAll();
  const add = (props) => chrome.contextMenus.create({ contexts: ["editable"], ...props }, ignoreError);
  add({ id: "ccpm", title: "Kasadan doldur" });
  if (entries.length === 0) {
    add({ id: "ccpm-empty", parentId: "ccpm", title: `('${MENU_TAG}' etiketli kayıt yok)`, enabled: false });
  }
  for (const e of entries) {
    add({ id: `e|${e.id}`, parentId: "ccpm", title: e.name });
    add({ id: `p|${e.id}`, parentId: `e|${e.id}`, title: "Parola" });
    if (e.username) add({ id: `u|${e.id}`, parentId: `e|${e.id}`, title: `Kullanıcı adı (${e.username})` });
  }
  add({ id: "ccpm-sep", parentId: "ccpm", type: "separator" });
  add({ id: "ccpm-refresh", parentId: "ccpm", title: "↻ Listeyi yenile" });
}

// Serialised so two rebuilds never interleave (duplicate menu ids).
function scheduleMenu(onlyIfChanged = false) {
  menuBuild = menuBuild.then(() => rebuildMenu(onlyIfChanged)).catch(() => undefined);
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = String(info.menuItemId);
  if (id === "ccpm-refresh") return scheduleMenu();
  const [kind, entryId] = id.split("|");
  if ((kind !== "p" && kind !== "u") || !tab) return;
  const g = await nativeRequest({ type: "get", id: entryId });
  if (!g || !g.ok) return;
  const field = kind === "u" ? "username" : "password";
  const value = field === "username" ? g.username : g.password;
  if (value) await fillInTab(tab, info.frameId, field, value);
});

// ---- Keyboard shortcut: fill SHORTCUT_ENTRY's password ---------------------

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "fill-temel") return;
  const tab = await activeWebTab();
  if (!tab) return;
  const g = await nativeRequest({ type: "get", id: SHORTCUT_ENTRY });
  if (g && g.ok && g.password) await fillInTab(tab, undefined, "password", g.password);
});

// ---- Startup and keep-alive --------------------------------------------------
// An open native-messaging port keeps this worker alive; the alarm reconnects if the
// host ever exits and picks up newly tagged entries for the menu.

chrome.alarms.create("ccpm-keepalive", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "ccpm-keepalive") return;
  getPort();
  scheduleMenu(true);
});
chrome.runtime.onInstalled.addListener(() => scheduleMenu());
chrome.runtime.onStartup.addListener(() => scheduleMenu());
getPort();
scheduleMenu();
