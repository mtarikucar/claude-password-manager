/** Phone page: who may talk to it, and what reaches the browser. */
import http from "node:http";
import { startPhoneServer, isPrivateIPv4 } from "../src/phone.js";
import type { BridgeRequest, FillResult } from "../src/bridge.js";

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

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const refused = (o: { bind: string; allow: string[] }) => {
  try {
    void startPhoneServer({ ...o, port: 0 }).then((s) => s.close());
    return false;
  } catch {
    return true;
  }
};

(async () => {
  check("private addresses", isPrivateIPv4("100.92.1.2") && isPrivateIPv4("192.168.1.5") && !isPrivateIPv4("8.8.8.8") && !isPrivateIPv4("0.0.0.0"));
  check("refuses to listen on every interface", refused({ bind: "0.0.0.0", allow: ["127.0.0.1"] }));
  check("refuses to run without a device list", refused({ bind: "127.0.0.1", allow: [] }));

  const seen: BridgeRequest[] = [];
  const log: string[] = [];
  const ask = async (r: BridgeRequest): Promise<FillResult> => {
    seen.push(r);
    return r.op === "code_waiting" ? { ok: true, waiting: [{ tabId: 7, page: "a.example.com" }] } : { ok: true };
  };
  const s = await startPhoneServer({ bind: "127.0.0.1", port: 0, allow: ["127.0.0.1"], ask, onFill: (p, r) => log.push(JSON.stringify([p, r])) });
  const port = (s.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const js = { "content-type": "application/json" };
  const body = JSON.stringify({ tabId: 7, page: "a.example.com", code: "123 456" });

  check("serves the page", (await call(port, "GET", "/")).status === 200);
  check("lists waiting tabs", (await call(port, "GET", "/waiting")).text.includes("a.example.com"));
  check("a foreign Host is refused", (await call(port, "GET", "/waiting", { host: "evil.test" })).status === 403);
  check("a post without our Origin is refused", (await call(port, "POST", "/fill", js, body)).status === 403);
  check("a post from another site is refused", (await call(port, "POST", "/fill", { ...js, origin: "http://evil.test" }, body)).status === 403);
  check("a form post is refused", (await call(port, "POST", "/fill", { origin, "content-type": "text/plain" }, body)).status === 403);
  check("nothing was filled so far", !seen.some((r) => r.op === "fill_code"));
  const ok = await call(port, "POST", "/fill", { ...js, origin }, body);
  const sent = seen.find((r) => r.op === "fill_code");
  check("the code reaches the chosen tab without spaces", ok.status === 200 && sent?.op === "fill_code" && sent.code === "123456" && sent.tabId === 7);
  check("neither the reply nor the log contains the code", !ok.text.includes("123456") && log.length === 1 && !log[0].includes("123456"));
  check("a non-code is refused", (await call(port, "POST", "/fill", { ...js, origin }, JSON.stringify({ tabId: 7, page: "x", code: "<b>" }))).status === 400);

  const tab = (b: unknown, h: Record<string, string> = { ...js, origin }) => call(port, "POST", "/tab", h, JSON.stringify(b));
  const typed = await tab({ action: "type", tabId: 7, text: "gizli-metin" });
  check("typed text reaches the handed tab", typed.status === 200 && seen.some((r) => r.op === "tab" && r.action === "type" && r.text === "gizli-metin"));
  check("typed text is not echoed or logged", !typed.text.includes("gizli-metin") && !log.join().includes("gizli-metin"));
  const before = seen.length;
  check("the phone cannot hand a tab to itself", (await tab({ action: "hand", page: "bank.example.com" })).status === 400);
  check("a tab request cannot be turned into a vault fill", (await tab({ action: "fill", op: "fill", name_or_id: "x" })).status === 400);
  check("a tab request from another site is refused", (await tab({ action: "view", tabId: 7 }, { ...js, origin: "http://evil.test" })).status === 403);
  check("refused tab requests never reach the browser", seen.length === before);
  await tab({ action: "list", op: "fill", name_or_id: "x" });
  check("the operation is fixed by the server", seen[seen.length - 1].op === "tab");
  s.close();

  const s2 = await startPhoneServer({ bind: "127.0.0.1", port: 0, allow: ["100.64.0.9"], ask });
  check("another device is refused", (await call((s2.address() as { port: number }).port, "GET", "/")).status === 403);
  s2.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
