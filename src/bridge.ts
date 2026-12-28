/**
 * Bridge from the MCP server to the browser extension, so `fill_credential` can put a
 * value into the focused field of the page in the browser without typing keystrokes.
 * Keystroke injection is blocked or gated on modern desktops (GNOME on Wayland drops
 * XTEST input unless a portal grants it), but the extension can set a field directly.
 *
 *   MCP server --(local socket, one JSON line each way)--> native host
 *   native host --(native messaging)--> extension --> content script fills the field
 *
 * The MCP server sends only the entry's name or id; the native host reads the secret
 * from the vault itself, so the value never passes through the MCP client.
 *
 * The socket lives next to the vault (0600, same user only). On Windows a named pipe
 * scoped to the user name is used instead.
 */
import net from "node:net";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { defaultVaultPath } from "./vault.js";

export type FillField = "password" | "username" | "otp";

export interface FillRequest {
  /**
   * "fill" targets the active tab of the last focused window. "fill_on_page" targets a tab
   * on the site in `page`; it is a separate op so an older host rejects it instead of
   * ignoring `page` and filling whatever tab happens to be active. "fill_otp_on_page" is
   * separate for the same reason: an older host would put the password into a code field.
   */
  op: "fill" | "fill_on_page" | "fill_otp_on_page";
  /** Hostname the tab must be on (subdomains match too). Required for the "_on_page" ops. */
  page?: string;
  name_or_id: string;
  field: FillField;
  reason: string;
}

/** Requests from the phone page (see phone.ts), which carry a code the user typed. */
export type CodeRequest =
  | { op: "code_waiting" }
  | { op: "fill_code"; tabId: number; page: string; code: string };

/**
 * Tabs handed to the user, who sees and operates them on the phone page. "hand" only marks
 * a tab; everything else works on marked tabs only and is sent by the phone page.
 */
export const TAB_ACTIONS = ["list", "view", "tap", "select", "scroll", "type", "key", "done"] as const;
export interface TabRequest {
  op: "tab";
  action: "hand" | (typeof TAB_ACTIONS)[number];
  page?: string;
  note?: string;
  /** Part of the tab's title, when several tabs are on `page`. */
  title?: string;
  tabId?: number;
  /** Position as a fraction (0-1) of the picture. */
  x?: number;
  y?: number;
  dy?: number;
  index?: number;
  text?: string;
  key?: string;
}

export type BridgeRequest = FillRequest | CodeRequest | TabRequest;

export interface HandedTab extends WaitingTab {
  title: string;
  note: string;
}

export interface WaitingTab {
  tabId: number;
  /** Hostname of the tab that shows a code field. */
  page: string;
}

export interface FillResult {
  ok: boolean;
  /** Hostname of the page that was filled. */
  page?: string;
  /** Name of the entry that was used. */
  entry?: string;
  error?: string;
  waiting?: WaitingTab[];
  tabs?: HandedTab[];
  /** Picture of a handed tab (JPEG, base64). */
  image?: string;
  /** Options of the drop-down that was tapped. */
  select?: { options: string[]; selected: number };
}

function validRequest(req: BridgeRequest | null): req is BridgeRequest {
  if (!req || typeof req !== "object") return false;
  switch (req.op) {
    case "fill":
      return typeof req.name_or_id === "string";
    case "fill_on_page":
    case "fill_otp_on_page":
      return typeof req.name_or_id === "string" && typeof req.page === "string" && !!req.page;
    case "code_waiting":
      return true;
    case "fill_code":
      return Number.isInteger(req.tabId) && typeof req.page === "string" && !!req.page && typeof req.code === "string" && !!req.code;
    case "tab":
      if (req.action === "hand") return typeof req.page === "string" && !!req.page;
      return TAB_ACTIONS.includes(req.action) && (req.action === "list" || Number.isInteger(req.tabId));
    default:
      return false;
  }
}

export function bridgeSocketPath(): string {
  if (process.env.CCPM_BRIDGE_SOCKET) return process.env.CCPM_BRIDGE_SOCKET;
  if (process.platform === "win32") return `\\\\.\\pipe\\ccpm-bridge-${userInfo().username}`;
  return join(dirname(defaultVaultPath()), "bridge.sock");
}

/** Is another process already serving this socket? */
function socketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(path);
    c.once("connect", () => {
      c.destroy();
      resolve(true);
    });
    c.once("error", () => resolve(false));
  });
}

/**
 * Serve fill requests on the bridge socket. Returns null when another live host already
 * serves it (Chrome can start a second host briefly, e.g. while a service worker restarts).
 */
export async function startBridgeServer(
  handler: (req: BridgeRequest) => Promise<FillResult>,
  path = bridgeSocketPath(),
): Promise<net.Server | null> {
  if (process.platform !== "win32" && existsSync(path)) {
    if (await socketAlive(path)) return null;
    unlinkSync(path); // left behind by a host that crashed
  }
  const server = net.createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let req: BridgeRequest;
        try {
          req = JSON.parse(line);
        } catch {
          conn.write(JSON.stringify({ ok: false, error: "bad-request" }) + "\n");
          continue;
        }
        const reply = (res: FillResult) => {
          if (!conn.destroyed) conn.write(JSON.stringify(res) + "\n");
        };
        if (!validRequest(req)) {
          reply({ ok: false, error: "bad-request" });
          continue;
        }
        handler(req).then(reply, (err) => reply({ ok: false, error: String((err as Error)?.message ?? err) }));
      }
    });
    conn.on("error", () => conn.destroy());
  });
  // Create the socket owner-only from the start (no window where it is world-accessible).
  const oldMask = process.umask(0o077);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
  } finally {
    process.umask(oldMask);
  }
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort */
    }
    const cleanup = () => {
      try {
        unlinkSync(path);
      } catch {
        /* already gone */
      }
    };
    process.once("exit", cleanup);
    server.once("close", cleanup);
  }
  return server;
}

/**
 * Ask the browser (through the native host) to fill a field. Resolves to null when no
 * extension is connected, so the caller can fall back to typing.
 */
export function requestBrowserFill(
  req: FillRequest,
  timeoutMs = 10000,
  path = bridgeSocketPath(),
): Promise<FillResult | null> {
  return requestBridge(req, timeoutMs, path);
}

export function requestBridge(
  req: BridgeRequest,
  timeoutMs = 10000,
  path = bridgeSocketPath(),
): Promise<FillResult | null> {
  return new Promise((resolve) => {
    if (process.platform !== "win32" && !existsSync(path)) return resolve(null);
    let settled = false;
    let buf = "";
    const done = (v: FillResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const c = net.connect(path);
    const timer = setTimeout(() => done({ ok: false, error: "timeout waiting for the browser" }), timeoutMs);
    c.setEncoding("utf8");
    c.once("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        done(JSON.parse(buf.slice(0, nl)));
      } catch {
        done({ ok: false, error: "bad reply from the native host" });
      }
    });
    // ENOENT / ECONNREFUSED: nobody is serving the socket (browser closed).
    c.once("error", () => done(null));
  });
}
