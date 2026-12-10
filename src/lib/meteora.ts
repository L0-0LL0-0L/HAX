// Typed HAX payloads and validation for Meteora pool tasks.
export type HaxPayload =
  | { kind: "text"; body: string }
  | { kind: "quote_request"; pool: string; poolName?: string; side: "buy" | "sell"; amount: string; token: string; note?: string }
  | { kind: "quote_reply"; requestId: string; quotedAmount: string; quoteToken: string; validUntil: number }
  | { kind: "range_proposal"; pool: string; poolName?: string; lowerPrice: string; upperPrice: string; amount: string; note?: string };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(s: string): Uint8Array | null {
  if (!s || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return null;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

export const isSolanaAddress = (s: string) => base58Decode(s.trim())?.length === 32;

export function amountError(s: string): string | null {
  const t = s.trim();
  if (!/^\d+(\.\d{1,9})?$/.test(t)) return "Use a positive number with up to 9 decimals.";
  const v = Number(t);
  if (!(v > 0)) return "Amount must be greater than zero.";
  if (v > 1e12) return "Amount is too large.";
  return null;
}

export function expiryError(minutes: number): string | null {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return "Expiry must be 1–1440 whole minutes.";
  return null;
}

export function validatePayload(p: HaxPayload, now = Date.now()): Record<string, string> {
  const e: Record<string, string> = {};
  if (p.kind === "text") {
    if (!p.body.trim()) e["body"] = "Write a message.";
    if (p.body.length > 2000) e["body"] = "Keep it under 2000 characters.";
    return e;
  }
  if (p.kind === "quote_reply") {
    if (!/^[0-9a-f]{32}$/.test(p.requestId)) e["requestId"] = "Invalid request ID.";
    const amount = amountError(p.quotedAmount);
    if (amount) e["quotedAmount"] = amount;
    if (typeof p.quoteToken !== "string" || !p.quoteToken.trim() || p.quoteToken.length > 32) e["quoteToken"] = "Name the quoted token (up to 32 characters).";
    if (!Number.isSafeInteger(p.validUntil) || p.validUntil <= now) e["validUntil"] = "The quote has expired.";
    return e;
  }
  if (!isSolanaAddress(p.pool)) e["pool"] = "Not a valid Solana address (base58, 32 bytes).";
  const a = amountError(p.amount);
  if (a) e["amount"] = a;
  if (p.kind === "quote_request" && p.side !== "buy" && p.side !== "sell") e["side"] = "Choose buy or sell.";
  if (p.kind === "quote_request" && !p.token.trim()) e["token"] = "Name the token.";
  if (p.kind === "range_proposal") {
    const lo = amountError(p.lowerPrice);
    const hi = amountError(p.upperPrice);
    if (lo) e["lowerPrice"] = lo;
    if (hi) e["upperPrice"] = hi;
    if (!lo && !hi && Number(p.lowerPrice) >= Number(p.upperPrice)) e["upperPrice"] = "Upper price must be above lower.";
  }
  return e;
}

/** Validate decrypted JSON before exposing it to displays or trading clients. */
export function checkedPayload(raw: unknown, now = Date.now()): HaxPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid HAX payload.");
  const fields = raw as Record<string, unknown>;
  const required = {
    text: ["body"], quote_request: ["pool", "side", "amount", "token"],
    quote_reply: ["requestId", "quotedAmount", "quoteToken"],
    range_proposal: ["pool", "lowerPrice", "upperPrice", "amount"],
  } as const;
  const kind = fields["kind"];
  if (typeof kind !== "string" || !Object.hasOwn(required, kind)) throw new Error("Unknown HAX message type.");
  for (const name of required[kind as keyof typeof required]) {
    if (typeof fields[name] !== "string" || fields[name].length > 2000) throw new Error("Invalid message field: " + name);
  }
  for (const name of ["note", "poolName"]) {
    if (fields[name] !== undefined && (typeof fields[name] !== "string" || fields[name].length > 512)) throw new Error("Invalid message field: " + name);
  }
  const value = raw as HaxPayload;
  const errors = Object.values(validatePayload(value, now));
  if (errors.length) throw new Error(errors.join(" "));
  return value;
}
