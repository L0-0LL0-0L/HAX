export const PAPER_POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export type PaperOrder = {
  kind: "paper_sell_v1";
  sol: string;
  floor: string;
  minutes: number;
};

export function units(value: string, decimals: number) {
  if (
    typeof value !== "string" ||
    value.length > 20 ||
    !new RegExp("^\\d+(?:\\.\\d{1," + decimals + "})?$").test(value)
  )
    throw Error("Invalid decimal amount.");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole! + fraction.padEnd(decimals, "0"));
}

export function paperOrder(o: PaperOrder): PaperOrder {
  if (
    o?.kind !== "paper_sell_v1" ||
    !Number.isInteger(o.minutes) ||
    o.minutes < 1 ||
    o.minutes > 60
  )
    throw Error("Choose a paper order lasting 1–60 whole minutes.");
  const amount = units(o.sol, 9);
  if (amount <= 0n || amount > 1000_000_000_000n || units(o.floor, 6) <= 0n)
    throw Error("Enter up to 1,000 SOL and a positive USDC floor.");
  return { kind: o.kind, sol: o.sol, floor: o.floor, minutes: o.minutes };
}
