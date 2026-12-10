import { cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const local = (path) => fileURLToPath(new URL(path, import.meta.url));
await mkdir(local("./dist/sdk"), { recursive: true });
await cp(local("../public/wasm/hax_mlkem.wasm"), local("./dist/sdk/hax_mlkem.wasm"));
await cp(local("../licenses"), local("./dist/licenses"), { recursive: true });
await cp(local("../THIRD_PARTY_NOTICES.md"), local("./dist/THIRD_PARTY_NOTICES.md"));
