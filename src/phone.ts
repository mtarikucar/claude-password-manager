/**
 * Phone page: the user types a code they received by SMS or e-mail on their own phone, and
 * the extension puts it into the tab that is waiting for it.
 *
 *   phone browser --(private network, e.g. Tailscale)--> this server --(bridge socket)-->
 *   native host --> extension --> code field
 *
 * The server only offers "which tabs wait for a code" and "fill this code". It cannot read
 * the vault. It listens on one private address, answers only the listed device addresses,
 * and never stores or logs a code. The MCP server deliberately has no tool for this path:
 * codes sent to the user are entered by the user.
 */
import http from "node:http";
import { isIP } from "node:net";
import { requestBridge, type BridgeRequest, type FillResult } from "./bridge.js";

export interface PhoneOptions {
  bind: string;
  port: number;
  allow: string[];
  /** Called after each fill attempt with the page and outcome, never the code. */
  onFill?: (page: string, res: FillResult) => void;
  ask?: (req: BridgeRequest) => Promise<FillResult | null>;
}

const PAGE = `<!doctype html><html lang="tr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Kod gir</title>
<style>
:root{color-scheme:light dark}
body{font:17px/1.45 system-ui,sans-serif;max-width:26rem;margin:0 auto;padding:2rem 1.25rem}
h1{font-size:1.35rem;margin:0 0 1rem}
label{display:block;margin:.5rem 0}
input[name=code]{font-size:1.9rem;letter-spacing:.25em;width:100%;box-sizing:border-box;padding:.6rem;text-align:center;border:1px solid #8888;border-radius:.6rem;background:transparent;color:inherit}
button{font-size:1.05rem;width:100%;padding:.85rem;margin-top:.8rem;border:0;border-radius:.6rem;background:#2458e6;color:#fff}
button.plain{background:transparent;color:inherit;border:1px solid #8888}
#msg{min-height:1.5em;margin-top:1rem}
</style>
<h1>Doğrulama kodu</h1><form id="f"><div id="tabs"></div>
<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" aria-label="Kod" required>
<button>Doldur</button></form><button class="plain" id="r">Yenile</button><p id="msg" role="status"></p>
<script>
const $=(s)=>document.querySelector(s),msg=(t)=>{$("#msg").textContent=t};
const errors={"no-matching-tab":"O sekme artık açık değil. Yenile'ye bas.","no-field":"Sayfada kod alanı bulunamadı.","not-connected":"Bilgisayarda Chrome ya da eklenti açık değil."};
async function load(){msg("Bekleyen sekmelere bakılıyor…");$("#tabs").replaceChildren();
 let d;try{d=await(await fetch("/waiting",{cache:"no-store"})).json()}catch{return msg("Bilgisayara ulaşılamadı.")}
 if(!d.ok)return msg(errors[d.error]||"Hata: "+d.error);
 d.waiting.forEach((t,i)=>{const l=document.createElement("label"),x=document.createElement("input");
  x.type="radio";x.name="tab";x.value=JSON.stringify({tabId:t.tabId,page:t.page});x.checked=i===0;l.append(x," "+t.page);$("#tabs").append(l)});
 msg(d.waiting.length?"":"Şu an kod bekleyen bir sekme yok.")}
$("#f").onsubmit=async(e)=>{e.preventDefault();const t=$("input[name=tab]:checked");if(!t)return msg("Önce kod bekleyen bir sekme gerekiyor.");
 msg("Dolduruluyor…");let d;try{d=await(await fetch("/fill",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...JSON.parse(t.value),code:$("input[name=code]").value})})).json()}catch{return msg("Bilgisayara ulaşılamadı.")}
 $("input[name=code]").value="";msg(d.ok?"Kod dolduruldu ✓":errors[d.error]||"Hata: "+d.error)};
$("#r").onclick=load;load();
</script></html>`;

const plainIp = (a: string | undefined) => (a ?? "").replace(/^::ffff:/, "");

/** Private ranges only (RFC 1918, Tailscale's 100.64/10, loopback): never a public address. */
export function isPrivateIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function startPhoneServer(opts: PhoneOptions): Promise<http.Server> {
  if (!isPrivateIPv4(opts.bind)) throw new Error("Bind to one private IPv4 address, e.g. this computer's Tailscale address.");
  if (opts.allow.length === 0 || !opts.allow.every(isPrivateIPv4)) {
    throw new Error("Give the private IPv4 address of each device that may enter codes.");
  }
  const ask = opts.ask ?? ((req: BridgeRequest) => requestBridge(req, 12000));
  let origin = "";

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: string, type = "application/json") => {
      res.writeHead(status, {
        "content-type": `${type}; charset=utf-8`,
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      res.end(body);
    };
    const json = (status: number, v: unknown) => send(status, JSON.stringify(v));
    try {
      if (!opts.allow.includes(plainIp(req.socket.remoteAddress))) return json(403, { ok: false, error: "forbidden" });
      // A foreign Host means DNS rebinding.
      if (`http://${req.headers.host}` !== origin) return json(403, { ok: false, error: "forbidden" });
      if (req.method === "GET" && req.url === "/") return send(200, PAGE, "text/html");
      if (req.method === "GET" && req.url === "/waiting") {
        const r = await ask({ op: "code_waiting" });
        return json(200, r ? { ok: r.ok, error: r.error, waiting: r.waiting ?? [] } : { ok: false, error: "not-connected" });
      }
      if (req.method === "POST" && req.url === "/fill") {
        // Another website open on the phone must not be able to post here.
        if (req.headers.origin !== origin || !/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
          return json(403, { ok: false, error: "forbidden" });
        }
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 1000) return json(413, { ok: false, error: "too-large" });
        }
        const b = JSON.parse(raw) as { tabId?: unknown; page?: unknown; code?: unknown };
        const code = String(b.code ?? "").replace(/[\s-]/g, "");
        if (!/^[A-Za-z0-9]{4,10}$/.test(code)) return json(400, { ok: false, error: "Kod 4-10 haneli olmalı." });
        if (!Number.isInteger(b.tabId) || typeof b.page !== "string" || !b.page) return json(400, { ok: false, error: "bad-request" });
        const r = (await ask({ op: "fill_code", tabId: b.tabId as number, page: b.page, code })) ?? { ok: false, error: "not-connected" };
        opts.onFill?.(b.page, r);
        return json(200, { ok: r.ok, error: r.error });
      }
      return json(404, { ok: false, error: "not-found" });
    } catch {
      if (!res.headersSent) json(400, { ok: false, error: "bad-request" });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.bind, () => {
      const a = server.address();
      origin = `http://${opts.bind}:${typeof a === "object" && a ? a.port : opts.port}`;
      resolve(server);
    });
  });
}
