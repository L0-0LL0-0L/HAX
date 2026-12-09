// Ciphertext-only relay. Stores sealed envelopes and receipts — never keys or plaintext.
import { temporalError, verifyEnvelope, type Envelope } from "./hax-crypto";

export type Receipt = { key: string; id: string; at: number; result: "accepted" | "duplicate" | "rejected"; reason?: string };
export type RelayState = {
  records: Record<string, { env: Envelope; acceptedAt: number; deliveries: number }>;
  receipts: Receipt[];
};
export type KV = { get(): string | null; set(v: string): void };

export const emptyRelay = (): RelayState => ({ records: {}, receipts: [] });

export class Relay {
  state: RelayState;
  constructor(private kv?: KV) {
    let s = emptyRelay();
    try {
      const raw = kv?.get();
      if (raw) s = JSON.parse(raw) as RelayState;
    } catch {
      s = emptyRelay();
    }
    this.state = s;
  }
  private save() {
    this.kv?.set(JSON.stringify(this.state));
  }
  get acceptedCount() {
    return Object.keys(this.state.records).length;
  }
  count(result: Receipt["result"]) {
    return this.state.receipts.filter((r) => r.result === result).length;
  }
  submit(env: Envelope, now = Date.now()): Receipt {
    const key = `${env.from}:${env.id}`;
    const base = { key, id: env.id, at: now };
    let r: Receipt;
    if (!verifyEnvelope(env)) r = { ...base, result: "rejected", reason: "sender signature failed" };
    else if (temporalError(env, now)) r = { ...base, result: "rejected", reason: temporalError(env, now) ?? "" };
    else if (this.state.records[key]) {
      this.state.records[key]!.deliveries += 1;
      r = { ...base, result: "duplicate", reason: "same authenticated sender + message ID" };
    } else {
      this.state.records[key] = { env, acceptedAt: now, deliveries: 1 };
      r = { ...base, result: "accepted" };
    }
    this.state.receipts = [r, ...this.state.receipts].slice(0, 200);
    this.save();
    return r;
  }
  clear() {
    this.state = emptyRelay();
    this.save();
  }
}
