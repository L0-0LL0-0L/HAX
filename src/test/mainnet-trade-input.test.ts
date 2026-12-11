// @vitest-environment node
import { describe, it, expect } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { checkedTrade, decodeTransaction, DLMM_PROGRAM } from "../lib/mainnet-trade";
const owner = Keypair.generate().publicKey.toBase58();
const ok = { owner, side: "SOL_TO_USDC" as const, amountAtoms: "10000000", slippageBps: 50 };
describe("trade input rejection", () => {
  it("rejects malformed terms", () => {
    expect(() => checkedTrade(ok)).not.toThrow();
    for (const bad of [{ amountAtoms: "1e7" }, { amountAtoms: "0" }, { amountAtoms: "012" }, { amountAtoms: "123456789012345678901" },
      { side: "SOL_TO_BONK" }, { slippageBps: 0 }, { slippageBps: 1.5 }, { amountAtoms: "1000000001" }])
      expect(() => checkedTrade({ ...ok, ...bad } as never)).toThrow();
  });
  it("rejects off-curve owners", () => {
    const [pda] = PublicKey.findProgramAddressSync([Buffer.from("x")], new PublicKey(DLMM_PROGRAM));
    expect(() => checkedTrade({ ...ok, owner: pda.toBase58() })).toThrow("Use a wallet signing address.");
  });
  it("rejects oversized or non-base64 transactions", () => {
    expect(() => decodeTransaction("A".repeat(1801))).toThrow("Invalid transaction encoding.");
    expect(() => decodeTransaction("not base64!")).toThrow("Invalid transaction encoding.");
  });
});
