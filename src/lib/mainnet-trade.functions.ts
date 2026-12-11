import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
const terms = z.object({ owner:z.string().min(32).max(44), side:z.enum(["SOL_TO_USDC","USDC_TO_SOL"]), amountAtoms:z.string().max(20), slippageBps:z.number().int().min(1).max(100) });
export const prepareTrade = createServerFn({method:"POST"}).inputValidator(d=>terms.parse(d)).handler(async({data})=> {
  const {prepareMainnetTrade} = await import("./mainnet-trade.server");
  try { return await prepareMainnetTrade(data); } catch(e) { throw Error(e instanceof Error && !/https?:|api.key|api-key/i.test(e.message) ? e.message : "Mainnet RPC unavailable. Please retry."); }
});
export const broadcastTrade = createServerFn({method:"POST"}).inputValidator(d=>terms.extend({minOutAtoms:z.string().max(20),signedTransaction:z.string().max(1800)}).parse(d)).handler(async({data})=> {
  const {broadcastMainnetTrade} = await import("./mainnet-trade.server");
  try { return await broadcastMainnetTrade(data); } catch { throw Error("Delivery was not confirmed. Check the saved signature before retrying the same transaction."); }
});
export const getTradeStatus = createServerFn({method:"POST"}).inputValidator(d=>z.object({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/),lastValidBlockHeight:z.number().int().positive()}).parse(d)).handler(async({data})=> {
  const {mainnetTradeStatus} = await import("./mainnet-trade.server");
  try { return await mainnetTradeStatus(data.signature,data.lastValidBlockHeight); } catch { throw Error("Confirmation service unavailable. Your saved signature is retained."); }
});
