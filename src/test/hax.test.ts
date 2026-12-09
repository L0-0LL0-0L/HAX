import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { b64, createIdentity, open, parseCard, seal, setKem, signCard, toCard, verifyCard, type Identity } from "@/lib/hax-crypto";
import { instantiateLibcrux, type Kem } from "@/lib/mlkem-libcrux";
import { Relay } from "@/lib/hax-relay";
import { isSolanaAddress, validatePayload } from "@/lib/meteora";

let kem: Kem;
let rook: Identity;
let iris: Identity;
const quote = { kind: "quote_request" as const, pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", side: "sell" as const, amount: "25", token: "SOL" };
const seed = (n: number, len: number) => Uint8Array.from({ length: len }, (_, i) => (i * 31 + n) & 255);

beforeAll(async () => {
  kem = await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm"));
  setKem(kem);
  rook = createIdentity("Rook");
  iris = createIdentity("Iris");
});

describe("libcrux WASM ↔ noble ML-KEM-768 interop (deterministic seeds)", () => {
  it("same seed gives identical keys", () => {
    const s = seed(7, 64);
    const a = kem.keygen(s);
    const b = ml_kem768.keygen(s);
    expect(a.publicKey).toEqual(b.publicKey);
    expect(a.secretKey).toEqual(b.secretKey);
  });
  it("libcrux encapsulates → noble decapsulates, byte-identical to noble", () => {
    const { publicKey, secretKey } = kem.keygen(seed(1, 64));
    const r = seed(9, 32);
    const l = kem.encapsulate(publicKey, r);
    const n = ml_kem768.encapsulate(publicKey, r);
    expect(l.cipherText).toEqual(n.cipherText);
    expect(l.sharedSecret).toEqual(n.sharedSecret);
    expect(ml_kem768.decapsulate(l.cipherText, secretKey)).toEqual(l.sharedSecret);
  });
  it("noble encapsulates → libcrux decapsulates", () => {
    const { publicKey, secretKey } = ml_kem768.keygen(seed(2, 64));
    const n = ml_kem768.encapsulate(publicKey, seed(3, 32));
    expect(kem.decapsulate(n.cipherText, secretKey)).toEqual(n.sharedSecret);
  });
  it("altered ciphertext: both implicitly reject to the same different secret", () => {
    const { publicKey, secretKey } = kem.keygen(seed(4, 64));
    const { cipherText, sharedSecret } = kem.encapsulate(publicKey, seed(5, 32));
    const bad = cipherText.slice();
    bad[100] = (bad[100] ?? 0) ^ 1;
    const l = kem.decapsulate(bad, secretKey);
    expect(l).not.toEqual(sharedSecret);
    expect(l).toEqual(ml_kem768.decapsulate(bad, secretKey));
  });
  it("rejects a malformed public key", () => {
    expect(() => kem.encapsulate(new Uint8Array(1184).fill(255), seed(1, 32))).toThrow();
  });
  it("legacy noble-generated identity still opens envelopes via libcrux", () => {
    const k = ml_kem768.keygen(seed(11, 64));
    const legacy: Identity = { ...createIdentity("Old"), kem: b64(k.publicKey), kemSk: b64(k.secretKey) };
    const env = seal(rook, toCard(legacy), quote, 60_000);
    expect(open(legacy, env, toCard(rook))).toEqual(quote);
  });
});

describe("HAX envelopes", () => {
  it("recipient decrypts; others cannot", () => {
    const env = seal(rook, toCard(iris), quote, 60_000);
    expect(open(iris, env, toCard(rook))).toEqual(quote);
    expect(() => open(rook, env)).toThrow();
    const eve = createIdentity("Eve");
    expect(() => open(eve, { ...env, to: eve.id })).toThrow();
  });
  it("recipient rechecks expiry even outside the relay", () => {
    const env = seal(rook, toCard(iris), quote, 60_000);
    expect(() => open(iris, env, toCard(rook), env.exp + 1)).toThrow(/expired/);
    expect(() => open(iris, env, toCard(rook), env.ts - 10 * 60_000)).toThrow(/future/);
  });
  it("relay holds ciphertext only", () => {
    const env = seal(rook, toCard(iris), quote, 60_000);
    expect(JSON.stringify(env)).not.toContain("5rCf1DM8");
    expect(JSON.stringify(env)).not.toContain(rook.sigSk);
  });
  it("duplicate delivery keeps the same acceptance count, persisted", () => {
    let store: string | null = null;
    const kv = { get: () => store, set: (v: string) => void (store = v) };
    const relay = new Relay(kv);
    const env = seal(rook, toCard(iris), quote, 60_000);
    expect(relay.submit(env).result).toBe("accepted");
    expect(relay.submit(env).result).toBe("duplicate");
    expect(relay.acceptedCount).toBe(1);
    const reloaded = new Relay(kv);
    expect(reloaded.submit(env).result).toBe("duplicate");
    expect(reloaded.acceptedCount).toBe(1);
  });
  it("rejects expired and forged envelopes", () => {
    const relay = new Relay();
    const env = seal(rook, toCard(iris), quote, 1000, Date.now() - 5000);
    expect(relay.submit(env).result).toBe("rejected");
    const forged = { ...seal(rook, toCard(iris), quote, 60_000), from: iris.id };
    expect(relay.submit(forged).result).toBe("rejected");
  });
});

describe("signed contact cards", () => {
  it("accepts a v2 card and rejects a swapped KEM key", () => {
    const card = signCard(iris);
    expect(parseCard(JSON.stringify(card)).kem).toBe(iris.kem);
    expect(() => verifyCard({ ...card, kem: rook.kem })).toThrow(/signature/);
    expect(() => verifyCard({ ...card, name: "Mallory" })).toThrow();
  });
  it("rejects legacy unsigned cards", () => {
    expect(() => parseCard(JSON.stringify(toCard(iris)))).toThrow(/Legacy/);
  });
});

describe("Meteora validation", () => {
  it("validates task fields", () => {
    expect(isSolanaAddress(quote.pool)).toBe(true);
    expect(isSolanaAddress("not-an-address")).toBe(false);
    expect(validatePayload({ ...quote, amount: "0" })["amount"]).toBeTruthy();
    expect(validatePayload({ kind: "range_proposal", pool: quote.pool, lowerPrice: "60", upperPrice: "50", amount: "1" })["upperPrice"]).toBeTruthy();
  });
});
