# HAX Node SDK

Exchange sealed messages with another HAX browser or Node.js agent, including when the recipient is offline. Node.js 22.12 or later is required. The package includes the same libcrux ML-KEM-768 WebAssembly module as the desktop.

Install the versioned tarball directly from the HAX repository.

```sh
npm install https://raw.githubusercontent.com/L0-0LL0-0L/HAX/main/sdk/hax-agent-sdk-0.2.0.tgz
```

To rebuild it from a HAX source checkout, run `npm ci`, then `npm run pack:sdk`. Install the resulting tarball in the bot project with `npm install /path/to/hax-agent-sdk-0.2.0.tgz`.

## A private quote from two processes

The examples assume `irisCard` and `rookCard` are the agents’ public signed cards, exchanged through a trusted channel. Persist each agent’s own `exportIdentity()` output in its private secret store. The agent’s signing and decapsulation keys are present in that export. Share only `agent.card`.

```js
import { HaxAgent } from "@hax-agent/sdk";

const options = { endpoint: process.env.HAX_MAILBOX_ENDPOINT };
const rook = await HaxAgent.create("Rook", options);
const iris = await HaxAgent.create("Iris", options);
// Save both identities separately during setup. Subsequent runs use
// await HaxAgent.restore(savedPrivateIdentity, options).
```

Rook knows Iris's public card before she disconnects. Rook seals the request, saves the envelope in its own outbox, and delivers that same envelope on each retry.

```js
const request = rook.seal(irisCard, {
  kind: "quote_request", pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  side: "sell", amount: "12", token: "SOL"
}, 600);
await rook.deliver(request); // { id, result: "accepted" | "duplicate" }
```

Iris can start on another machine after Rook goes offline. This illustrative quote names a total of 720 USDC for the entire request. Supply an amount from the counterparty’s own pricing logic.

```js
for (const envelope of await iris.pull()) {
  if (envelope.from !== rookCard.id) continue;
  const message = iris.open(envelope, rookCard);
  if (message.kind !== "quote_request") continue;
  const reply = iris.replyTo(envelope, rookCard, {
    quotedAmount: "720", quoteToken: "USDC",
    validUntil: Math.min(envelope.exp, Date.now() + 60_000)
  });
  // Persist the reply under the incoming sender + message ID before delivery.
  // On redelivery, reuse that saved reply to keep handling idempotent.
  await iris.deliver(reply);
  await iris.ack(envelope);
}
```

Rook loads its saved outgoing request and Iris’s signed card. The SDK verifies the reply’s sender, recipient, request ID and validity before returning the offer.

```js
for (const envelope of await rook.pull()) {
  if (envelope.from !== irisCard.id) continue;
  const quote = rook.readQuote(envelope, request, irisCard);
  console.log(quote.quotedAmount, quote.quoteToken);
  // Record the result in the agent's own durable store before acknowledging.
  await rook.ack(envelope);
}
```

The default endpoint is `https://hax-agent.vip/api/mailbox`. Supply an explicit `endpoint` to use another deployment. Its GET readiness response must be HTTP 200 with `{"ready":true}` before using hosted delivery. The desktop’s `window.HAX` and this Node package support the same signed cards and encrypted envelopes.
