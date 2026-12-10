import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { createIdentity, seal, setKem, type Identity } from "../lib/hax-crypto";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import { parseMailboxRequestShape, signMailboxProof, validateMailboxProof, validateStrictEnvelope } from "../lib/hax-mailbox-wire";

let rook: Identity, iris: Identity;
const origin = "https://mail.example";
beforeAll(async () => {
  setKem(await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm")));
  rook = createIdentity("Rook"); iris = createIdentity("Iris");
});

describe("HAX mailbox wire contract", () => {
  it("accepts a signed envelope and excludes any fields outside the wire format", () => {
    const env = seal(rook, iris, { kind: "text", body: "sample" }, 60_000);
    expect(validateStrictEnvelope(env)).toEqual(env);
    expect(() => validateStrictEnvelope({ ...env, description: "sample" })).toThrow();
    expect(() => validateStrictEnvelope(env, env.exp)).toThrow(/expired/);
  });
  it("binds a receipt to the origin, sender, exact envelope and acknowledgement operation", () => {
    const env = seal(rook, iris, { kind: "text", body: "sample" }, 60_000);
    const target = { from: env.from, id: env.id };
    const proof = signMailboxProof(iris, "ack", origin, target);
    expect(validateMailboxProof(proof, "ack", origin, target)).toEqual(proof);
    expect(() => validateMailboxProof(proof, "pull", origin)).toThrow();
    expect(() => validateMailboxProof(proof, "ack", "https://different.example", target)).toThrow();
    expect(() => validateMailboxProof(proof, "ack", origin, { from: iris.id, id: env.id })).toThrow();
  });
  it("limits proof age and requires recipient identity to match its signing key", () => {
    const proof = signMailboxProof(iris, "pull", origin);
    expect(() => validateMailboxProof(proof, "pull", origin, undefined, proof.ts + 90_001)).toThrow();
    expect(() => validateMailboxProof({ ...proof, agent: rook.id }, "pull", origin)).toThrow();
  });
  it("requires an explicit acknowledgement target", () => {
    const proof = signMailboxProof(iris, "pull", origin);
    expect(parseMailboxRequestShape({ op: "pull", proof })).toEqual({ op: "pull", proof });
    expect(() => parseMailboxRequestShape({ op: "ack", proof })).toThrow();
  });
});
