/**
 * Time-based one-time codes (RFC 6238), so an entry can hold the "authenticator app" key
 * of a site and the vault can produce its 6-digit code. Dependency-free: the native host
 * ships a copy of this file.
 */
import { createHmac } from "node:crypto";

export interface TotpParams {
  secret: Buffer;
  digits: number;
  period: number;
  algorithm: "sha1" | "sha256" | "sha512";
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (!clean) throw new Error("The authenticator key is empty.");
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    // Never echo the input: it is a secret.
    if (idx < 0) throw new Error("The authenticator key is not valid base32 (letters A-Z and digits 2-7).");
    value = ((value << 5) | idx) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  if (out.length < 5) throw new Error("The authenticator key is too short.");
  return Buffer.from(out);
}

/** Accepts the setup key a site shows as text, or a whole otpauth://totp/ link. */
export function parseTotp(input: string): TotpParams {
  const raw = input.trim();
  if (!/^otpauth:/i.test(raw)) {
    return { secret: decodeBase32(raw), digits: 6, period: 30, algorithm: "sha1" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("The otpauth link is not valid.");
  }
  if (url.hostname.toLowerCase() !== "totp") throw new Error("Only time-based (totp) otpauth links are supported.");
  const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase().replace("-", "");
  if (algorithm !== "sha1" && algorithm !== "sha256" && algorithm !== "sha512") {
    throw new Error("Unsupported otpauth algorithm.");
  }
  const digits = Number(url.searchParams.get("digits") ?? 6);
  const period = Number(url.searchParams.get("period") ?? 30);
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error("Unsupported otpauth digits.");
  if (!Number.isInteger(period) || period < 10 || period > 300) throw new Error("Unsupported otpauth period.");
  return { secret: decodeBase32(url.searchParams.get("secret") ?? ""), digits, period, algorithm };
}

export function totpCode(input: string, nowMs = Date.now()): string {
  const p = parseTotp(input);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / p.period)));
  const mac = createHmac(p.algorithm, p.secret).update(counter).digest();
  const offset = mac[mac.length - 1] & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** p.digits).padStart(p.digits, "0");
}

/** Milliseconds until the current code is replaced. */
export function totpRemainingMs(input: string, nowMs = Date.now()): number {
  const ms = parseTotp(input).period * 1000;
  return ms - (nowMs % ms);
}
