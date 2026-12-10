// Row-level parts of Anki's v11 normal sync: rslib/src/sync/collection/{graves,chunks,
// sanity}.rs plus the storage and text helpers they call. Everything runs synchronously
// against the session's staged database. Failures throw plain errors; the session turns
// them into upstream's "op failed" response.
import { createHash } from "node:crypto";
import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import { Schema } from "effect";
import type { Database, SqlValue } from "./snapshot.ts";

/** rslib CHUNK_SIZE: objects per chunk message. */
const chunkSize = 250;

// Request schemas -----------------------------------------------------------------------

const Id = Schema.Int;
const Usn = Schema.Int;
const Unsigned = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
const u8 = Unsigned(0xff);
const u16 = Unsigned(0xffff);
const u32 = Unsigned(0xffffffff);
/** serde deserialize_int_from_number: an integer, or a float truncated like `f64 as i64`. */
const IntFromNumber = Schema.Finite;

export const Graves = Schema.Struct({
  cards: Schema.Array(Id),
  decks: Schema.Array(Id),
  notes: Schema.Array(Id),
});
export type Graves = typeof Graves.Type;

/** start's deprecated `graves`: null, ids, or (old AnkiMobile) ids as strings. */
const LegacyId = Schema.NumberFromString.check(Schema.isInt());
export const LegacyGraves = Schema.NullOr(
  Schema.Union([
    Graves,
    Schema.Struct({
      cards: Schema.Array(LegacyId),
      decks: Schema.Array(LegacyId),
      notes: Schema.Array(LegacyId),
    }),
  ]),
);

const RevlogEntry = Schema.Tuple([
  Id, // id
  Id, // cid
  Usn, // usn
  u8, // ease
  IntFromNumber, // ivl: i32
  IntFromNumber, // lastIvl: i32
  IntFromNumber, // factor: u32
  IntFromNumber, // time: u32
  Schema.optionalKey(Schema.Unknown), // type: default, default_on_invalid
]);
const CardEntry = Schema.Tuple([
  Id, // id
  Id, // nid
  Id, // did
  u16, // ord
  IntFromNumber, // mod: i64
  Usn, // usn
  Schema.Literals([0, 1, 2, 3]), // type
  Schema.Literals([-3, -2, -1, 0, 1, 2, 3, 4]), // queue
  IntFromNumber, // due: i32
  IntFromNumber, // ivl: u32
  u16, // factor
  u32, // reps
  u32, // lapses
  u32, // left
  IntFromNumber, // odue: i32
  Id, // odid
  u8, // flags
  Schema.String, // data
]);
const NoteEntry = Schema.Tuple([
  Id, // id
  Schema.String, // guid
  Id, // mid
  Schema.Int, // mod
  Usn, // usn
  Schema.String, // tags
  Schema.String, // flds
  Schema.String, // sfld: ignored, recomputed
  Schema.String, // csum: ignored, recomputed
  u32, // flags: ignored, stored as 0
  Schema.String, // data: ignored, stored as ""
]);
export const Chunk = Schema.Struct({
  done: Schema.optionalKey(Schema.Boolean),
  revlog: Schema.optionalKey(Schema.Array(RevlogEntry)),
  cards: Schema.optionalKey(Schema.Array(CardEntry)),
  notes: Schema.optionalKey(Schema.Array(NoteEntry)),
});
export type Chunk = typeof Chunk.Type;

const Count = u32;
export const SanityCounts = Schema.Tuple([
  Schema.Tuple([Count, Count, Count]), // due counts: new, learn, review
  Count, // cards
  Count, // notes
  Count, // revlog
  Count, // graves
  Count, // models
  Count, // decks
  Count, // deck_config
]);
type SanityCounts = typeof SanityCounts.Type;

// SQL -----------------------------------------------------------------------------------

/** Usn::pending_object_clause / is_pending_sync. */
const pendingClause = (usn: number) => (usn === -1 ? "usn = ?" : "usn >= ?");
const isPendingSync = (usn: number, pending: number) =>
  pending === -1 ? usn === -1 : usn >= pending;

// Rust integer casts: `as i32` wraps; FromI64 for u32 clamps negatives first.
const i32 = (n: number) => Math.trunc(n) | 0;
const u32Of = (n: number) => Math.max(0, Math.trunc(n)) >>> 0;
const integer = (value: SqlValue | undefined) =>
  typeof value === "number" ? Math.trunc(value) : 0;

// Graves --------------------------------------------------------------------------------

const GraveKind = { card: 0, note: 1, deck: 2 } as const;

/** storage.pending_graves(). */
export function pendingGraves(db: Database, pendingUsn: number): Graves {
  const out = { cards: [] as number[], notes: [] as number[], decks: [] as number[] };
  for (const [oid, kind] of db.rows(
    `select oid, type from graves where ${pendingClause(pendingUsn)}`,
    [pendingUsn],
  )) {
    const list =
      kind === GraveKind.card
        ? out.cards
        : kind === GraveKind.note
          ? out.notes
          : kind === GraveKind.deck
            ? out.decks
            : undefined;
    if (!list) throw new Error("invalid grave kind");
    list.push(Number(oid));
  }
  return out;
}

/** Collection::apply_graves(). */
export function applyGraves(db: Database, graves: Graves, usn: number) {
  const remove = (table: string, ids: readonly number[], kind: number) => {
    for (const id of ids) {
      db.run(`delete from ${table} where id = ?`, [id]);
      db.run("insert or ignore into graves (usn, oid, type) values (?, ?, ?)", [usn, id, kind]);
    }
  };
  remove("notes", graves.notes, GraveKind.note);
  remove("cards", graves.cards, GraveKind.card);
  remove("decks", graves.decks, GraveKind.deck);
}

// Server -> client chunks ---------------------------------------------------------------

export interface ChunkableIds {
  revlog: number[];
  cards: number[];
  notes: number[];
}

/** Collection::get_chunkable_ids(). */
export function chunkableIds(db: Database, pendingUsn: number): ChunkableIds {
  const pending = (table: string) =>
    db
      .rows(`select id from ${table} where ${pendingClause(pendingUsn)}`, [pendingUsn])
      .map(([id]) => Number(id));
  return { revlog: pending("revlog"), cards: pending("cards"), notes: pending("notes") };
}

function row(db: Database, sql: string, id: number) {
  const found = db.rows(sql, [id])[0];
  if (!found) throw new Error("pending sync object disappeared");
  return found;
}

/** Collection::get_chunk() on the server: rows keep their own USNs. */
export function nextChunk(db: Database, pending: ChunkableIds) {
  let limit = chunkSize;
  const revlogIds: number[] = [];
  const noteIds: number[] = [];
  const cardIds: number[] = [];
  while (limit > 0) {
    const last = limit;
    for (const [from, to] of [
      [pending.revlog, revlogIds],
      [pending.notes, noteIds],
      [pending.cards, cardIds],
    ] as const) {
      const id = from.pop();
      if (id === undefined) continue;
      to.push(id);
      limit--;
    }
    if (limit === last) break;
  }
  const chunk: { done: boolean; revlog?: unknown[]; cards?: unknown[]; notes?: unknown[] } = {
    done: limit > 0,
  };
  if (revlogIds.length)
    chunk.revlog = revlogIds.map((id) => {
      const [rid, cid, usn, ease, ivl, lastIvl, factor, time, kind] = row(
        db,
        "select id, cid, usn, ease, cast(ivl as integer), cast(lastIvl as integer), factor, time, type from revlog where id = ?",
        id,
      );
      return [rid, cid, usn, ease, ivl, lastIvl, factor, integer(time), reviewKind(kind)];
    });
  if (cardIds.length)
    chunk.cards = cardIds.map((id) => {
      const card = row(
        db,
        "select id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data from cards where id = ?",
        id,
      );
      const data = card[17];
      return [...card.slice(0, 17), cardData(typeof data === "string" ? data : "")];
    });
  // From<Note> for NoteEntry: tags re-joined; sfld, csum, flags and data blanked.
  if (noteIds.length)
    chunk.notes = noteIds.map((id) => {
      const [nid, guid, mid, mtime, usn, tags, flds] = row(
        db,
        "select id, guid, mid, mod, usn, tags, flds from notes where id = ?",
        id,
      );
      return [nid, guid, mid, mtime, usn, joinTags(String(tags)), flds, "", "", 0, ""];
    });
  return chunk;
}

/** RevlogReviewKind (0-5); anything else falls back to Learning. */
const reviewKind = (kind: unknown) =>
  typeof kind === "number" && Number.isInteger(kind) && kind >= 0 && kind <= 5 ? kind : 0;

// Client -> server chunks ---------------------------------------------------------------

/** Collection::apply_chunk(): revlog is append-only; cards and notes merge by mtime. */
export function applyChunk(db: Database, chunk: Chunk, pendingUsn: number) {
  for (const [id, cid, usn, ease, ivl, lastIvl, factor, time, kind] of chunk.revlog ?? [])
    db.run(
      "insert or ignore into revlog (id, cid, usn, ease, ivl, lastIvl, factor, time, type) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, cid, usn, ease, i32(ivl), i32(lastIvl), u32Of(factor), u32Of(time), reviewKind(kind)],
    );

  const isNewer = (table: "cards" | "notes", id: number, mtime: number) => {
    const existing = db.rows(`select usn, mod from ${table} where id = ?`, [id])[0];
    return (
      !existing || !isPendingSync(Number(existing[0]), pendingUsn) || Number(existing[1]) < mtime
    );
  };
  for (const card of chunk.cards ?? []) {
    const [id, nid, did, ord, mtime, usn, type, queue, due, ivl, ...rest] = card;
    const [factor, reps, lapses, left, odue, odid, flags, data] = rest;
    if (!isNewer("cards", id, Math.trunc(mtime))) continue;
    db.run(
      "insert or replace into cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        nid,
        did,
        ord,
        Math.trunc(mtime),
        usn,
        type,
        queue,
        i32(due),
        u32Of(ivl),
        factor,
        reps,
        lapses,
        left,
        i32(odue),
        odid,
        flags,
        cardData(data),
      ],
    );
  }

  for (const [id, guid, mid, mtime, usn, tags, flds] of chunk.notes ?? []) {
    if (!isNewer("notes", id, mtime)) continue;
    const { fields, sortField, checksum } = prepareNote(db, mid, flds);
    db.run(
      "insert or replace into notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '')",
      [id, guid, mid, mtime, usn, joinTags(tags), fields, sortField, checksum],
    );
  }
}

/** tags::split_tags + join_tags. */
function joinTags(tags: string) {
  const list = tags.split(/[ 　]/u).filter(Boolean);
  return list.length ? ` ${list.join(" ")} ` : "";
}

// Card data -----------------------------------------------------------------------------

/** CardData fields in serialisation order, with their `round_to_places` precision. */
const cardDataFields = [
  ["pos", "u32"],
  ["s", 4],
  ["d", 3],
  ["dr", 2],
  ["decay", 3],
  ["lrt", "i64"],
] as const;

/**
 * CardData::from_str + convert_to_json, the round trip rslib applies to the `data` column
 * whenever it reads or writes a card. Invalid values drop out; unknown keys are discarded.
 */
export function cardData(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "{}";
  }
  // serde also accepts a struct as a sequence of its fields.
  const keys = [...cardDataFields.map(([key]) => key), "cd"];
  if (Array.isArray(value)) {
    if (value.length > keys.length) return "{}";
    value = Object.fromEntries(value.map((item, i) => [keys[i], item]));
  }
  if (typeof value !== "object" || value === null) return "{}";
  const input = value as Record<string, unknown>;
  // `cd` is a plain String: present but not a string fails the whole parse.
  const custom = "cd" in input ? input.cd : "";
  if (typeof custom !== "string") return "{}";

  const parsed = new Map<string, string>();
  for (const [key, kind] of cardDataFields) {
    const item = input[key];
    if (typeof item !== "number") continue;
    if (kind === "u32") {
      if (Number.isInteger(item) && item >= 0 && item <= 0xffffffff) parsed.set(key, `${item}`);
    } else if (kind === "i64") {
      if (Number.isInteger(item)) parsed.set(key, `${item}`);
    } else {
      parsed.set(key, formatF32(roundF32(Math.fround(item), kind)));
    }
  }
  // memory_state() keeps stability and difficulty only as a pair.
  if (!parsed.has("s") || !parsed.has("d")) {
    parsed.delete("s");
    parsed.delete("d");
  }
  const out = [...parsed].map(([key, json]) => `"${key}":${json}`);
  if (custom !== "" && custom !== "{}") out.push(`"cd":${JSON.stringify(custom)}`);
  return `{${out.join(",")}}`;
}

/** round_to_places in f32 arithmetic; Rust's round() goes half away from zero. */
function roundF32(value: number, places: number) {
  const factor = 10 ** places;
  const scaled = Math.fround(value * factor);
  return Math.fround((Math.sign(scaled) * Math.round(Math.abs(scaled))) / factor);
}

/** serde_json's f32 output: ryu's shortest round-trip digits in its "pretty" layout. */
function formatF32(value: number) {
  if (!Number.isFinite(value)) return "null";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  let precision = 1;
  while (precision < 9 && Math.fround(Number(value.toPrecision(precision))) !== value) precision++;
  const [mantissa = "", exponent = "0"] = Math.abs(value)
    .toExponential(precision - 1)
    .split("e");
  const digits = mantissa.replace(".", "").replace(/0+$/u, "") || "0";
  const length = digits.length;
  const kk = Number(exponent) + 1; // 10^(kk-1) <= |value| < 10^kk
  const sign = value < 0 ? "-" : "";
  if (kk >= length && kk <= 13) return `${sign}${digits.padEnd(kk, "0")}.0`;
  if (kk > 0 && kk <= 13) return `${sign}${digits.slice(0, kk)}.${digits.slice(kk)}`;
  if (kk > -6 && kk <= 0) return `${sign}0.${"0".repeat(-kk)}${digits}`;
  const rest = length > 1 ? `.${digits.slice(1)}` : "";
  return `${sign}${digits[0]}${rest}e${kk - 1}`;
}

// Notes ---------------------------------------------------------------------------------

/** Notetype.config protobuf field 2, `sort_field_idx` (uint32); last occurrence wins. */
function sortFieldIndex(config: Uint8Array) {
  try {
    const reader = new BinaryReader(config);
    let index = 0;
    while (reader.pos < reader.len) {
      const [no, wire] = reader.tag();
      if (no === 2 && wire === WireType.Varint) index = reader.uint32();
      else reader.skip(wire, no);
    }
    return index;
  } catch (cause) {
    throw new Error("corrupt notetype config", { cause });
  }
}

/** normalize_field(): drop ASCII control characters other than tab and newline. */
export const normalizeField = (field: string) =>
  field.replace(/\p{Cc}/gu, (c) => (c === "\t" || c === "\n" || c > "\x7f" ? c : ""));

/** Note::prepare_for_update(notetype, normalize_text = false). */
export function prepareNote(db: Database, notetypeId: number, flds: string) {
  const config = db.rows("select config from notetypes where id = ?", [notetypeId])[0]?.[0];
  if (!(config instanceof Uint8Array)) throw new Error("note missing notetype");
  const count = Number(db.rows("select count() from fields where ntid = ?", [notetypeId])[0]?.[0]);
  const expected = Math.max(count, 1);
  const fields = flds.split("\x1f").map(normalizeField);
  if (fields.length !== expected)
    throw new Error(`note has ${fields.length} fields, expected ${expected}`);
  const first = stripHtmlPreservingMediaFilenames(fields[0] ?? "");
  const index = sortFieldIndex(config);
  return {
    fields: fields.join("\x1f"),
    sortField: index === 0 ? first : stripHtmlPreservingMediaFilenames(fields[index] ?? ""),
    // field_checksum(): first 32 bits of SHA-1.
    checksum: createHash("sha1").update(first, "utf8").digest().readUInt32BE(0),
  };
}

// text.rs HTML_MEDIA_TAGS and HTML.
const htmlMediaTags =
  /<\b(?:img|audio|video|object|source)\b(?:[^>]|"[^"]+?"|'[^']+?')+?\b(?:src|data)\b=(?:"([^"]+?)"[^>]*>|'([^']+?)'[^>]*>|([^ >]+?)(?: [^>]*>|>))/gisu;
const htmlTags = /<!--.*?-->|<style.*?>.*?<\/style>|<script.*?>.*?<\/script>|<.*?>/gisu;

/** text::strip_html_preserving_media_filenames(). */
export function stripHtmlPreservingMediaFilenames(html: string) {
  const media = html.replace(
    htmlMediaTags,
    (_, a?: string, b?: string, c?: string) => ` ${a ?? ""}${b ?? ""}${c ?? ""} `,
  );
  return decodeEntities(media.replace(htmlTags, ""));
}

/** htmlescape 0.3.1 NAMED_ENTITIES. */
const namedEntities = new Map(
  `AElig:c6 Aacute:c1 Acirc:c2 Agrave:c0 Alpha:391 Aring:c5 Atilde:c3 Auml:c4 Beta:392
  Ccedil:c7 Chi:3a7 Dagger:2021 Delta:394 ETH:d0 Eacute:c9 Ecirc:ca Egrave:c8 Epsilon:395
  Eta:397 Euml:cb Gamma:393 Iacute:cd Icirc:ce Igrave:cc Iota:399 Iuml:cf Kappa:39a
  Lambda:39b Mu:39c Ntilde:d1 Nu:39d OElig:152 Oacute:d3 Ocirc:d4 Ograve:d2 Omega:3a9
  Omicron:39f Oslash:d8 Otilde:d5 Ouml:d6 Phi:3a6 Pi:3a0 Prime:2033 Psi:3a8 Rho:3a1
  Scaron:160 Sigma:3a3 THORN:de Tau:3a4 Theta:398 Uacute:da Ucirc:db Ugrave:d9 Upsilon:3a5
  Uuml:dc Xi:39e Yacute:dd Yuml:178 Zeta:396 aacute:e1 acirc:e2 acute:b4 aelig:e6
  agrave:e0 alefsym:2135 alpha:3b1 amp:26 and:2227 ang:2220 aring:e5 asymp:2248 atilde:e3
  auml:e4 bdquo:201e beta:3b2 brvbar:a6 bull:2022 cap:2229 ccedil:e7 cedil:b8 cent:a2
  chi:3c7 circ:2c6 clubs:2663 cong:2245 copy:a9 crarr:21b5 cup:222a curren:a4 dArr:21d3
  dagger:2020 darr:2193 deg:b0 delta:3b4 diams:2666 divide:f7 eacute:e9 ecirc:ea egrave:e8
  empty:2205 emsp:2003 ensp:2002 epsilon:3b5 equiv:2261 eta:3b7 eth:f0 euml:eb euro:20ac
  exist:2203 fnof:192 forall:2200 frac12:bd frac14:bc frac34:be frasl:2044 gamma:3b3
  ge:2265 gt:3e hArr:21d4 harr:2194 hearts:2665 hellip:2026 iacute:ed icirc:ee iexcl:a1
  igrave:ec image:2111 infin:221e int:222b iota:3b9 iquest:bf isin:2208 iuml:ef kappa:3ba
  lArr:21d0 lambda:3bb lang:2329 laquo:ab larr:2190 lceil:2308 ldquo:201c le:2264
  lfloor:230a lowast:2217 loz:25ca lrm:200e lsaquo:2039 lsquo:2018 lt:3c macr:af
  mdash:2014 micro:b5 middot:b7 minus:2212 mu:3bc nabla:2207 nbsp:a0 ndash:2013 ne:2260
  ni:220b not:ac notin:2209 nsub:2284 ntilde:f1 nu:3bd oacute:f3 ocirc:f4 oelig:153
  ograve:f2 oline:203e omega:3c9 omicron:3bf oplus:2295 or:2228 ordf:aa ordm:ba oslash:f8
  otilde:f5 otimes:2297 ouml:f6 para:b6 part:2202 permil:2030 perp:22a5 phi:3c6 pi:3c0
  piv:3d6 plusmn:b1 pound:a3 prime:2032 prod:220f prop:221d psi:3c8 quot:22 rArr:21d2
  radic:221a rang:232a raquo:bb rarr:2192 rceil:2309 rdquo:201d real:211c reg:ae
  rfloor:230b rho:3c1 rlm:200f rsaquo:203a rsquo:2019 sbquo:201a scaron:161 sdot:22c5
  sect:a7 shy:ad sigma:3c3 sigmaf:3c2 sim:223c spades:2660 sub:2282 sube:2286 sum:2211
  sup:2283 sup1:b9 sup2:b2 sup3:b3 supe:2287 szlig:df tau:3c4 there4:2234 theta:3b8
  thetasym:3d1 thinsp:2009 thorn:fe tilde:2dc times:d7 trade:2122 uArr:21d1 uacute:fa
  uarr:2191 ucirc:fb ugrave:f9 uml:a8 upsih:3d2 upsilon:3c5 uuml:fc weierp:2118 xi:3be
  yacute:fd yen:a5 yuml:ff zeta:3b6 zwj:200d zwnj:200c`
    .split(/\s+/u)
    .map((entry) => {
      const [name = "", code = ""] = entry.split(":");
      return [name, String.fromCodePoint(Number.parseInt(code, 16))] as const;
    }),
);

/** Any character run up to `;` after `&#` (decimal) or `&#x` (lowercase x only, hex). */
const numericEntity = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/u;

/**
 * text::decode_entities(): htmlescape::decode_html, which rejects the whole string on any
 * unknown, malformed or unterminated `&` escape, then non-breaking spaces become spaces.
 */
function decodeEntities(text: string) {
  if (!text.includes("&")) return text;
  let out = "";
  let start = 0;
  for (let amp = text.indexOf("&"); amp !== -1; amp = text.indexOf("&", start)) {
    const end = text.indexOf(";", amp + 1);
    if (end === -1) return text;
    const name = text.slice(amp + 1, end);
    let decoded: string | undefined;
    const numeric = numericEntity.exec(name);
    if (numeric) {
      const code = Number.parseInt(numeric[1] ?? numeric[2] ?? "", numeric[1] ? 16 : 10);
      // u32::from_str_radix + char::from_u32
      if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff))
        decoded = String.fromCodePoint(code);
    } else if (!name.startsWith("#")) {
      decoded = namedEntities.get(name);
    }
    if (decoded === undefined) return text;
    out += text.slice(start, amp) + decoded;
    start = end + 1;
  }
  return (out + text.slice(start)).replaceAll(" ", " ");
}

// Sanity check --------------------------------------------------------------------------

/** storage.sanity_check_info(), which refuses to count while any row is still usn -1. */
function sanityCheckInfo(db: Database): SanityCounts {
  const tables = [
    "cards",
    "notes",
    "revlog",
    "graves",
    "decks",
    "deck_config",
    "tags",
    "notetypes",
  ];
  for (const table of tables)
    if (db.rows(`select null from ${table} where usn = -1 limit 1`).length)
      throw new Error(`table had usn=-1: ${table}`);
  const count = (table: string) => Number(db.rows(`select count() from ${table}`)[0]?.[0]);
  return [
    [0, 0, 0],
    count("cards"),
    count("notes"),
    count("revlog"),
    count("graves"),
    count("notetypes"),
    count("decks"),
    count("deck_config"),
  ];
}

/** Due counts and graves are no longer compared. */
const comparable = ([, cards, notes, revlog, , models, decks, deckConfig]: SanityCounts) =>
  [[0, 0, 0], cards, notes, revlog, 0, models, decks, deckConfig] as const;

/** server_sanity_check(). */
export function sanityCheck(db: Database, client: SanityCounts) {
  let server: SanityCounts;
  try {
    server = sanityCheckInfo(db);
  } catch {
    return { status: "bad" as const, c: client, s: null };
  }
  const c = comparable(client);
  const s = comparable(server);
  const same = JSON.stringify(c) === JSON.stringify(s);
  return { status: same ? ("ok" as const) : ("bad" as const), c, s };
}
