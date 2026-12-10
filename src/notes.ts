// Note tools: add, update, delete and find notes directly in the staged schema 18
// collection, mirroring rslib 26.11 (notes/mod.rs, notetype/cardgen.rs, template.rs,
// cloze.rs, tags/register.rs). Every modified row takes the collection's current USN;
// the caller owns the transaction, `col.mod` and persistence.
import { createHash } from "node:crypto";
import { Schema } from "effect";
import { normalizeField, prepareNote, stripHtmlPreservingMediaFilenames } from "./chunks.ts";
import { normalizeTagName, registerTag } from "./changes.ts";
import * as P from "./proto.ts";
import type { Database, SqlValue } from "./snapshot.ts";
import { defineTool } from "./tool.ts";
import { compareUnicase } from "./unicase.ts";

// Small helpers ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const nowSecs = () => Math.floor(Date.now() / 1000);
const num = (value: SqlValue | undefined) => Number(value ?? 0);
const str = (value: SqlValue | undefined) =>
  typeof value === "string" ? value : value instanceof Uint8Array ? decoder.decode(value) : "";
const blob = (value: SqlValue | undefined) =>
  value instanceof Uint8Array ? value : encoder.encode(typeof value === "string" ? value : "");
const first = (db: Database, sql: string, params: SqlValue[] = []) => db.rows(sql, params)[0];
const colUsn = (db: Database) => num(first(db, "select usn from col")?.[0]);
/** Rust's str::trim: Unicode White_Space only. */
const trimUnicode = (text: string) => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const humanDeckName = (native: string) => native.split("\x1f").join("::");

// Config ----------------------------------------------------------------------------------

function getConfig(db: Database, key: string): unknown {
  const row = first(db, "select val from config where key = ?", [key]);
  if (!row) return undefined;
  try {
    return JSON.parse(str(row[0]));
  } catch {
    return undefined;
  }
}

/** set_config(): unchanged values are left alone. */
function setConfig(db: Database, key: string, value: unknown, usn: number) {
  const json = JSON.stringify(value);
  const existing = first(db, "select val from config where key = ?", [key]);
  if (existing && str(existing[0]) === json) return;
  db.run("insert or replace into config (key, usn, mtime_secs, val) values (?, ?, ?, ?)", [
    key,
    usn,
    nowSecs(),
    encoder.encode(json),
  ]);
}

/** BoolKey::NormalizeNoteText defaults to true. */
const normalizeText = (db: Database) => getConfig(db, "normalize_note_text") !== false;

/** get_and_update_next_card_position(). */
function nextCardPosition(db: Database, usn: number) {
  const stored = getConfig(db, "nextPos");
  const pos =
    typeof stored === "number" && Number.isInteger(stored) && stored >= 0 && stored <= 0xffffffff
      ? stored
      : 0;
  setConfig(db, "nextPos", (pos + 1) >>> 0, usn);
  return pos;
}

// Decks -----------------------------------------------------------------------------------

interface Deck {
  id: number;
  name: string;
  /** Deck options preset; undefined for filtered decks. */
  configId: number | undefined;
}

function deckFromRow(row: SqlValue[]): Deck {
  const kind = P.decode(P.DeckKind, blob(row[2]));
  const normal = kind.normal as P.Decoded | undefined;
  return {
    id: num(row[0]),
    name: humanDeckName(str(row[1])),
    configId: kind.filtered === undefined && normal ? Number(normal.configId) : undefined,
  };
}

function getDeck(db: Database, id: number): Deck | undefined {
  const row = first(db, "select id, name, kind from decks where id = ?", [id]);
  return row ? deckFromRow(row) : undefined;
}

const allDecks = (db: Database) =>
  db.rows("select id, name, kind from decks").map((row) => deckFromRow(row));

const deckComponents = (name: string) => name.split("::").map((part) => trimUnicode(part));
const sameName = (a: string, b: string) => compareUnicase(a, b) === 0;

function deckByName(db: Database, name: string) {
  const wanted = deckComponents(name).join("::");
  const deck = allDecks(db).find((d) => sameName(d.name, wanted));
  if (!deck) throw new Error(`Deck "${name}" does not exist. Create it in Anki first.`);
  return deck;
}

/** Deck and its subdecks, as Anki's `deck:` search matches them. */
function deckTree(db: Database, name: string) {
  const root = deckByName(db, name);
  const prefix = `${root.name}::`;
  return allDecks(db).filter(
    (d) =>
      d.id === root.id ||
      (d.name.length > prefix.length && sameName(d.name.slice(0, prefix.length), prefix)),
  );
}

/** NewCardInsertOrder of the deck's preset, falling back to the default preset like rslib. */
function insertsRandomly(db: Database, configId: number) {
  const row =
    first(db, "select config from deck_config where id = ?", [configId]) ??
    first(db, "select config from deck_config where id = 1");
  if (!row) return false;
  return Number(P.decode(P.DeckConfigInner, blob(row[0])).newCardInsertOrder) === 1;
}

// Notetypes -------------------------------------------------------------------------------

interface Template {
  ord: number;
  name: string;
  parsed: Node[] | undefined;
  targetDeckId: number;
}
interface Notetype {
  id: number;
  name: string;
  kind: number;
  originalStockKind: number;
  fields: string[];
  templates: Template[];
}

function loadNotetype(db: Database, id: number): Notetype {
  const row = first(db, "select id, name, config from notetypes where id = ?", [id]);
  if (!row) throw new Error(`Note type ${id} does not exist.`);
  return notetypeFromRow(db, row);
}

function notetypeByName(db: Database, name: string): Notetype {
  const row = first(db, "select id, name, config from notetypes where name = ?", [name]);
  if (!row) {
    const names = db.rows("select name from notetypes order by name").map(([n]) => str(n));
    throw new Error(`Note type "${name}" does not exist. Available: ${names.join(", ")}.`);
  }
  return notetypeFromRow(db, row);
}

function notetypeFromRow(db: Database, row: SqlValue[]): Notetype {
  const id = num(row[0]);
  const config = P.decode(P.NotetypeConfig, blob(row[2]));
  return {
    id,
    name: str(row[1]),
    kind: Number(config.kind),
    originalStockKind: Number(config.originalStockKind),
    fields: db
      .rows("select name from fields where ntid = ? order by ord", [id])
      .map(([name]) => str(name)),
    templates: db
      .rows("select ord, name, config from templates where ntid = ? order by ord", [id])
      .map(([ord, name, tconfig]) => {
        const t = P.decode(P.TemplateConfig, blob(tconfig));
        const target = t.targetDeckId;
        return {
          ord: num(ord),
          name: str(name),
          parsed: parseTemplate(String(t.qFormat)),
          // int64 ids beyond 2^53 cannot name a real deck row here.
          targetDeckId: typeof target === "number" ? target : 0,
        };
      }),
  };
}

const NotetypeKind = { normal: 0, cloze: 1 } as const;
const imageOcclusionStockKind = 6;

// Templates (template.rs) ----------------------------------------------------------------

/** A parsed template node; text and `<!-- -->` comments are both `text`. */
export type Node =
  | { type: "text" }
  | { type: "replacement"; key: string; filters: string[] }
  | { type: "conditional" | "negated"; key: string; children: Node[] };

type Token =
  | { type: "text" | "comment" }
  | { type: "replacement" | "open" | "negated" | "close"; value: string };

const altDirective = "{{=<% %>=}}";

function* templateTokens(template: string): Generator<Token> {
  let text = template;
  let [start, end] = ["{{", "}}"];
  if (text.trimStart().startsWith(altDirective)) {
    text = text.trimStart();
    while (text.startsWith(altDirective)) text = text.slice(altDirective.length);
    [start, end] = ["<%", "%>"];
  }
  while (text) {
    let found: { at: number; length: number; token: Token } | undefined;
    for (let i = 0; i < text.length && !found; i++) {
      if (text.startsWith(start, i)) {
        const close = text.indexOf(end, i + start.length);
        if (close !== -1)
          found = {
            at: i,
            length: close + end.length - i,
            token: classifyHandle(text.slice(i + start.length, close)),
          };
      }
      if (!found && text.startsWith("<!--", i)) {
        const close = text.indexOf("-->", i + 4);
        if (close !== -1) found = { at: i, length: close + 3 - i, token: { type: "comment" } };
      }
    }
    if (!found) {
      yield { type: "text" };
      return;
    }
    if (found.at > 0) yield { type: "text" };
    yield found.token;
    text = text.slice(found.at + found.length);
  }
}

function classifyHandle(handle: string): Token {
  const start = trimUnicode(handle.replace(/^\{+/u, ""));
  if (start.length < 2) return { type: "replacement", value: start };
  const rest = start.slice(1).replace(/^\p{White_Space}+/u, "");
  if (start.startsWith("#")) return { type: "open", value: rest };
  if (start.startsWith("/")) return { type: "close", value: rest };
  if (start.startsWith("^")) return { type: "negated", value: rest };
  return { type: "replacement", value: start };
}

class TemplateSyntaxError extends Error {}

function parseNodes(tokens: Iterator<Token>, open: string | undefined): Node[] {
  const nodes: Node[] = [];
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value;
    switch (token.type) {
      case "text":
      case "comment":
        nodes.push({ type: "text" });
        break;
      case "replacement": {
        const parts = token.value.split(":");
        const key = parts.pop() ?? "";
        nodes.push({ type: "replacement", key, filters: parts.reverse() });
        break;
      }
      case "open":
      case "negated":
        nodes.push({
          type: token.type === "open" ? "conditional" : "negated",
          key: token.value,
          children: parseNodes(tokens, token.value),
        });
        break;
      case "close":
        if (open === token.value) return nodes;
        throw new TemplateSyntaxError(`unexpected {{/${token.value}}}`);
    }
  }
  if (open !== undefined) throw new TemplateSyntaxError(`missing {{/${open}}}`);
  return nodes;
}

/** ParsedTemplate::from_text(); a template that fails to parse never generates cards. */
export function parseTemplate(text: string): Node[] | undefined {
  try {
    return parseNodes(templateTokens(text), undefined);
  } catch (error) {
    if (error instanceof TemplateSyntaxError) return undefined;
    throw error;
  }
}

/** template_is_empty(…, check_negated = true). */
function templateIsEmpty(nonempty: ReadonlySet<string>, nodes: readonly Node[]): boolean {
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        break;
      case "replacement":
        if (nonempty.has(node.key)) return false;
        break;
      case "conditional":
        if (nonempty.has(node.key) && !templateIsEmpty(nonempty, node.children)) return false;
        break;
      case "negated":
        if (!nonempty.has(node.key) && !templateIsEmpty(nonempty, node.children)) return false;
        break;
    }
  }
  return true;
}

/** Fields the first template passes through the `cloze` filter. */
export function clozeFieldNames(nodes: readonly Node[], out = new Set<string>()) {
  for (const node of nodes) {
    if (node.type === "replacement" && node.filters.includes("cloze")) out.add(node.key);
    else if (node.type === "conditional" || node.type === "negated")
      clozeFieldNames(node.children, out);
  }
  return out;
}

/** template.rs field_is_empty(). */
const fieldIsEmpty = (text: string) => /^(?:[\t\n\v\f\r ]|<\/?(?:br|div) ?\/?>)*$/iu.test(text);

const specialFields = [
  "FrontSide",
  "Card",
  "CardFlag",
  "Deck",
  "Subdeck",
  "Tags",
  "Type",
  "CardID",
];

// Clozes (cloze.rs) -----------------------------------------------------------------------

interface Cloze {
  ordinals: number[];
  children: Cloze[];
}

/** Parses `{{c1,2::` at `at`, returning the ordinals and the length consumed. */
function openCloze(text: string, at: number) {
  if (!text.startsWith("{{c", at)) return undefined;
  let i = at + 3;
  while (i < text.length && /[\d,]/u.test(text[i]!)) i++;
  const ordinals = [
    ...new Set(
      text
        .slice(at + 3, i)
        .split(",")
        .filter((s) => s !== "" && Number(s) <= 0xffff)
        .map(Number),
    ),
  ].sort((a, b) => a - b);
  if (!ordinals.length || !text.startsWith("::", i)) return undefined;
  return { ordinals, length: i + 2 - at };
}

/** tokenize() + parse_text_with_clozes(), keeping only the cloze structure. */
function parseClozes(text: string): Cloze[] {
  const output: Cloze[] = [];
  const open: Cloze[] = [];
  // MathJaxState: `}}` inside \( \) or \[ \] only closes a cloze opened in that expression.
  let mathjax: { close: string; id: number } | undefined;
  let nextId = 0;
  const regions: (number | undefined)[] = [];
  const canClose = () => mathjax === undefined || regions.at(-1) === mathjax.id;
  const consumeDelimiter = (at: number) => {
    if (!mathjax) {
      for (const [o, c] of [
        ["\\(", "\\)"],
        ["\\[", "\\]"],
      ] as const) {
        if (text.startsWith(o, at) && text.indexOf(c, at + o.length) !== -1) {
          mathjax = { close: c, id: nextId++ };
          return o.length;
        }
      }
      return undefined;
    }
    if (!text.startsWith(mathjax.close, at)) return undefined;
    const length = mathjax.close.length;
    mathjax = undefined;
    return length;
  };

  let at = 0;
  while (at < text.length) {
    const cloze = openCloze(text, at);
    if (cloze) {
      regions.push(mathjax?.id);
      if (open.length < 10) open.push({ ordinals: cloze.ordinals, children: [] });
      at += cloze.length;
    } else if (canClose() && text.startsWith("}}", at)) {
      regions.pop();
      const closed = open.pop();
      if (closed) (open.at(-1)?.children ?? output).push(closed);
      at += 2;
    } else {
      // normal_text(): advance until an open marker or a closable `}}`.
      while (at < text.length) {
        if (openCloze(text, at) || (canClose() && text.startsWith("}}", at))) break;
        at += consumeDelimiter(at) ?? (text.codePointAt(at)! > 0xffff ? 2 : 1);
      }
    }
  }
  return output;
}

function addClozeNumbers(clozes: readonly Cloze[], out: Set<number>) {
  for (const cloze of clozes) {
    for (const ordinal of cloze.ordinals) if (ordinal !== 0) out.add(ordinal);
    addClozeNumbers(cloze.children, out);
  }
}

const containsCloze = (text: string) =>
  parseClozes(text).some((cloze) => cloze.ordinals.some((o) => o !== 0));

// Tags (tags/register.rs) ----------------------------------------------------------------

const splitTags = (tags: string) => tags.split(/[ 　]/u).filter(Boolean);

/** canonify_tags(): register each tag, then dedupe and sort case-insensitively. */
function canonifyTags(db: Database, tags: readonly string[], usn: number) {
  const seen: string[] = [];
  for (const raw of tags.flatMap(splitTags)) {
    const name = registerTag(db, raw, usn);
    if (!seen.some((t) => sameName(t, name))) seen.push(name);
  }
  return seen.sort(compareUnicase);
}

const joinTags = (tags: readonly string[]) => (tags.length ? ` ${tags.join(" ")} ` : "");

// Notes -----------------------------------------------------------------------------------

/** base91_u64(): a random u64 in Anki's base-91 alphabet. */
function guid() {
  const table =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&()*+,-./:;<=>?@[]^_`{|}~";
  let n = crypto.getRandomValues(new BigUint64Array(1))[0]!;
  let out = "";
  while (n > 0n) {
    out = table[Number(n % 91n)]! + out;
    n /= 91n;
  }
  return out;
}

/** normalize_field(): strip invalid control characters, then NFC if enabled. */
const normalizeFields = (fields: readonly string[], nfc: boolean) =>
  fields.map((field) => (nfc ? normalizeField(field).normalize("NFC") : normalizeField(field)));

function fieldValues(
  notetype: Notetype,
  input: Readonly<Record<string, string>>,
  base: readonly string[],
) {
  const values = [...base];
  for (const [key, value] of Object.entries(input)) {
    let index = notetype.fields.indexOf(key);
    if (index === -1) {
      const matches = notetype.fields.flatMap((name, i) => (sameName(name, key) ? [i] : []));
      if (matches.length === 1) index = matches[0]!;
    }
    if (index === -1)
      throw new Error(
        `Note type "${notetype.name}" has no field "${key}". Its fields are: ${notetype.fields.join(", ")}.`,
      );
    values[index] = value;
  }
  return values;
}

/** note_fields_check(), refusing everything except NoteFieldsState::Normal. */
function checkFields(
  db: Database,
  notetype: Notetype,
  fields: readonly string[],
  noteId: number,
  allowDuplicate: boolean,
) {
  const clozeFields =
    notetype.kind === NotetypeKind.cloze
      ? clozeFieldNames(notetype.templates[0]?.parsed ?? [])
      : new Set<string>();
  // field_cloze_check(): the first field with a misplaced cloze decides the state.
  let hasCloze = false;
  let misplaced: string | undefined;
  for (const [i, field] of fields.entries()) {
    if (misplaced !== undefined || !containsCloze(field)) continue;
    if (notetype.kind !== NotetypeKind.cloze)
      misplaced = `Cloze deletions only work with a cloze note type; "${notetype.name}" is not one.`;
    else if (!clozeFields.has(notetype.fields[i] ?? ""))
      throw new Error(`Field "${notetype.fields[i]}" is not a cloze field; move the cloze there.`);
    else hasCloze = true;
  }
  const stripped = stripHtmlPreservingMediaFilenames(fields[0] ?? "");
  if (!trimUnicode(stripped))
    throw new Error(`The first field ("${notetype.fields[0]}") is empty.`);
  if (misplaced !== undefined) throw new Error(misplaced);
  if (notetype.kind === NotetypeKind.cloze && !hasCloze)
    throw new Error("Cloze notes need at least one cloze deletion, like {{c1::text}}.");
  if (allowDuplicate) return;
  const csum = createHash("sha1").update(stripped, "utf8").digest().readUInt32BE(0);
  const duplicate = db
    .rows("select id, flds from notes where mid = ? and csum = ?", [notetype.id, csum])
    .find(
      ([id, flds]) =>
        num(id) !== noteId &&
        stripHtmlPreservingMediaFilenames(str(flds).split("\x1f")[0] ?? "") === stripped,
    );
  if (duplicate)
    throw new Error(
      `A "${notetype.name}" note with this first field already exists (note ${num(duplicate[0])}). Set allowDuplicate to add it anyway.`,
    );
}

interface ExistingCard {
  ord: number;
  originalDeckId: number;
  positionIfNew: number | undefined;
}

/** CardGenContext::new_cards_required(…, ensure_not_empty = true). */
function cardsRequired(
  notetype: Notetype,
  fields: readonly string[],
  tags: readonly string[],
  existing: readonly ExistingCard[],
) {
  let due: number | undefined;
  const deckIds = new Set<number>();
  for (const card of existing) {
    due ??= card.positionIfNew;
    deckIds.add(card.originalDeckId);
  }
  const deckId = deckIds.size === 1 ? [...deckIds][0] : undefined;
  const existingOrds = new Set(existing.map((card) => card.ord));
  const cards: { ord: number; deckId: number | undefined }[] = [];
  let rendered = false;
  if (notetype.kind === NotetypeKind.cloze) {
    const numbers = new Set<number>();
    for (const field of fields) addClozeNumbers(parseClozes(field), numbers);
    rendered = numbers.size > 0;
    for (const ord of new Set([...numbers].map((n) => Math.min(n - 1, 499))))
      if (!existingOrds.has(ord)) cards.push({ ord, deckId });
  } else {
    const nonempty = new Set<string>();
    fields.forEach((field, i) => {
      if (!fieldIsEmpty(field) && notetype.fields[i] !== undefined)
        nonempty.add(notetype.fields[i]);
    });
    for (const special of specialFields)
      if (
        !notetype.fields.includes(special) &&
        special !== "FrontSide" &&
        (special !== "Tags" || tags.length)
      )
        nonempty.add(special);
    for (const template of notetype.templates) {
      if (!template.parsed || templateIsEmpty(nonempty, template.parsed)) continue;
      rendered = true;
      if (!existingOrds.has(template.ord))
        cards.push({
          ord: template.ord,
          deckId: template.targetDeckId > 0 ? template.targetDeckId : deckId,
        });
    }
  }
  if (!existing.length && !cards.length) cards.push({ ord: 0, deckId });
  cards.sort((a, b) => a.ord - b.ord);
  return { cards, rendered, due };
}

/** add_generated_cards(): place each card, sharing one new-card position per note. */
function addCards(
  db: Database,
  noteId: number,
  required: ReturnType<typeof cardsRequired>,
  fallbackDeckId: number | undefined,
  usn: number,
) {
  // rslib's CardGenCache: one raw position per note, and random_position() is seeded by it,
  // so every card of the note gets the same due number.
  let raw: number | undefined;
  let random: number | undefined;
  const added: { cardId: number; ord: number; deckId: number }[] = [];
  for (const card of required.cards) {
    // deck_for_adding(): the override, then the fallback, then Default; never filtered.
    const deck = [card.deckId, fallbackDeckId, 1]
      .filter((id): id is number => id !== undefined)
      .map((id) => getDeck(db, id))
      .find((d) => d?.configId !== undefined);
    if (!deck) throw new Error("The Default deck is missing or filtered; cannot place new cards.");
    let due = required.due;
    if (due === undefined) {
      raw ??= nextCardPosition(db, usn);
      due = insertsRandomly(db, deck.configId!)
        ? (random ??= 1 + Math.floor(Math.random() * (Math.max(raw, 1000) - 1)))
        : raw;
    }
    const now = Date.now();
    const id = num(
      first(
        db,
        "select case when ?1 in (select id from cards) then (select max(id) + 1 from cards) else ?1 end",
        [now],
      )?.[0],
    );
    db.run(
      "insert into cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data) values (?, ?, ?, ?, ?, ?, 0, 0, ?, 0, 0, 0, 0, 0, 0, 0, 0, '{}')",
      [id, noteId, deck.id, card.ord, nowSecs(), usn, due | 0],
    );
    added.push({ cardId: id, ord: card.ord, deckId: deck.id });
  }
  return added;
}

function existingCards(db: Database, noteId: number): ExistingCard[] {
  return db
    .rows("select ord, did, odid, type, due, odue from cards where nid = ?", [noteId])
    .map(([ord, did, odid, type, due, odue]) => {
      const position = num(odid) !== 0 ? num(odue) : num(due);
      return {
        ord: num(ord),
        originalDeckId: num(odid) !== 0 ? num(odid) : num(did),
        positionIfNew:
          num(type) === 0 && position >= 0 && position <= 0xffffffff ? position : undefined,
      };
    });
}

function templateName(notetype: Notetype, ord: number) {
  if (notetype.kind === NotetypeKind.cloze)
    return `${notetype.templates[0]?.name ?? "Cloze"} ${ord + 1}`;
  return notetype.templates.find((t) => t.ord === ord)?.name ?? `Card ${ord + 1}`;
}

function describeCards(
  db: Database,
  notetype: Notetype,
  cards: readonly { cardId: number; ord: number; deckId: number }[],
) {
  return cards.map(({ cardId, ord, deckId }) => ({
    cardId,
    template: templateName(notetype, ord),
    deck: getDeck(db, deckId)?.name ?? null,
  }));
}

function writableNotetype(notetype: Notetype) {
  if (notetype.kind !== NotetypeKind.normal && notetype.kind !== NotetypeKind.cloze)
    throw new Error(`Note type "${notetype.name}" has an unsupported kind.`);
  if (notetype.originalStockKind === imageOcclusionStockKind)
    throw new Error("Image Occlusion notes must be edited in Anki's image occlusion editor.");
  if (!notetype.fields.length || !notetype.templates.length)
    throw new Error(`Note type "${notetype.name}" has no fields or card types.`);
  return notetype;
}

// Schemas ---------------------------------------------------------------------------------

const Fields = Schema.Record(Schema.String, Schema.String).annotate({
  description: 'Field values by field name, as HTML. Example: {"Front": "…", "Back": "…"}.',
});
const Tags = Schema.Array(Schema.String);
const NoteId = Schema.Int.check(Schema.isGreaterThan(0));

// Tools -----------------------------------------------------------------------------------

const addNotes = defineTool({
  description:
    "Add notes to an existing deck. Cards are generated from the note type's templates like Anki does " +
    "(Basic variants, Cloze, and custom types). Refuses empty first fields, cloze notes without " +
    "deletions, and duplicates of an existing first field unless allowDuplicate is set. " +
    "All notes are added or none are.",
  parameters: Schema.Struct({
    notes: Schema.Array(
      Schema.Struct({
        deck: Schema.String.annotate({ description: 'Existing deck name, e.g. "Spanish::Verbs".' }),
        notetype: Schema.optionalKey(
          Schema.String.annotate({ description: 'Note type name. Defaults to "Basic".' }),
        ),
        fields: Fields,
        tags: Schema.optionalKey(Tags),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    allowDuplicate: Schema.optionalKey(Schema.Boolean),
  }),
  write: true,
  run(db, { notes, allowDuplicate = false }) {
    const usn = colUsn(db);
    const nfc = normalizeText(db);
    const results = [];
    for (const [index, input] of notes.entries()) {
      try {
        const notetype = writableNotetype(notetypeByName(db, input.notetype ?? "Basic"));
        const deck = deckByName(db, input.deck);
        if (deck.configId === undefined)
          throw new Error(`"${deck.name}" is a filtered deck; add notes to a normal deck.`);
        const fields = normalizeFields(
          fieldValues(
            notetype,
            input.fields,
            notetype.fields.map(() => ""),
          ),
          nfc,
        );
        checkFields(db, notetype, fields, 0, allowDuplicate);
        const tags = canonifyTags(db, input.tags ?? [], usn);
        const required = cardsRequired(notetype, fields, tags, []);
        if (!required.rendered)
          throw new Error(
            `No card type of "${notetype.name}" would show anything with these fields.`,
          );
        const prepared = prepareNote(db, notetype.id, fields.join("\x1f"));
        const noteId = num(
          first(
            db,
            "select case when ?1 in (select id from notes) then (select max(id) + 1 from notes) else ?1 end",
            [Date.now()],
          )?.[0],
        );
        db.run(
          "insert into notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '')",
          [
            noteId,
            guid(),
            notetype.id,
            nowSecs(),
            usn,
            joinTags(tags),
            prepared.fields,
            prepared.sortField,
            prepared.checksum,
          ],
        );
        const cards = addCards(db, noteId, required, deck.id, usn);
        setConfig(db, `_nt_${notetype.id}_lastDeck`, deck.id, usn);
        setConfig(db, `_deck_${deck.id}_lastNotetype`, notetype.id, usn);
        setConfig(db, "curModel", notetype.id, usn);
        results.push({ noteId, cards: describeCards(db, notetype, cards) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Note ${index + 1}: ${message} Nothing was added.`, { cause: error });
      }
    }
    return { added: results };
  },
});

const updateNotes = defineTool({
  description:
    "Edit existing notes by ID: replace some field values and/or change tags. Fields not given " +
    "keep their content. Review history, due dates and existing cards are untouched; cards that " +
    "newly have content are generated like Anki does, but cards that become empty are kept. " +
    "Use `tags` to replace all tags, or addTags/removeTags to adjust them. All updates apply or none do.",
  parameters: Schema.Struct({
    notes: Schema.Array(
      Schema.Struct({
        noteId: NoteId,
        fields: Schema.optionalKey(Fields),
        tags: Schema.optionalKey(Tags),
        addTags: Schema.optionalKey(Tags),
        removeTags: Schema.optionalKey(Tags),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  }),
  write: true,
  run(db, { notes }) {
    const usn = colUsn(db);
    const nfc = normalizeText(db);
    const results = [];
    for (const input of notes) {
      try {
        if (input.tags && (input.addTags || input.removeTags))
          throw new Error("Use either tags or addTags/removeTags, not both.");
        const row = first(db, "select mid, tags, flds from notes where id = ?", [input.noteId]);
        if (!row) throw new Error("This note does not exist.");
        const notetype = writableNotetype(loadNotetype(db, num(row[0])));
        const oldFields = str(row[2]).split("\x1f");
        const oldTags = splitTags(str(row[1]));
        if (oldFields.length !== Math.max(notetype.fields.length, 1))
          throw new Error(
            "The note's field count does not match its note type; run Check Database in Anki.",
          );
        const fields = input.fields
          ? normalizeFields(fieldValues(notetype, input.fields, oldFields), nfc)
          : oldFields;
        let tagInput = input.tags ?? oldTags;
        if (input.removeTags) {
          const remove = input.removeTags.flatMap(splitTags).map(normalizeTagName);
          tagInput = tagInput.filter((t) => !remove.some((r) => sameName(r, normalizeTagName(t))));
        }
        if (input.addTags) tagInput = [...tagInput, ...input.addTags];
        const fieldsChanged = fields.some((f, i) => f !== oldFields[i]);
        // Compare before registering, so an unchanged note leaves the tag list alone.
        const tagsChanged =
          input.tags !== undefined || input.addTags !== undefined || input.removeTags !== undefined
            ? joinTags(tagInput) !== joinTags(oldTags)
            : false;
        if (!fieldsChanged && !tagsChanged) {
          results.push({ noteId: input.noteId, changed: false, newCards: [] });
          continue;
        }
        if (fieldsChanged && !trimUnicode(stripHtmlPreservingMediaFilenames(fields[0] ?? "")))
          throw new Error(`The first field ("${notetype.fields[0]}") can't be emptied.`);
        const tags = canonifyTags(db, tagInput, usn);
        const prepared = prepareNote(db, notetype.id, fields.join("\x1f"));
        db.run(
          "update notes set mod = ?, usn = ?, tags = ?, flds = ?, sfld = ?, csum = ? where id = ?",
          [
            nowSecs(),
            usn,
            joinTags(tags),
            prepared.fields,
            prepared.sortField,
            prepared.checksum,
            input.noteId,
          ],
        );
        const lastDeck = getConfig(db, `_nt_${notetype.id}_lastDeck`);
        const required = cardsRequired(
          notetype,
          prepared.fields.split("\x1f"),
          tags,
          existingCards(db, input.noteId),
        );
        const cards = addCards(
          db,
          input.noteId,
          required,
          typeof lastDeck === "number" ? lastDeck : undefined,
          usn,
        );
        results.push({
          noteId: input.noteId,
          changed: true,
          newCards: describeCards(db, notetype, cards),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Note ${input.noteId}: ${message} Nothing was updated.`, { cause: error });
      }
    }
    return { updated: results };
  },
});

const deleteNotes = defineTool({
  description:
    "Permanently delete notes by ID together with all their cards, like Anki's Delete Note. " +
    "Review history is kept. Deletions sync to other devices.",
  parameters: Schema.Struct({
    noteIds: Schema.Array(NoteId).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  }),
  write: true,
  run(db, { noteIds }) {
    const usn = colUsn(db);
    const deleted: number[] = [];
    const missing: number[] = [];
    let deletedCards = 0;
    for (const noteId of new Set(noteIds)) {
      if (!first(db, "select 1 from notes where id = ?", [noteId])) {
        missing.push(noteId);
        continue;
      }
      // remove_notes_inner(): each card and then the note leave a grave for sync.
      for (const [cardId] of db.rows("select id from cards where nid = ?", [noteId])) {
        db.run("delete from cards where id = ?", [cardId!]);
        db.run("insert or ignore into graves (usn, oid, type) values (?, ?, 0)", [usn, cardId!]);
        deletedCards++;
      }
      db.run("delete from notes where id = ?", [noteId]);
      db.run("insert or ignore into graves (usn, oid, type) values (?, ?, 1)", [usn, noteId]);
      deleted.push(noteId);
    }
    return { deletedNotes: deleted, deletedCards, missing };
  },
});

const cardType = ["new", "learning", "review", "relearning"] as const;
const cardQueue: Record<number, string> = {
  [-3]: "buried",
  [-2]: "buried",
  [-1]: "suspended",
  0: "new",
  1: "learning",
  2: "review",
  3: "learning",
  4: "preview",
};
const likeEscape = (text: string) => text.replace(/[\\%_]/gu, (c) => `\\${c}`);

const findNotes = defineTool({
  description:
    "Find notes with simple structured filters (not Anki's search syntax); all given filters must " +
    "match. `text` is a substring of any field's raw HTML (case-insensitive for ASCII letters only). " +
    "`deck` includes subdecks. Each tag matches itself and its child tags. Results are ordered by " +
    "creation time and include fields, tags and cards (IDs, deck, state, due, interval). Card `due` " +
    "is a position for new cards, a day number for review cards, and a Unix time for learning cards.",
  parameters: Schema.Struct({
    text: Schema.optionalKey(Schema.String),
    deck: Schema.optionalKey(Schema.String),
    tags: Schema.optionalKey(Tags),
    notetype: Schema.optionalKey(Schema.String),
    noteIds: Schema.optionalKey(Schema.Array(NoteId).check(Schema.isMaxLength(500))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  write: false,
  run(db, input) {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (input.noteIds) {
      if (!input.noteIds.length) return { total: 0, offset: 0, notes: [] };
      where.push(`n.id in (${input.noteIds.map(() => "?").join(", ")})`);
      params.push(...input.noteIds);
    }
    if (input.notetype !== undefined) {
      where.push("n.mid = ?");
      params.push(notetypeByName(db, input.notetype).id);
    }
    if (input.deck !== undefined) {
      const ids = deckTree(db, input.deck).map((d) => d.id);
      const list = ids.map(() => "?").join(", ");
      where.push(
        `exists (select 1 from cards c where c.nid = n.id and (c.did in (${list}) or c.odid in (${list})))`,
      );
      params.push(...ids, ...ids);
    }
    for (const raw of (input.tags ?? []).flatMap(splitTags)) {
      const normalized = normalizeTagName(raw);
      const tag =
        str(first(db, "select tag from tags where tag = ?", [normalized])?.[0]) || normalized;
      where.push("(n.tags like ? escape '\\' or n.tags like ? escape '\\')");
      params.push(`% ${likeEscape(tag)} %`, `% ${likeEscape(tag)}::%`);
    }
    if (input.text) {
      where.push("n.flds like ? escape '\\'");
      params.push(`%${likeEscape(input.text)}%`);
    }
    const clause = where.length ? `where ${where.join(" and ")}` : "";
    const total = num(first(db, `select count() from notes n ${clause}`, params)?.[0]);
    const limit = input.limit ?? 50;
    const offset = input.offset ?? 0;
    const rows = db.rows(
      `select n.id, n.mid, n.mod, n.tags, n.flds from notes n ${clause} order by n.id limit ? offset ?`,
      [...params, limit, offset],
    );
    const notetypes = new Map<number, Notetype>();
    const decks = new Map(allDecks(db).map((d) => [d.id, d.name]));
    const notes = rows.map(([id, mid, mod, tags, flds]) => {
      const ntid = num(mid);
      let notetype = notetypes.get(ntid);
      if (!notetype) notetypes.set(ntid, (notetype = loadNotetype(db, ntid)));
      const values = str(flds).split("\x1f");
      const cards = db
        .rows(
          "select id, ord, did, odid, type, queue, due, ivl, factor, reps, lapses, flags from cards where nid = ? order by ord",
          [num(id)],
        )
        .map(([cid, ord, did, odid, type, queue, due, ivl, factor, reps, lapses, flags]) => ({
          cardId: num(cid),
          template: templateName(notetype, num(ord)),
          deck: decks.get(num(did)) ?? null,
          ...(num(odid) ? { homeDeck: decks.get(num(odid)) ?? null } : {}),
          type: cardType[num(type)] ?? "unknown",
          queue: cardQueue[num(queue)] ?? "unknown",
          due: num(due),
          interval: num(ivl),
          ease: num(factor) / 1000,
          reps: num(reps),
          lapses: num(lapses),
          flag: num(flags) & 7,
        }));
      return {
        noteId: num(id),
        notetype: notetype.name,
        fields: Object.fromEntries(notetype.fields.map((name, i) => [name, values[i] ?? ""])),
        tags: splitTags(str(tags)),
        modified: num(mod),
        cards,
      };
    });
    return { total, offset, notes };
  },
});

export const notesTools = {
  find_notes: findNotes,
  add_notes: addNotes,
  update_notes: updateNotes,
  delete_notes: deleteNotes,
};
