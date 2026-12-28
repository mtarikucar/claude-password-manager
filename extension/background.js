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
const WORKER_VERSION = "1.4.3";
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
    if (resp && resp.type === "bridge_tab") {
      onTab(resp);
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
  return (await tabsOnPage(page))[0] || null;
}

async function tabsOnPage(page) {
  const want = String(page || "").toLowerCase().replace(/^www\./, "");
  if (!want) return [];
  const tabs = (await chrome.tabs.query({})).filter((t) => {
    if (!t.id || !/^https?:/.test(t.url || "")) return false;
    const host = hostOf(t).replace(/^www\./, "");
    return host === want || host.endsWith("." + want);
  });
  tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs;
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

// ---- Tabs handed to the user, shown and operated on the phone page ----------
//
// Only a tab that was handed over (`pm-cli hand <site>`) can be seen or operated, for
// HANDED_MS at most. The debugger is attached only while the phone page shows the tab.

const HANDED_MS = 12 * 3600 * 1000;
const VIEW_IDLE_MS = 20000;
// While shown, the tab is laid out at this size: a desktop-wide page is unreadable and
// impossible to tap on a phone. Detaching the debugger restores the real size.
const VIEW = { width: 480, height: 760 };
const KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};
const viewing = new Map(); // tabId -> idle timer; present while the debugger is attached

async function handedTabs() {
  const { handed = {} } = await chrome.storage.session.get("handed");
  const now = Date.now();
  return Object.fromEntries(Object.entries(handed).filter(([, h]) => h.until > now));
}

async function handTab(tabId, note) {
  const handed = await handedTabs();
  handed[tabId] = { note: String(note || "").slice(0, 200), until: Date.now() + HANDED_MS };
  await chrome.storage.session.set({ handed });
}

async function unhandTab(tabId) {
  const handed = await handedTabs();
  delete handed[tabId];
  await chrome.storage.session.set({ handed });
  await stopViewing(tabId);
}

async function stopViewing(tabId) {
  if (!viewing.has(tabId)) return;
  clearTimeout(viewing.get(tabId));
  viewing.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
  clearTimeout(viewing.get(tabId));
  viewing.delete(tabId);
});

const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params);

async function startViewing(tabId) {
  if (viewing.has(tabId)) {
    clearTimeout(viewing.get(tabId));
  } else {
    await chrome.debugger.attach({ tabId }, "1.3");
    viewing.set(tabId, null);
    // The window is usually not the focused one on the computer.
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp(tabId, "Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: 2, mobile: false });
  }
  viewing.set(tabId, setTimeout(() => stopViewing(tabId), VIEW_IDLE_MS));
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) await chrome.tabs.update(tabId, { active: true }); // a background tab has no picture
}

/** Phone coordinates are fractions of the picture; the page wants CSS pixels. */
function point(m) {
  const part = (n) => Math.min(1, Math.max(0, Number(n) || 0));
  return { x: part(m.x) * VIEW.width, y: part(m.y) * VIEW.height };
}

async function press(tabId, k, extra) {
  await cdp(tabId, "Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...k, ...extra });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
}

/** A native drop-down is drawn outside the page picture, so the phone gets its options. */
async function selectAt(tabId, p, index) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [p.x, p.y, index],
    func: (x, y, i) => {
      const at = document.elementFromPoint(x, y);
      const el = at && (at.closest("select") || (at.closest("label") && at.closest("label").control));
      if (!(el instanceof HTMLSelectElement) || el.disabled) return null;
      if (i === null) return { options: [...el.options].slice(0, 400).map((o) => o.label), selected: el.selectedIndex };
      el.focus();
      el.selectedIndex = i;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { done: true };
    },
  });
  return r ? r.result : null;
}

async function tabAction(m) {
  if (m.action === "hand") {
    const want = String(m.title || "").toLocaleLowerCase("tr");
    const tabs = (await tabsOnPage(m.page)).filter((t) => (t.title || "").toLocaleLowerCase("tr").includes(want) && (!m.tabId || t.id === m.tabId));
    if (!tabs.length) return { ok: false, error: "no-matching-tab" };
    // The user would end up on the wrong page: let the caller say which one.
    if (tabs.length > 1) return { ok: false, error: `${tabs.length} tabs match, add --title or --tab: ` + tabs.map((t) => `${t.id} "${t.title}"`).join(", ") };
    await handTab(tabs[0].id, m.note);
    return { ok: true, page: hostOf(tabs[0]) };
  }
  const handed = await handedTabs();
  if (m.action === "list") {
    const tabs = [];
    for (const [id, h] of Object.entries(handed)) {
      const t = await chrome.tabs.get(Number(id)).catch(() => null);
      if (t) tabs.push({ tabId: t.id, page: hostOf(t), title: (t.title || "").slice(0, 120), note: h.note });
    }
    return { ok: true, tabs };
  }
  const tabId = m.tabId;
  const tab = handed[tabId] && (await chrome.tabs.get(tabId).catch(() => null));
  if (!tab) return { ok: false, error: "no-matching-tab" };
  if (m.action === "done") {
    await unhandTab(tabId);
    return { ok: true };
  }
  await startViewing(tabId);
  switch (m.action) {
    case "view": {
      const shot = await cdp(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 60 });
      return { ok: true, page: hostOf(tab), image: shot.data };
    }
    case "tap": {
      const p = point(m);
      const select = await selectAt(tabId, p, null).catch(() => null);
      if (select) return { ok: true, select };
      const at = { ...p, button: "left", clickCount: 1 };
      await cdp(tabId, "Input.dispatchMouseEvent", { ...p, type: "mouseMoved" });
      await cdp(tabId, "Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
      await cdp(tabId, "Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
      return { ok: true };
    }
    case "select": {
      const r = await selectAt(tabId, point(m), Number(m.index));
      return r ? { ok: true } : { ok: false, error: "no-field" };
    }
    case "scroll":
      await cdp(tabId, "Input.dispatchMouseEvent", { ...point({ x: 0.5, y: 0.5 }), type: "mouseWheel", deltaX: 0, deltaY: m.dy > 0 ? 400 : -400 });
      return { ok: true };
    case "type":
      // Key by key, so date and masked fields take it like typing.
      for (const c of String(m.text)) {
        const digit = /\d/.test(c);
        await press(tabId, { key: c, text: c, code: digit ? "Digit" + c : "", windowsVirtualKeyCode: digit ? 48 + Number(c) : 0 });
      }
      return { ok: true };
    case "key":
      if (m.key === "Clear") {
        await press(tabId, { key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { modifiers: 2, commands: ["selectAll"] });
        await press(tabId, KEYS.Backspace);
        return { ok: true };
      }
      if (!Object.hasOwn(KEYS, m.key)) return { ok: false, error: "bad-request" };
      await press(tabId, KEYS[m.key]);
      return { ok: true };
    default:
      return { ok: false, error: "bad-request" };
  }
}

async function onTab(m) {
  const slow = new Promise((res) => setTimeout(() => res({ ok: false, error: "tab-timeout" }), 7000));
  const r = await Promise.race([tabAction(m), slow]).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  bridgeReply(m, r);
}

// A window or tab the handed tab opens (a sign-in popup) belongs to the same errand.
chrome.tabs.onCreated.addListener(async (t) => {
  const parent = t.openerTabId && (await handedTabs())[t.openerTabId];
  if (parent) await handTab(t.id, parent.note);
});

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
