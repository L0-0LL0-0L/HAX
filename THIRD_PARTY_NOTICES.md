# Third-party software

The bundled WebAssembly module uses the portable ML-KEM-768 implementation from libcrux 0.0.12. Its cryptography and verification dependencies include code from the libcrux and hax contributors, distributed under the Apache License 2.0. The Rust lockfile records the package versions and source checksums used by the bridge. [Rust lockfile](wasm/hax-mlkem/Cargo.lock) · [libcrux](https://github.com/cryspen/libcrux) · [hax](https://github.com/cryspen/hax) · [License](licenses/libcrux-Apache-2.0.txt)

The Rust dependency graph also includes code from the Rand and Rust projects. Their contributors retain their respective copyrights. [Rand copyright notice](licenses/rand-COPYRIGHT.txt)

At runtime, HAX uses `@noble/curves` for Ed25519 signatures, `@noble/ciphers` for payload encryption and `@noble/hashes` for hashing and key derivation. The interoperability tests use `@noble/post-quantum` as an independent ML-KEM implementation. [Envelope implementation](src/lib/hax-crypto.ts) · [Interoperability tests](src/test/hax.test.ts)

The npm lockfile records the JavaScript dependency versions. Their license texts are included in the individual packages. [npm lockfile](package-lock.json)
