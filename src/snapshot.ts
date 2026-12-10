// Anki schema 18 indexes names using the unicase collation.
import sqlite3InitModule, { type SqlValue as NativeValue } from "@sqlite.org/sqlite-wasm";
import wasm from "./sqlite.wasm";
import { compareUnicase } from "./unicase.ts";

export type SqlValue = number | string | Uint8Array | null;
export interface Database {
  rows(sql: string, params?: readonly SqlValue[]): SqlValue[][];
  run(sql: string, params?: readonly SqlValue[]): void;
  export(): Uint8Array;
  close(): void;
}
export interface Engine {
  Database: new (bytes?: Uint8Array) => Database;
}

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
type Raw = InstanceType<Sqlite3["oo1"]["DB"]>;
type InitWithWasm = (options: {
  instantiateWasm(
    imports: WebAssembly.Imports,
    ready: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ): WebAssembly.Exports;
  print?: (message: string) => void;
  printErr?: (message: string) => void;
}) => Promise<Sqlite3>;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function bind(sqlite3: Sqlite3): Engine {
  const { capi, wasm: heap } = sqlite3;
  const collate = (_: number, n1: number, p1: number, n2: number, p2: number) => {
    const bytes = heap.heap8u();
    return compareUnicase(
      decoder.decode(bytes.subarray(p1, p1 + n1)),
      decoder.decode(bytes.subarray(p2, p2 + n2)),
    );
  };
  const value = (v: NativeValue): SqlValue => {
    if (typeof v === "bigint") throw new Error("SQL integer exceeds JavaScript precision");
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (v instanceof Int8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return v;
  };

  class CollectionDb implements Database {
    readonly #db: Raw;
    constructor(bytes?: Uint8Array) {
      const db = new sqlite3.oo1.DB(":memory:", "c");
      try {
        if (bytes?.length) {
          const copy = new Uint8Array(bytes);
          // Anki stores collections in WAL mode; deserialized databases need the legacy
          // journal header bytes. Anki switches back to WAL when it opens the file.
          if (copy.length > 19 && copy[18] === 2 && copy[19] === 2) copy[18] = copy[19] = 1;
          const pointer = heap.allocFromTypedArray(copy);
          db.checkRc(
            capi.sqlite3_deserialize(
              db.pointer!,
              "main",
              pointer,
              copy.length,
              copy.length,
              capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE,
            ),
          );
        }
        db.checkRc(
          capi.sqlite3_create_collation_v2(db.pointer!, "unicase", capi.SQLITE_UTF8, 0, collate, 0),
        );
      } catch (error) {
        db.close();
        throw error;
      }
      this.#db = db;
    }
    rows(sql: string, params: readonly SqlValue[] = []) {
      return this.#db.selectArrays(sql, [...params]).map((row) => row.map(value));
    }
    run(sql: string, params: readonly SqlValue[] = []) {
      this.#db.exec(sql, { bind: [...params] });
    }
    export() {
      return capi.sqlite3_js_db_export(this.#db.pointer!);
    }
    close() {
      this.#db.close();
    }
  }
  return { Database: CollectionDb };
}

let loaded: Promise<Engine> | undefined;
export const engine = () =>
  (loaded ??= (sqlite3InitModule as unknown as InitWithWasm)({
    instantiateWasm(imports, ready) {
      const instance = new WebAssembly.Instance(wasm, imports);
      ready(instance, wasm);
      return instance.exports;
    },
    print: () => {},
    printErr: (message) => console.error(message),
  }).then(bind));

function row(db: Database, query: string) {
  const result = db.rows(query)[0];
  if (!result) throw new Error("Unsupported collection");
  return result;
}

export function metadata(db: Database) {
  const [ver, mod, scm, usn, empty] = row(
    db,
    "select ver, mod, scm, usn, not exists(select 1 from cards) from col where id=1",
  );
  if (ver !== 18) throw new Error("Expected Anki collection schema 18");
  return { mod: Number(mod), scm: Number(scm), usn: Number(usn), empty: Boolean(empty) };
}
