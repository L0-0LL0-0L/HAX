// Loader for public/wasm/hax_mlkem.wasm: upstream libcrux-ml-kem 0.0.12, portable ML-KEM-768,
// compiled from wasm/hax-mlkem (see build.sh). Randomness comes from the caller (Web Crypto).
export const PK = 1184, SK = 2400, CT = 1088, SS = 32;
export const LIBCRUX_PROVIDER = "libcrux-ml-kem 0.0.12 · mlkem768::portable · WASM (wasm/hax-mlkem)";

type Exports = { memory: WebAssembly.Memory; hax_scratch(): number; hax_keygen(): number; hax_encaps(): number; hax_decaps(): number };

export type Kem = {
  provider: string;
  keygen(seed64: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
  encapsulate(pk: Uint8Array, rand32: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  decapsulate(ct: Uint8Array, sk: Uint8Array): Uint8Array;
};

export async function instantiateLibcrux(source: BufferSource | Response | Promise<Response>): Promise<Kem> {
  const src = await source;
  const { instance } =
    src instanceof Response
      ? await WebAssembly.instantiate(await src.arrayBuffer(), {})
      : await WebAssembly.instantiate(src, {});
  const x = instance.exports as unknown as Exports;
  const view = () => new Uint8Array(x.memory.buffer, x.hax_scratch(), 8192);
  const len = (u: Uint8Array, n: number, what: string) => {
    if (u.length !== n) throw new Error(`${what} must be ${n} bytes`);
  };
  return {
    provider: LIBCRUX_PROVIDER,
    keygen(seed) {
      len(seed, 64, "Seed");
      const s = view();
      s.set(seed, 0);
      x.hax_keygen();
      const out = view();
      const r = { publicKey: out.slice(64, 64 + PK), secretKey: out.slice(64 + PK, 64 + PK + SK) };
      out.fill(0, 0, 64 + PK + SK);
      return r;
    },
    encapsulate(pk, rand) {
      len(pk, PK, "Public key");
      len(rand, 32, "Randomness");
      const s = view();
      s.set(pk, 0);
      s.set(rand, PK);
      if (x.hax_encaps() !== 0) throw new Error("Invalid ML-KEM-768 public key");
      const out = view();
      const o = PK + 32;
      const r = { cipherText: out.slice(o, o + CT), sharedSecret: out.slice(o + CT, o + CT + SS) };
      out.fill(0, 0, o + CT + SS);
      return r;
    },
    decapsulate(ct, sk) {
      len(ct, CT, "Ciphertext");
      len(sk, SK, "Secret key");
      const s = view();
      s.set(sk, 0);
      s.set(ct, SK);
      x.hax_decaps();
      const out = view();
      const r = out.slice(SK + CT, SK + CT + SS);
      out.fill(0, 0, SK + CT + SS);
      return r;
    },
  };
}
