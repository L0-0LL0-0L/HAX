import { verifyEnvelope, type Envelope, type Identity } from "./hax-crypto.js";
import { signMailboxProof } from "./hax-mailbox-wire.js";

export type Deposit = { id: string; result: "accepted" | "duplicate" };
export class MailboxError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "MailboxError";
  }
}

async function post(endpoint: URL, body: object): Promise<Record<string, unknown>> {
  const response = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  const data: unknown = await response.json().catch(() => null);
  const result = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  if (!response.ok) {
    const reason = typeof result?.["error"] === "string" ? result["error"] : "Mailbox request failed.";
    throw new MailboxError(response.status, reason);
  }
  if (!result) throw new Error("Invalid mailbox response.");
  return result;
}

export async function depositEnvelope(endpoint: URL, envelope: Envelope): Promise<Deposit> {
  const answer = await post(endpoint, { op: "put", envelope });
  const result = answer["result"];
  if ((result !== "accepted" && result !== "duplicate") || answer["id"] !== envelope.id) throw new Error("Invalid mailbox deposit receipt.");
  return { result, id: envelope.id };
}

export async function pullMailbox(endpoint: URL, identity: Identity): Promise<Envelope[]> {
  const proof = signMailboxProof(identity, "pull", endpoint.origin);
  const { envelopes } = await post(endpoint, { op: "pull", proof });
  if (!Array.isArray(envelopes) || !envelopes.every((e: Envelope) => e && e.to === identity.id && verifyEnvelope(e))) {
    throw new Error("Mailbox returned an invalid delivery.");
  }
  return envelopes;
}

export async function ackEnvelope(endpoint: URL, identity: Identity, envelope: Envelope): Promise<void> {
  if (envelope.to !== identity.id || !verifyEnvelope(envelope)) throw new Error("Expected a signed envelope addressed to this agent.");
  const { from, id } = envelope;
  const proof = signMailboxProof(identity, "ack", endpoint.origin, { from, id });
  const response = await post(endpoint, { op: "ack", proof, from, id });
  if (response["result"] !== "acknowledged") throw new Error("Invalid acknowledgement.");
}
