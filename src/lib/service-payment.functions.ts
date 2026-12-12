import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { serviceManifestSchema, serviceInvoiceSchema } from "./service-wire";
const input = z
  .object({ manifest: serviceManifestSchema, invoice: serviceInvoiceSchema })
  .strict();
const safe = (e: unknown) => {
  const s = e instanceof Error ? e.message : "";
  return [
    "Insufficient USDC balance.",
    "Insufficient SOL for network fees and token-account rent.",
    "Invalid or missing USDC token account.",
    "Payment simulation failed. Check balances and refresh.",
    "Invoice expired. Request a new invoice.",
    "RPC is not Solana mainnet.",
    "Use distinct customer and provider wallets.",
  ].includes(s)
    ? s
    : /429|rate.?limit/i.test(s)
      ? "Mainnet RPC is rate-limiting requests. Retry shortly."
      : "Payment preparation unavailable. Check your approved invoice and retry; nothing was signed.";
};
export const preparePayment = createServerFn({ method: "POST" })
  .inputValidator((d) => input.parse(d))
  .handler(async ({ data }) => {
    try {
      const { prepareServicePayment } = await import(
        "./service-payment.server"
      );
      return await prepareServicePayment(data);
    } catch (e) {
      throw Error(safe(e));
    }
  });
export const broadcastPayment = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    input.extend({ signedTransaction: z.string().max(1800) }).parse(d),
  )
  .handler(async ({ data }) => {
    try {
      const { broadcastServicePayment } = await import(
        "./service-payment.server"
      );
      return await broadcastServicePayment(data);
    } catch {
      throw Error(
        "Payment delivery unknown. Check the saved signature; retry only the same bytes.",
      );
    }
  });
export const paymentStatus = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z
      .object({
        signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/),
        lastValidBlockHeight: z.number().int().positive(),
        signedTransaction: z.string().max(1800),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    try {
      const { servicePaymentStatus } = await import("./service-payment.server");
      return await servicePaymentStatus(
        data.signature,
        data.lastValidBlockHeight,
        data.signedTransaction,
      );
    } catch {
      throw Error(
        "Payment confirmation unavailable. Saved payment retained; do not pay again.",
      );
    }
  });
