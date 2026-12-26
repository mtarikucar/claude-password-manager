/** One-time codes: RFC 6238 appendix B vectors, otpauth links, and secret handling in the vault. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTotp, totpCode, totpRemainingMs } from "../src/totp.js";
import { Vault } from "../src/vault.js";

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
const throws = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

const KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // "12345678901234567890"
const link = `otpauth://totp/Test:me?secret=${KEY}&digits=8`;
check("RFC vector t=59", totpCode(link, 59_000) === "94287082");
check("RFC vector t=1111111109", totpCode(link, 1111111109_000) === "07081804");
check("RFC vector t=20000000000", totpCode(link, 20000000000_000) === "65353130");
const key256 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";
check("RFC SHA-256 vector t=59", totpCode(`otpauth://totp/x?secret=${key256}&digits=8&algorithm=SHA256`, 59_000) === "46119246");
check("a plain key gives 6 digits", totpCode(KEY, 59_000) === "287082");
check("spaces and lower case are accepted", totpCode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000) === "287082");
check("remaining time", totpRemainingMs(KEY, 59_000) === 1000);
check("hotp links are refused", !!throws(() => parseTotp(`otpauth://hotp/x?secret=${KEY}`)));
const err = throws(() => parseTotp("not-a-key-0189"));
check("a bad key is refused without echoing it", !!err && !err.includes("0189"));

const dir = mkdtempSync(join(tmpdir(), "ccpm-totp-"));
try {
  const v = new Vault(join(dir, "vault.json"), "m");
  v.init();
  v.add({ name: "Site", password: "p", url: "https://example.com" });
  v.update("Site", { totp: KEY });
  check("list shows that a key exists but not the key", v.list()[0].hasTotp && !JSON.stringify(v.list()).includes(KEY));
  check("matchUrl does not leak the key", !JSON.stringify(v.matchUrl("https://example.com/")).includes(KEY));
  check("the key round-trips through the encrypted file", v.get("Site").totp === KEY);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
