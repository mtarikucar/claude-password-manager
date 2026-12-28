/**
 * End-to-end test of the browser bridge against the real native host process:
 * this test plays Chrome (native messaging over the host's stdin/stdout) and the
 * MCP server (the bridge socket), with a temporary password-protected vault.
 *
 * Run with `tsx test/bridge-e2e.test.ts` (after `npm run build`, it starts dist/native-host.js).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Vault } from "../src/vault.js";
import { encodeMessage, MessageReader } from "../src/native-messaging.js";
import { requestBrowserFill } from "../src/bridge.js";
import { totpCode } from "../src/totp.js";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (process.platform === "win32") {
    console.log("skipped on Windows");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "ccpm-e2e-"));
  const vaultPath = join(dir, "vault.json");
  const sock = join(dir, "bridge.sock");
  const v = new Vault(vaultPath, "master");
  v.init();
  v.add({ name: "temel", username: "me@example.com", password: "s3cret-base", tags: ["kisayol"] });

  const TOTP = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  v.update("temel", { totp: TOTP });

  const host = spawn(process.execPath, [join(process.cwd(), "dist", "native-host.js")], {
    env: { ...process.env, CCPM_VAULT_PATH: vaultPath, CCPM_MASTER_PASSWORD: "master", CCPM_BRIDGE_SOCKET: sock },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const reader = new MessageReader();
  const fromHost: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  let fieldInPage = ""; // what the "content script" put into the page
  host.stdout.on("data", (chunk: Buffer) => {
    for (const m of reader.push(chunk) as any[]) { // eslint-disable-line @typescript-eslint/no-explicit-any
      fromHost.push(m);
      if (m.type === "bridge_fill") {
        // Act as the extension: fill the focused field and report where.
        fieldInPage = m.value;
        host.stdin.write(encodeMessage({ type: "bridge_result", bid: m.bid, ok: true, page: "signup.example.com" }));
      }
    }
  });

  try {
    for (let i = 0; i < 50 && !existsSync(sock); i++) await sleep(100);
    check("host opens the bridge socket when started like Chrome does", existsSync(sock));

    // Normal extension traffic still works alongside the bridge.
    host.stdin.write(encodeMessage({ type: "status", _rid: 1 }));
    for (let i = 0; i < 50 && !fromHost.some((m) => m._rid === 1); i++) await sleep(100);
    const status = fromHost.find((m) => m._rid === 1);
    check("host still answers the extension's own requests", !!status && status.ok && status.count === 1);

    const res = await requestBrowserFill({ op: "fill", name_or_id: "temel", field: "password", reason: "e2e" }, 5000, sock);
    check("MCP side gets ok + the page that was filled", !!res && res.ok === true && res.page === "signup.example.com");
    check("MCP side never receives the value", !!res && !JSON.stringify(res).includes("s3cret-base"));
    check("the extension received the stored password", fieldInPage === "s3cret-base");

    const user = await requestBrowserFill({ op: "fill", name_or_id: "TEMEL", field: "username", reason: "e2e" }, 5000, sock);
    check("username of the same entry by case-insensitive name", !!user && user.ok && fieldInPage === "me@example.com");

    const missing = await requestBrowserFill({ op: "fill", name_or_id: "nope", field: "password", reason: "e2e" }, 5000, sock);
    check("an unknown entry name is an error, nothing is sent", !!missing && missing.ok === false && fromHost.filter((m) => m.type === "bridge_fill").length === 2);

    // Page-bound fills use their own message type, so a stale worker cannot misread them.
    fromHost.length = 0;
    const bound = requestBrowserFill({ op: "fill_on_page", page: "apple.com", name_or_id: "temel", field: "password", reason: "e2e" }, 5000, sock);
    for (let i = 0; i < 30 && !fromHost.some((m) => m.type === "bridge_fill_page"); i++) await sleep(100);
    const req = fromHost.find((m) => m.type === "bridge_fill_page");
    check("a page-bound fill carries the page to the extension", !!req && req.page === "apple.com" && !fromHost.some((m) => m.type === "bridge_fill"));
    host.stdin.write(encodeMessage({ type: "bridge_result", bid: req?.bid, ok: false, error: "no-matching-tab" }));
    const boundRes = await bound;
    check("no tab on that page is reported as an error", !!boundRes && !boundRes.ok && boundRes.error === "no-matching-tab");
    const noPage = await requestBrowserFill({ op: "fill_on_page", name_or_id: "temel", field: "password", reason: "e2e" }, 5000, sock);
    check("a page-bound fill without a page is rejected", !!noPage && !noPage.ok && noPage.error === "bad-request");

    // One-time codes: the extension gets a code, never the key; the MCP side gets neither.
    fromHost.length = 0;
    const otpReq = requestBrowserFill({ op: "fill_otp_on_page", page: "example.com", name_or_id: "temel", field: "otp", reason: "e2e" }, 15000, sock);
    for (let i = 0; i < 80 && !fromHost.some((m) => m.type === "bridge_fill_page"); i++) await sleep(100);
    const otpMsg = fromHost.find((m) => m.type === "bridge_fill_page");
    check("a code request sends the current code, not the key or password", !!otpMsg && otpMsg.field === "otp" && otpMsg.value === totpCode(TOTP));
    host.stdin.write(encodeMessage({ type: "bridge_result", bid: otpMsg?.bid, ok: true, page: "example.com" }));
    const otpRes = await otpReq;
    check("the MCP side never receives the code", !!otpRes && otpRes.ok && !JSON.stringify(otpRes).includes(otpMsg.value));
    v.update("temel", { totp: undefined });
    const noKey = await requestBrowserFill({ op: "fill_otp_on_page", page: "example.com", name_or_id: "temel", field: "otp", reason: "e2e" }, 5000, sock);
    check("an entry without a key fails instead of filling the password", !!noKey && !noKey.ok && noKey.error === "no-totp");
  } finally {
    host.stdin.end(); // Chrome closing the port ends the host
    await sleep(500);
    check("host exits and removes the socket when the browser disconnects", !existsSync(sock));
    host.kill();
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
