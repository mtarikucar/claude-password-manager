/**
 * Phone page: the user types a code they received by SMS or e-mail on their own phone, and
 * the extension puts it into the tab that is waiting for it.
 *
 *   phone browser --(private network, e.g. Tailscale)--> this server --(bridge socket)-->
 *   native host --> extension --> code field
 *
 * It also shows the tabs that were handed to the user (`pm-cli hand <site>`): a live picture
 * to tap and type into, for steps only the user can do. Other tabs are out of reach.
 *
 * The server cannot read the vault. It listens on one private address, answers only the listed device addresses,
 * and never stores or logs a code, typed text or picture. The MCP server deliberately has no tool for this path:
 * codes sent to the user are entered by the user.
 */
import http from "node:http";
import { isIP } from "node:net";
import { requestBridge, TAB_ACTIONS, type BridgeRequest, type FillResult } from "./bridge.js";

export interface PhoneOptions {
  bind: string;
  port: number;
  allow: string[];
  /** Called after each fill attempt with the page and outcome, never the code. */
  onFill?: (page: string, res: FillResult) => void;
  ask?: (req: BridgeRequest) => Promise<FillResult | null>;
}

const PAGE = `<!doctype html><html lang="tr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Bilgisayarım</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{font:17px/1.45 system-ui,sans-serif;max-width:60rem;margin:0 auto;padding:1.25rem 1rem}
h1{font-size:1.25rem;margin:0 0 .6rem}
section{margin-bottom:1.75rem}
label{display:block;margin:.5rem 0}
input,select{font:inherit;width:100%;padding:.7rem;border:1px solid #8888;border-radius:.6rem;background:transparent;color:inherit}
input[type=radio]{width:auto}
input[name=code]{font-size:1.7rem;letter-spacing:.25em;text-align:center}
button{font:inherit;padding:.75rem;border:1px solid #8888;border-radius:.6rem;background:transparent;color:inherit}
button.main{background:#2458e6;border-color:#2458e6;color:#fff}
.wide{width:100%;margin-top:.7rem}
.card{display:block;width:100%;text-align:left;margin:.5rem 0}
.card small{display:block;opacity:.75;overflow-wrap:anywhere}
.row{display:flex;gap:.5rem;margin-top:.5rem}.row>*{flex:1;min-width:0}.row>input{flex:3}
#screen{overflow:auto;max-height:58vh;border:1px solid #8888;border-radius:.6rem;margin-top:.6rem}
#screen img{display:block;width:100%;-webkit-touch-callout:none;user-select:none}
#screen.big img{width:200%}
[hidden]{display:none!important}
[role=status]{min-height:1.5em;margin:.6rem 0 0}
</style>
<main id="home">
<section><h1>Seni bekleyen sekmeler</h1><div id="handed"></div><p id="hmsg" role="status"></p></section>
<section><h1>Doğrulama kodu</h1><form id="f"><div id="tabs"></div>
<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" aria-label="Kod" required>
<button class="main wide">Doldur</button></form><p id="msg" role="status"></p></section>
<button class="wide" id="r">Yenile</button></main>
<main id="viewer" hidden>
<div class="row"><button id="back">Geri</button><button id="zoom">Büyüt</button><button id="up" aria-label="Yukarı kaydır">▲</button><button id="down" aria-label="Aşağı kaydır">▼</button></div>
<p id="note"></p>
<div id="screen"><img id="shot" alt="Bilgisayardaki sekme"></div>
<p id="vmsg" role="status"></p>
<select id="opts" hidden aria-label="Seçenek"></select>
<form id="t" class="row"><input name="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="300" placeholder="Önce resimde alana dokun" aria-label="Yazılacak metin"><button class="main">Yaz</button></form>
<div class="row" id="keys"><button data-k="Backspace">Sil</button><button data-k="Clear">Temizle</button><button data-k="Tab">Sonraki</button><button data-k="Enter">Enter</button></div>
<button class="wide" id="done">İşim bitti, listeden kaldır</button>
</main>
<script>
const $=(s)=>document.querySelector(s),say=(id,t)=>{$(id).textContent=t},msg=(t)=>say("#msg",t);
const errors={"no-matching-tab":"O sekme artık açık değil. Yenile'ye bas.","no-field":"Sayfada kod alanı bulunamadı.","not-connected":"Bilgisayarda Chrome ya da eklenti açık değil.","tab-timeout":"Sekme yanıt vermedi. Bilgisayarda bir pencere açılmış ya da Chrome simge durumunda olabilir."};
const explain=(d)=>errors[d.error]||"Hata: "+d.error;
const post=async(url,b)=>{try{return await(await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b)})).json()}catch{return{ok:false,error:"bilgisayara ulaşılamadı"}}};
let cur=null,at=null,busy=false;
async function load(){loadHanded();msg("Bekleyen sekmelere bakılıyor…");$("#tabs").replaceChildren();
 let d;try{d=await(await fetch("/waiting",{cache:"no-store"})).json()}catch{return msg("Bilgisayara ulaşılamadı.")}
 if(!d.ok)return msg(explain(d));
 d.waiting.forEach((t,i)=>{const l=document.createElement("label"),x=document.createElement("input");
  x.type="radio";x.name="tab";x.value=JSON.stringify({tabId:t.tabId,page:t.page});x.checked=i===0;l.append(x," "+t.page);$("#tabs").append(l)});
 msg(d.waiting.length?"":"Şu an kod bekleyen bir sekme yok.")}
async function loadHanded(){const d=await post("/tab",{action:"list"});$("#handed").replaceChildren();
 if(!d.ok)return say("#hmsg",explain(d));
 for(const t of d.tabs){const b=document.createElement("button"),s=document.createElement("small");b.className="card";
  s.textContent=t.page+" · "+t.title;b.append(t.note||t.page,s);b.onclick=()=>open_(t);$("#handed").append(b)}
 say("#hmsg",d.tabs.length?"":"Şu an seni bekleyen bir sekme yok.")}
function open_(t){cur=t.tabId;at=null;say("#note",t.note);say("#vmsg","Görüntü geliyor…");$("#shot").removeAttribute("src");$("#opts").hidden=true;$("#home").hidden=true;$("#viewer").hidden=false;scrollTo(0,0);shoot()}
function close_(){cur=null;$("#t").reset();$("#shot").removeAttribute("src");$("#viewer").hidden=true;$("#home").hidden=false;load()}
async function shoot(){if(cur===null||busy||document.hidden)return;busy=true;const id=cur,d=await post("/tab",{action:"view",tabId:id});busy=false;
 if(id!==cur)return shoot();
 if(d.ok){$("#shot").src="data:image/jpeg;base64,"+d.image;if($("#vmsg").textContent==="Görüntü geliyor…")say("#vmsg","")}else say("#vmsg",explain(d))}
setInterval(shoot,1000);
async function act(b){if(cur===null)return{ok:false};const d=await post("/tab",{...b,tabId:cur});say("#vmsg",d.ok?"":explain(d));shoot();return d}
$("#shot").onclick=async(e)=>{const r=e.target.getBoundingClientRect();at={x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height};$("#opts").hidden=true;
 const d=await act({action:"tap",...at});if(!d.select)return;const o=$("#opts");o.replaceChildren(...d.select.options.map((t,i)=>new Option(t,i,false,i===d.select.selected)));o.hidden=false;say("#vmsg","Aşağıdaki listeden seç.")};
$("#opts").onchange=async(e)=>{await act({action:"select",index:+e.target.value,...at});e.target.hidden=true};
$("#t").onsubmit=async(e)=>{e.preventDefault();const i=e.target.text,v=i.value;if(!v)return;i.value="";await act({action:"type",text:v})};
$("#keys").onclick=(e)=>{if(e.target.dataset.k)act({action:"key",key:e.target.dataset.k})};
$("#up").onclick=()=>act({action:"scroll",dy:-1});$("#down").onclick=()=>act({action:"scroll",dy:1});
$("#zoom").onclick=(e)=>{e.target.textContent=$("#screen").classList.toggle("big")?"Küçült":"Büyüt"};
$("#back").onclick=close_;$("#done").onclick=async()=>{await act({action:"done"});close_()};
$("#f").onsubmit=async(e)=>{e.preventDefault();const t=$("input[name=tab]:checked");if(!t)return msg("Önce kod bekleyen bir sekme gerekiyor.");
 msg("Dolduruluyor…");const d=await post("/fill",{...JSON.parse(t.value),code:$("input[name=code]").value});
 $("input[name=code]").value="";msg(d.ok?"Kod dolduruldu ✓":explain(d))};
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
      if (req.method === "POST" && (req.url === "/fill" || req.url === "/tab")) {
        // Another website open on the phone must not be able to post here.
        if (req.headers.origin !== origin || !/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
          return json(403, { ok: false, error: "forbidden" });
        }
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 1000) return json(413, { ok: false, error: "too-large" });
        }
        const b = JSON.parse(raw) as { tabId?: unknown; page?: unknown; code?: unknown; action?: unknown };
        if (req.url === "/tab") {
          // Handing a tab over is done on the computer, never from here.
          if (!(TAB_ACTIONS as readonly unknown[]).includes(b.action)) return json(400, { ok: false, error: "bad-request" });
          const r = await ask({ ...b, op: "tab" } as BridgeRequest);
          return json(200, r ?? { ok: false, error: "not-connected" });
        }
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
