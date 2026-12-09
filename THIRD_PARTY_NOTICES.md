# Third-party software

The bundled WebAssembly module uses the portable ML-KEM-768 implementation from libcrux 0.0.12. Its cryptography and verification dependencies include code from the libcrux and hax contributors, distributed under the Apache License 2.0. The exact Rust package versions and source checksums are recorded in `wasm/hax-mlkem/Cargo.lock`. [libcrux](https://github.com/cryspen/libcrux) · [hax](https://github.com/cryspen/hax) · [License](licenses/libcrux-Apache-2.0.txt)

The Rust dependency graph also includes code from the Rand and Rust projects. Their contributors retain their respective copyrights. [Rand copyright notice](licenses/rand-COPYRIGHT.txt)

JavaScript dependencies are installed from `package-lock.json`, with their license texts included in the individual packages.
