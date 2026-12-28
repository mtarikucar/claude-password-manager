#!/usr/bin/env node
/**
 * Native-messaging host for the Claude Password Manager browser extension.
 *
 * Chrome launches this process and speaks the 4-byte-length + JSON protocol
 * over stdin/stdout. The host opens the local OS-protected (or password) vault
 * and answers:
 *
 *   { type:"status" }                                  -> { ok, unlocked, count }
 *   { type:"query",  url }                             -> { ok, matches:[{id,name,username}] }
 *   { type:"get",    id }                              -> { ok, username, password }   (autofill; id may be a name)
 *   { type:"save",   name?, username?, password, url } -> { ok, id, updated? }          (capture)
 *   { type:"list_tag", tag }                           -> { ok, entries:[{id,name,username}] } (context menu)
 *
 * When Chrome starts it, the host also serves the bridge socket (see bridge.ts): a fill
 * request from the MCP server is answered by reading the entry here and sending
 *   host -> extension  { type:"bridge_fill", bid, field, value }
 *   host -> extension  { type:"bridge_fill_page", bid, field, value, page }  (only a tab on `page`)
 *   host -> extension  { type:"bridge_code_waiting", bid }
 *   host -> extension  { type:"bridge_fill_code", bid, tabId, page, value }  (code typed by the user)
 *   host -> extension  { type:"bridge_tab", bid, action, ... }  (a tab handed to the user, see phone.ts)
 *   extension -> host  { type:"bridge_result", bid, ok, page?, error? }
 * so the value goes vault -> browser and never through the MCP client.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Vault, defaultVaultPath } from "./vault.js";
import { resolveMaster } from "./master.js";
import { encodeMessage, MessageReader } from "./native-messaging.js";
import { hostFromUrl } from "./domain.js";
import { totpCode, totpRemainingMs } from "./totp.js";
import { startBridgeServer, type BridgeRequest, type FillRequest, type FillResult } from "./bridge.js";

const VAULT_PATH = defaultVaultPath();

function send(msg: unknown): void {
  process.stdout.write(encodeMessage(msg));
}

async function openVault(): Promise<Vault | null> {
  if (!existsSync(VAULT_PATH)) return null;
  const resolved = await resolveMaster(VAULT_PATH);
  if (!resolved) return null;
  const v = new Vault(VAULT_PATH, resolved.master, resolved.keySource);
  try {
    v.verify();
  } catch {
    return null;
  }
  return v;
}

function uniqueName(vault: Vault, base: string): string {
  const existing = new Set(vault.list().map((e) => e.name.toLowerCase()));
  if (!existing.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base} (${i})`;
    if (!existing.has(cand.toLowerCase())) return cand;
  }
  return `${base} (${Date.now()})`;
}

export async function handleMessage(msg: Record<string, unknown>, vault: Vault | null): Promise<unknown> {
  const type = msg.type;
  if (type === "status") {
    return { ok: true, unlocked: !!vault, count: vault ? vault.count() : 0 };
  }
  if (!vault) return { ok: false, error: "vault-locked" };

  try {
    switch (type) {
      case "query": {
        const matches = vault
          .matchUrl(String(msg.url ?? ""))
          .map((e) => ({ id: e.id, name: e.name, username: e.username ?? "" }));
        return { ok: true, matches };
      }
      case "get": {
        const e = vault.get(String(msg.id));
        return { ok: true, id: e.id, name: e.name, username: e.username ?? "", password: e.password ?? "" };
      }
      case "list_tag": {
        const tag = String(msg.tag ?? "");
        if (!tag) return { ok: false, error: "no-tag" };
        const entries = vault
          .list({ tag })
          .map((e) => ({ id: e.id, name: e.name, username: e.username ?? "" }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return { ok: true, entries };
      }
      case "save": {
        const password = typeof msg.password === "string" ? msg.password : "";
        if (!password) return { ok: false, error: "no-password" };
        const url = typeof msg.url === "string" ? msg.url : undefined;
        const username = typeof msg.username === "string" ? msg.username : undefined;
        // Re-login on a known site+user updates in place instead of duplicating.
        const known = url
          ? vault.matchUrl(url).find((e) => (e.username ?? "") === (username ?? ""))
          : undefined;
        if (known) {
          vault.update(known.id, { password });
          return { ok: true, id: known.id, updated: true };
        }
        const label = typeof msg.name === "string" && msg.name ? msg.name : hostFromUrl(url ?? "") ?? "Saved login";
        const e = vault.add({ name: uniqueName(vault, String(label).slice(0, 100)), username, password, url });
        return { ok: true, id: e.id };
      }
      default:
        return { ok: false, error: "unknown-type" };
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

const BRIDGE_TIMEOUT_MS = 8000;
const OTP_MIN_LEFT_MS = 4000;

/** Fill requests from the MCP server waiting for the extension's answer, by bridge id. */
const bridgePending = new Map<number, (r: FillResult) => void>();
let bridgeSeq = 0;

/** Send one bridge message to the extension and wait for its bridge_result. */
function askExtension(msg: Record<string, unknown>): Promise<FillResult> {
  const bid = ++bridgeSeq;
  return new Promise<FillResult>((resolve) => {
    const timer = setTimeout(() => {
      bridgePending.delete(bid);
      resolve({ ok: false, error: "the browser did not answer" });
    }, BRIDGE_TIMEOUT_MS);
    bridgePending.set(bid, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    send({ ...msg, bid });
  });
}

/** Codes come from the user's phone page, not from the vault, so these need no vault. */
function onBridgeRequest(req: BridgeRequest): Promise<FillResult> {
  if (req.op === "code_waiting") return askExtension({ type: "bridge_code_waiting" });
  if (req.op === "fill_code") {
    return askExtension({ type: "bridge_fill_code", tabId: req.tabId, page: req.page, value: req.code });
  }
  if (req.op === "tab") {
    const { op: _op, ...rest } = req;
    return askExtension({ ...rest, type: "bridge_tab" });
  }
  return bridgeFill(req);
}

async function bridgeFill(req: FillRequest): Promise<FillResult> {
  const vault = await openVault();
  if (!vault) return { ok: false, error: "vault-locked" };
  let entry;
  try {
    entry = vault.get(req.name_or_id);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const otp = req.op === "fill_otp_on_page";
  const field = otp ? "otp" : req.field === "username" ? "username" : "password";
  let value: string | undefined;
  if (otp && entry.totp) {
    // A code about to expire would be rejected by the time it is submitted: use the next one.
    const left = totpRemainingMs(entry.totp);
    if (left < OTP_MIN_LEFT_MS) await new Promise((r) => setTimeout(r, left + 100));
    value = totpCode(entry.totp);
  } else if (!otp) {
    value = field === "username" ? entry.username : entry.password;
  }
  if (!value) return { ok: false, entry: entry.name, error: otp ? "no-totp" : `"${entry.name}" has no ${field}` };
  // A separate type for page-bound fills: a stale worker that does not know it stays
  // silent (timeout) instead of filling the wrong tab.
  const res = await askExtension(
    req.op !== "fill"
      ? { type: "bridge_fill_page", field, value, page: req.page }
      : { type: "bridge_fill", field, value },
  );
  return { ...res, entry: entry.name };
}

async function main(): Promise<void> {
  const reader = new MessageReader();
  process.stdin.on("data", (chunk: Buffer) => {
    for (const raw of reader.push(chunk)) {
      const msg = (raw ?? {}) as Record<string, unknown>;
      if (msg.type === "bridge_result") {
        const done = bridgePending.get(Number(msg.bid));
        if (done) {
          bridgePending.delete(Number(msg.bid));
          done({
            ok: msg.ok === true,
            page: typeof msg.page === "string" ? msg.page : undefined,
            error: typeof msg.error === "string" ? msg.error : undefined,
            waiting: Array.isArray(msg.waiting) ? (msg.waiting as FillResult["waiting"]) : undefined,
            tabs: Array.isArray(msg.tabs) ? (msg.tabs as FillResult["tabs"]) : undefined,
            image: typeof msg.image === "string" ? msg.image : undefined,
            select: (msg.select as FillResult["select"]) ?? undefined,
          });
        }
        continue;
      }
      // Re-open the vault per message so a vault created/rekeyed after launch is
      // picked up (resolveMaster memoises the OS key, so this stays cheap).
      openVault()
        .then((vault) => handleMessage(msg, vault))
        .then((resp) => send({ ...(resp as Record<string, unknown>), _rid: msg._rid }))
        .catch((err) => send({ ok: false, error: String(err), _rid: msg._rid }));
    }
  });
  process.stdin.on("end", () => process.exit(0));
  // Keep the event loop alive.
  process.stdin.resume();
  // Let the MCP server reach this browser. Failing to open the socket must not break autofill.
  startBridgeServer(onBridgeRequest).catch(() => undefined);
}

// Only run the stdin loop when Chrome launches this file directly — importing it
// (e.g. from tests) must not start listening on stdin.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
