// Workers forbid compiling Wasm at runtime, but SQLite Wasm compiles a tiny module for
// every JS callback it installs into the function table (startup hooks, collations, …).
// This plugin precompiles those trampolines into one static module, emitted as
// trampolines.wasm, and patches the library to instantiate it instead of compiling.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Plugin } from "vite-plus";

const library = /@sqlite\.org\/sqlite-wasm\/dist\/sqlite3-bundler-friendly-[\w-]+\.mjs$/;
const compile =
  'return new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(wasmCode)), { e: { f: func } }).exports["f"];';
// Browser-only VFSes probe OPFS/localStorage at startup and log warnings in Workers.
const config = "globalThis.sqlite3ApiConfig ?? {}";
const disabled =
  '{ disable: { vfs: { kvvfs: true, opfs: true, "opfs-vfs": true, "opfs-wl": true, "opfs-sahpool": true } } }';
const trampolinesModule = "./trampolines.wasm";
const type: Record<string, number> = {
  i: 0x7f,
  p: 0x7f,
  P: 0x7f,
  s: 0x7f,
  j: 0x7e,
  f: 0x7d,
  d: 0x7c,
};

/** "i(pis)" -> "i(iii)": signatures with the same Wasm function type share a trampoline. */
const normalize = (sig: string) => sig.replace(/[pPs]/g, "i");

const bytes = (s: string) => [s.length, ...new TextEncoder().encode(s)];
const vector = (items: number[][]) => [items.length, ...items.flat()];
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
function leb(n: number) {
  const out = [];
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n >>>= 7;
  } while (n);
  return out;
}

/** One module importing `e.<sig>` and re-exporting it as `<sig>`, for every signature. */
function trampolines(signatures: string[]) {
  const types = signatures.map((sig) => {
    const [, result, params] = /^(\w)\((\w*)\)$/.exec(sig)!;
    return [
      0x60,
      ...vector(params!.split("").map((p) => [type[p]!])),
      ...(result === "v" ? [0] : [1, type[result!]!]),
    ];
  });
  const imports = signatures.map((sig, i) => [...bytes("e"), ...bytes(sig), 0, ...leb(i)]);
  const exports = signatures.map((sig, i) => [...bytes(sig), 0, ...leb(i)]);
  return new Uint8Array([
    0,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...section(1, vector(types)),
    ...section(2, vector(imports)),
    ...section(7, vector(exports)),
  ]);
}

export function sqliteWorkerd(): Plugin {
  const signatures = new Set<string>();
  return {
    name: "sqlite-workerd",
    resolveId: (source) =>
      source === trampolinesModule ? { id: source, external: true } : undefined,
    transform(code, id) {
      if (!library.test(id)) return;
      if (!code.includes(compile) || !code.includes(config))
        this.error("SQLite Wasm changed its internals; revisit sqlite-workerd.ts");
      // Every callback signature literal in the JS and in the C struct descriptions of the
      // Wasm binary it ships with; anything missed fails loudly when installed.
      const sqlite = readFileSync(join(dirname(id), "sqlite3.wasm"));
      if (!sqlite.equals(readFileSync("public/sqlite.wasm")))
        this.error("Refresh public/sqlite.wasm from the pinned @sqlite.org/sqlite-wasm package");
      const binary = sqlite.toString("latin1");
      for (const [, sig] of code.matchAll(/"([vipPsjfd]\([ipPsjfd]*\))"/g))
        signatures.add(normalize(sig!));
      for (const [, sig] of binary.matchAll(/\0([vipPsjfd]\([ipPsjfd]*\))(?=\0)/g))
        signatures.add(normalize(sig!));
      return (
        `import trampolines from "${trampolinesModule}";\n` +
        code.replace(config, `${disabled}, ${config}`).replace(
          compile,
          `const key = (sig[0] + "(" + _.sigParams(sig) + ")").replace(/[pPs]/g, "i");
				const imports = Object.create(null);
				for (const { name } of WebAssembly.Module.imports(trampolines)) imports[name] = name === key ? func : () => { throw new Error("unreachable"); };
				if (imports[key] !== func) toss("No precompiled SQLite callback trampoline for signature", sig);
				return new WebAssembly.Instance(trampolines, { e: imports }).exports[key];`,
        )
      );
    },
    generateBundle() {
      if (!signatures.size)
        this.error("SQLite callback definitions were missing from the worker build");
      this.emitFile({
        type: "asset",
        fileName: "trampolines.wasm",
        source: trampolines([...signatures].sort()),
      });
    },
  };
}
