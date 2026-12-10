import { readFile } from "node:fs/promises";
import {
  MAX_TTL_MS, createIdentity, open as openEnvelope, seal as sealEnvelope,
  setKem, signCard, temporalError, unb64, verifyCard, verifyEnvelope,
  type Envelope, type Identity, type SignedCard,
} from "../src/lib/hax-crypto.js";
import { instantiateLibcrux } from "../src/lib/mlkem-libcrux.js";
import { type HaxPayload } from "../src/lib/meteora.js";

import { ackEnvelope, depositEnvelope, pullMailbox, type Deposit } from "../src/lib/hax-mailbox-client.js";
export { MailboxError, type Deposit } from "../src/lib/hax-mailbox-client.js";

export type { Envelope, Identity, SignedCard, HaxPayload };
import { createQuoteRound, compareQuoteRound, type QuoteRound } from "../src/lib/rfq-round.js";
import type { RfqTerms } from "../src/lib/rfq.js";

export type QuoteReply = Extract<HaxPayload, { kind: "quote_reply" }>;
export type QuoteTerms = Pick<QuoteReply, "quotedAmount" | "quoteToken" | "validUntil">;
export type MailboxOptions = { endpoint?: string };

export const DEFAULT_MAILBOX = "https://hax-agent.vip/api/mailbox";
let initializing: Promise<void> | undefined;

function loadKem(): Promise<void> {
  initializing ??= readFile(new URL("./hax_mlkem.wasm", import.meta.url))
    .then((bytes) => instantiateLibcrux(Uint8Array.from(bytes).buffer))
    .then(setKem)
    .catch((error: unknown) => { initializing = undefined; throw error; });
  return initializing;
}

function endpointUrl(value = DEFAULT_MAILBOX): URL {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    throw new Error("Use an HTTPS mailbox URL, or HTTP on localhost for development.");
  }
  return url;
}

export class HaxAgent {
  readonly #identity: Identity;
  readonly #endpoint: URL;

  private constructor(identity: Identity, options: MailboxOptions) {
    this.#identity = { ...identity };
    this.#endpoint = endpointUrl(options.endpoint);
  }

  static async create(name: string, options: MailboxOptions = {}): Promise<HaxAgent> {
    if (typeof name !== "string" || !name.trim() || name.length > 40) throw new Error("Use an agent name of 1–40 characters.");
    await loadKem();
    return new HaxAgent(createIdentity(name.trim()), options);
  }

  static async restore(identity: Identity, options: MailboxOptions = {}): Promise<HaxAgent> {
    await loadKem();
    const card = verifyCard(signCard(identity));
    if (unb64(identity.kemSk).length !== 2400) throw new Error("Invalid ML-KEM private key.");
    // Confirm both saved key pairs before using this identity to receive messages.
    const probe = sealEnvelope(identity, card, { kind: "text", body: "key check" }, 60_000);
    openEnvelope(identity, probe, card);
    return new HaxAgent(identity, options);
  }

  get card(): SignedCard { return signCard(this.#identity); }
  /** Secret material. Persist only in storage controlled by the agent. */
  exportIdentity(): Identity { return { ...this.#identity }; }

  seal(recipient: SignedCard, payload: HaxPayload, ttlSeconds = 600): Envelope {
    const now = Date.now();
    const ttl = ttlSeconds * 1000;
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_TTL_MS) throw new Error("Envelope lifetime must be positive and at most 24 hours.");
    const lifetime = (payload.kind === "quote_reply" || payload.kind === "rfq_offer") ? Math.min(ttl, payload.validUntil - now) : ttl;
    return sealEnvelope(this.#identity, verifyCard(recipient), payload, lifetime, now);
  }

  /** Bind a signed reply or decline to an absolute request deadline. */
  sealUntil(recipient: SignedCard, payload: HaxPayload, deadline: number): Envelope {
    const card = verifyCard(recipient);
    const now = Date.now();
    if (!Number.isSafeInteger(deadline) || deadline <= now || deadline - now > MAX_TTL_MS) throw new Error("Invalid envelope deadline.");
    return sealEnvelope(this.#identity, card, payload, deadline - now, now);
  }

  requestQuotes(terms: RfqTerms, peers: SignedCard[], ttlSeconds = 300): QuoteRound {
    return createQuoteRound(this.#identity.id, terms, peers, (peer, payload) => this.seal(peer, payload, ttlSeconds));
  }

  compareQuotes(round: QuoteRound, inbox: Envelope[], now = Date.now()) {
    if (round.from !== this.#identity.id) throw new Error("This agent did not create the quote round.");
    return compareQuoteRound(round, inbox, (env, peer, atTime) => openEnvelope(this.#identity, env, peer, atTime), now);
  }

  open(envelope: Envelope, sender: SignedCard): HaxPayload {
    return openEnvelope(this.#identity, envelope, verifyCard(sender));
  }

  /** Construct the counterparty's response to a verified incoming quote request. */
  replyTo(request: Envelope, requester: SignedCard, terms: QuoteTerms): Envelope {
    const incoming = this.open(request, requester);
    if (incoming.kind !== "quote_request") throw new Error("The original message must be a quote request.");
    if (terms.validUntil > request.exp) throw new Error("Quote validity exceeds the original request lifetime.");
    return this.seal(requester, {
      kind: "quote_reply", requestId: request.id,
      quotedAmount: terms.quotedAmount, quoteToken: terms.quoteToken, validUntil: terms.validUntil,
    }, MAX_TTL_MS / 1000);
  }

  /** Authenticate the counterparty and bind a fresh offer to this agent's own original envelope. */
  readQuote(reply: Envelope, request: Envelope, counterparty: SignedCard): QuoteReply {
    const peer = verifyCard(counterparty);
    if (request.from !== this.#identity.id || request.to !== peer.id ||
        !verifyEnvelope(request) || temporalError(request)) throw new Error("Invalid or expired outgoing request.");
    const payload = this.open(reply, peer);
    if (payload.kind !== "quote_reply" || payload.requestId !== request.id || payload.validUntil > request.exp) {
      throw new Error("Quote does not match the original request.");
    }
    return payload;
  }

  /** Retry this operation with the same sealed envelope after a timeout. */
  async deliver(envelope: Envelope): Promise<Deposit> {
    if (envelope.from !== this.#identity.id || !verifyEnvelope(envelope)) throw new Error("Expected this agent's signed envelope.");
    return depositEnvelope(this.#endpoint, envelope);
  }

  /** Fetches pending ciphertext. Items stay available until acknowledged or expired. */
  async pull(): Promise<Envelope[]> {
    return pullMailbox(this.#endpoint, this.#identity);
  }

  /** Call only after handling or durably recording this envelope locally. */
  async ack(envelope: Envelope): Promise<void> {
    return ackEnvelope(this.#endpoint, this.#identity, envelope);
  }
}

export { createQuoteRound, compareQuoteRound, type QuoteRound, type QuoteResult } from "../src/lib/rfq-round.js";
export { checkedTerms, type RfqTerms, type Decline, type Offer, type DeclineCode } from "../src/lib/rfq.js";
