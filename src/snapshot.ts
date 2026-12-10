import { createHash, randomUUID } from "node:crypto";
import type { Database } from "sql.js";
import init from "sql.js/dist/sql-wasm-browser.js";
import wasm from "./sqlite.wasm";

export const maxBytes = 512 * 1024;
export const engine = () =>
  init({
    useOldExtensionFunctions: false,
    instantiateWasm(imports, ready) {
      const instance = new WebAssembly.Instance(wasm, imports);
      ready(instance);
      return instance.exports;
    },
  });

function row(db: Database, query: string, params: (number | string)[] = []) {
  const result = db.exec(query, params)[0]?.values[0];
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

// A downloaded collection carries its base revision through Anki's full-upload preparation.
// Refuse to replace a newer snapshot when an offline phone and an agent both made edits.
export function baseRevision(db: Database) {
  const value = db.exec("select cast(val as text) from config where key='ankiWorkerRevision'")[0]
    ?.values[0]?.[0];
  return typeof value === "string" ? value : undefined;
}

export function stampRevision(db: Database) {
  const revision = JSON.stringify(randomUUID());
  db.run(
    "insert or replace into config(key,usn,mtime_secs,val) select 'ankiWorkerRevision',usn,?,cast(? as blob) from col where id=1",
    [Math.floor(Date.now() / 1000), revision],
  );
  return revision;
}

// The PoC accepts plain text and the stock English Basic note type in the Default deck.
export function addBasic(db: Database, front: string, back: string) {
  const [mid] = row(db, "select id from notetypes where name collate binary = 'Basic'");
  if (typeof mid !== "number") throw new Error("Missing Basic note type");
  // Infer the two-field layout from a seed note. SQLite-Wasm does not have
  // Anki's custom "unicase" collation for its field-name index.
  const [sample] = row(db, "select flds from notes where mid=? limit 1", [mid]);
  const [templates] = row(db, "select count(*) from templates where ntid=?", [mid]);
  if (typeof sample !== "string" || sample.split("\x1f").length !== 2 || templates !== 1)
    throw new Error("Seed the collection with one standard Basic note before uploading");
  row(db, "select id from decks where id=1");
  const [id] = row(
    db,
    "select max(?, coalesce((select max(id)+1 from notes),0), coalesce((select max(id)+1 from cards),0))",
    [Date.now()],
  );
  if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new Error("Invalid note id");
  const [due] = row(
    db,
    "select max(coalesce((select max(due)+1 from cards where type=0),1),coalesce((select cast(val as integer) from config where key='nextPos'),1))",
  );
  const { mod, usn } = metadata(db);
  const updated = Math.max(Date.now(), mod + 1);
  const seconds = Math.floor(updated / 1000);
  const escape = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const checksum = createHash("sha1").update(front).digest().readUInt32BE();
  db.run(
    "insert into notes(id,guid,mid,mod,usn,tags,flds,sfld,csum,flags,data) values(?,?,?,?,?,'',?,?,?,0,'')",
    [id, randomUUID(), mid, seconds, usn, escape(front) + "\x1f" + escape(back), front, checksum],
  );
  db.run(
    "insert into cards(id,nid,did,ord,mod,usn,type,queue,due,ivl,factor,reps,lapses,left,odue,odid,flags,data) values(?,?,1,0,?,?,0,0,?,0,0,0,0,0,0,0,0,'{}')",
    [id, id, seconds, usn, Number(due)],
  );
  db.run(
    "insert or replace into config(key,usn,mtime_secs,val) values('nextPos',?,?,cast(? as blob))",
    [usn, seconds, String(Number(due) + 1)],
  );
  db.run("update col set mod=?, scm=?, usn=usn+1 where id=1", [updated, updated]);
  return id;
}
