import { describe, expect, it } from "vitest";
import { safeTradeError, RPC_RATE_LIMITED, RPC_UNAVAILABLE } from "@/lib/mainnet-trade-errors";
describe("safeTradeError", () => {
  it("keeps local validation messages", () => {
    for (const m of ["Insufficient USDC balance.", "Blockhash expired. Refresh the quote.", "Unsupported or disabled pool.",
      "Price impact exceeds this release's 2% limit. Reduce the amount.", "Mainnet simulation failed. Refresh the quote or check your balances.",
      "Use at most 6 decimal places."]) expect(safeTradeError(new Error(m))).toBe(m);
  });
  it("maps rate limits", () => {
    expect(safeTradeError(new Error('429 Too Many Requests: {"error":"https://rpc.example/?api-key=x"}'))).toBe(RPC_RATE_LIMITED);
  });
  it("hides other provider bodies", () => {
    expect(safeTradeError(new Error("403 Forbidden: <html>https://rpc.example/key</html>"))).toBe(RPC_UNAVAILABLE);
    expect(safeTradeError("x")).toBe(RPC_UNAVAILABLE);
  });
});
