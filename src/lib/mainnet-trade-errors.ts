// Only local validation messages pass through. Provider bodies may contain URLs or credentials.
const KNOWN = new Set([
  "Enter a positive decimal amount.", "Amount is outside the supported range.", "Use a wallet signing address.",
  "Unsupported trading pair.", "Invalid input amount.", "This release supports at most 1 SOL or 1,000 USDC per trade.",
  "Slippage must be between 1 and 100 bps.", "Mainnet RPC must use HTTPS.", "Mainnet RPC redirect refused.",
  "RPC is not Solana mainnet.", "Invalid Meteora pool.", "Unsupported or disabled pool.", "Pool data is stale. Refresh the quote.",
  "Unwrap your existing wrapped SOL before using this desk.", "Insufficient USDC balance.",
  "Insufficient pool liquidity for the full trade.", "Price impact exceeds this release's 2% limit. Reduce the amount.",
  "Blockhash expired. Refresh the quote.", "Insufficient SOL for the input, network fee and token-account rent.",
  "Mainnet simulation failed. Refresh the quote or check your balances.", "Quote preparation took too long. Please retry.",
]);
export const RPC_RATE_LIMITED = "Mainnet RPC is rate-limiting requests. Wait a moment and retry.";
export const RPC_UNAVAILABLE = "Mainnet RPC is unavailable. Please retry shortly.";
export function safeTradeError(e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  if (KNOWN.has(m) || /^Use at most \d{1,2} decimal places\.$/.test(m)) return m;
  if (/\b429\b|rate.?limit|too many requests|limit exceeded|-32005|-32429/i.test(m)) return RPC_RATE_LIMITED;
  return RPC_UNAVAILABLE;
}
