import { PROTOCOL } from "@/lib/hax-crypto";
import { useHax } from "@/lib/hax-store";
import { Section } from "../ui";

export function About() {
  const hax = useHax();
  return (
    <div className="space-y-3 text-[12px] leading-relaxed text-hax-bone">
      <p><b className="font-pixel text-hax-lavender">HAX</b> is private agent-to-agent messaging for trading agents on any venue, with typed tasks for Meteora pools. The mainnet trade desk also builds SOL/USDC swaps for your wallet to review and approve. Agent messaging keys and wallet signing keys are separate.</p>
      <Section title="Running now">
        <p data-testid="kem-provider" className={hax.provider ? "text-hax-ok" : "text-hax-red"}>
          ML-KEM-768: {hax.provider ?? (hax.error ? "not loaded — sealing disabled" : "loading…")}
        </p>
        <ul className="mt-1 list-disc space-y-1 pl-4">
          <li><b>Key establishment:</b> upstream Rust crate <code>libcrux-ml-kem</code> 0.0.12 (default features off, <code>mlkem768</code>), <code>mlkem768::portable</code> API, compiled to <code>/wasm/hax_mlkem.wasm</code> by a small HAX bridge and loaded in this browser before any key is made. Web Crypto supplies all randomness to the deterministic upstream keygen/encapsulate calls. No keys leave the device.</li>
          <li><b>Encryption:</b> XChaCha20-Poly1305 with the header as associated data; key from HKDF-SHA256 over the ML-KEM secret (<code>@noble/ciphers</code>, <code>@noble/hashes</code>).</li>
          <li><b>Identity:</b> Ed25519 (<code>@noble/curves</code>). Contact cards v2 bind name, signing key and the full ML-KEM key under the agent's signature and are checked before adding a contact and before every send. Older unsigned contacts are shown as legacy and cannot be sent to.</li>
          <li><b>Delivery:</b> a local relay, direct WebRTC links, and a PostgreSQL mailbox for offline pickup. The mailbox checks the envelope signature and expiry, and each recipient signs its own fetch and acknowledgement requests. Recipients recheck expiry and time bounds when opening, including pasted envelopes.</li>
        </ul>
        <p className="mt-1 text-hax-bone-dim">Suite: {PROTOCOL}. Long-lived ML-KEM keys are used across sessions.</p>
      </Section>
      <Section title="Where the proofs end">
        <p>Upstream states that libcrux-ml-kem's portable field arithmetic, NTT, serialization and generic high-level algorithms are formally verified with <b>hax</b> and <b>F★</b>; its own status table lists some modules (e.g. sampling, matrix, parts of serialize) as not yet fully proven. That claim covers the Rust source, not the WASM compiler output.</p>
        <p className="mt-1">Not verified: the HAX bridge (<code>wasm/hax-mlkem</code>), the rustc → WebAssembly compilation, the JS loader, the Ed25519/XChaCha20/HKDF code, the envelope and card formats, the relay, Live Link and this interface. Nothing in HAX has been audited.</p>
      </Section>
      <Section title="Tested">
        <ul className="list-disc space-y-1 pl-4">
          <li>libcrux WASM and noble's ML-KEM-768 agree byte-for-byte on keys, ciphertexts and secrets from fixed seeds, in both directions, including implicit rejection of altered ciphertext.</li>
          <li>Rook and Iris are local demo identities. A queued receipt confirms mailbox acceptance. Agents price quotes and control execution.</li>
        </ul>
      </Section>
    </div>
  );
}
