// Collection catalog plus conservative deck, preset and note type edits, following Anki
// 26.11 rslib (decks/addupdate.rs, deckconfig/update.rs, notetype/mod.rs). Stored config
// blobs are patched field by field, so values this worker does not model survive. An edit
// that upstream would follow with card generation, rescheduling or a schema change is
// rejected instead.
import { BinaryReader } from "@bufbuild/protobuf/wire";
import { Schema } from "effect";
import { blob, fixDeckConfig, nativeDeckName } from "./changes.ts";
import { clozeFieldNames, parseTemplate, type Node as TemplateNode } from "./notes.ts";
import * as P from "./proto.ts";
import type { Database, SqlValue } from "./snapshot.ts";
import { defineTool } from "./tool.ts";

const nowSecs = () => Math.floor(Date.now() / 1000);
const colUsn = (db: Database) => Number(db.rows("select usn from col")[0]?.[0]);
const count = (db: Database, sql: string, params: SqlValue[]) =>
  Number(db.rows(sql, params)[0]?.[0] ?? 0);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Protobuf patching -------------------------------------------------------------------

type Patch = Record<string, unknown>;

/**
 * Re-encodes only the fields named in `changes`. Every other field, including ones this
 * worker does not know, is copied through byte for byte. A message-typed field takes a
 * nested patch. Its occurrences are merged as protobuf does.
 */
function patch(spec: P.Message, bytes: Uint8Array, changes: Patch): Uint8Array {
  const fields = spec.fields.filter((field) => field.name in changes);
  const byNo = new Map(fields.map((field) => [field.no, field]));
  const parts: Uint8Array[] = [];
  const slot = new Map<number, number>();
  const nested = new Map<number, Uint8Array[]>();
  const reader = new BinaryReader(bytes);
  while (reader.pos < reader.len) {
    const start = reader.pos;
    const [no, wire] = reader.tag();
    reader.skip(wire, no);
    const raw = bytes.subarray(start, reader.pos);
    const field = byNo.get(no);
    if (!field) {
      parts.push(raw);
      continue;
    }
    if (!slot.has(no)) slot.set(no, parts.push(new Uint8Array()) - 1);
    if (typeof field.type !== "string") {
      const inner = new BinaryReader(raw);
      inner.tag();
      nested.set(no, [...(nested.get(no) ?? []), inner.bytes()]);
    }
  }
  for (const field of fields) {
    const value = changes[field.name];
    const encoded =
      typeof field.type === "string"
        ? P.encode({ fields: [field] }, { [field.name]: value })
        : P.encode(
            { fields: [{ ...field, type: "bytes", optional: true }] },
            { [field.name]: patch(field.type, concat(nested.get(field.no) ?? []), value as Patch) },
          );
    const at = slot.get(field.no);
    if (at === undefined) parts.push(encoded);
    else parts[at] = encoded;
  }
  return concat(parts);
}

function concat(parts: readonly Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// Decks ---------------------------------------------------------------------------------

interface Deck {
  id: number;
  name: string;
  kind: Uint8Array;
  normal: P.Decoded | undefined;
}

const deckColumns = "select id, name, kind from decks";
const human = (native: string) => native.replaceAll("\x1f", "::");

function deckFromRow([id, name, kind]: SqlValue[]): Deck {
  const bytes = blob(kind);
  const decoded = P.decode(P.DeckKind, bytes);
  return { id: Number(id), name: String(name), kind: bytes, normal: decoded.normal as P.Decoded };
}

const deckWhere = (db: Database, where: string, value: SqlValue) => {
  const row = db.rows(`${deckColumns} where ${where} = ?`, [value])[0];
  return row && deckFromRow(row);
};

function summarizeDeck(db: Database, deck: Deck) {
  const cardCount = count(db, "select count() from cards where did = ?", [deck.id]);
  const base = { id: deck.id, name: human(deck.name), cardCount };
  if (!deck.normal) return { ...base, filtered: true as const };
  const description = String(deck.normal.description);
  return { ...base, presetId: Number(deck.normal.configId), ...(description && { description }) };
}

/** NativeDeckName::from_human_name(), refusing components it would rename to "blank". */
function deckName(name: string) {
  if (name.split("::").some((part) => nativeDeckName(part) === "blank" && !part.includes("blank")))
    throw new Error("Deck names cannot have blank '::' components.");
  const native = nativeDeckName(name);
  // first_existing_parent() refuses to walk more than 11 levels.
  if (native.split("\x1f").length > 11) throw new Error("Decks nest at most 11 levels deep.");
  return native;
}

const parentName = (native: string) => {
  const at = native.lastIndexOf("\x1f");
  return at === -1 ? undefined : native.slice(0, at);
};

/** match_or_create_parents(): reuse the stored spelling of the closest existing parent. */
function matchParent(db: Database, native: string) {
  for (let parent = parentName(native); parent !== undefined; parent = parentName(parent)) {
    const found = deckWhere(db, "name", parent);
    if (!found) continue;
    if (!found.normal)
      throw new Error(`"${human(found.name)}" is a filtered deck; it cannot have subdecks.`);
    return found.name + native.slice(parent.length);
  }
  return native;
}

function insertDeck(
  db: Database,
  name: string,
  presetId: number,
  description: string,
  usn: number,
) {
  const id = Number(
    db.rows(
      "select case when ?1 in (select id from decks) then (select max(id) + 1 from decks) else ?1 end",
      [Date.now()],
    )[0]![0],
  );
  // Deck::new_normal().
  const common = P.encode(P.DeckCommon, { studyCollapsed: true, browserCollapsed: true });
  const kind = P.encode(P.DeckKind, { normal: { configId: presetId, description } });
  db.run("insert into decks (id, name, mtime_secs, usn, common, kind) values (?, ?, ?, ?, ?, ?)", [
    id,
    name,
    nowSecs(),
    usn,
    common,
    kind,
  ]);
  return id;
}

/** create_missing_parents(). */
function createMissingParents(db: Database, native: string, usn: number) {
  for (let parent = parentName(native); parent !== undefined; parent = parentName(parent))
    if (!deckWhere(db, "name", parent)) insertDeck(db, parent, 1, "", usn);
}

// Presets -------------------------------------------------------------------------------

const presetSettings = [
  "newPerDay",
  "reviewsPerDay",
  "newPerDayMinimum",
  "buryNew",
  "buryReviews",
  "buryInterdayLearning",
] as const;

function loadPreset(db: Database, id: number) {
  const row = db.rows("select name, config from deck_config where id = ?", [id])[0];
  if (!row) throw new Error(`Deck preset ${id} does not exist.`);
  const bytes = blob(row[1]);
  return { id, name: String(row[0]), bytes, config: P.decode(P.DeckConfigInner, bytes) };
}

function summarizePreset(db: Database, id: number, name: string, bytes: Uint8Array) {
  const config = P.decode(P.DeckConfigInner, bytes);
  fixDeckConfig(config);
  const deckCount = db
    .rows("select kind from decks")
    .filter(
      ([kind]) => Number((P.decode(P.DeckKind, blob(kind)).normal as P.Decoded)?.configId) === id,
    ).length;
  return {
    id,
    name,
    ...Object.fromEntries(presetSettings.map((key) => [key, config[key]])),
    deckCount,
  };
}

/** What update_deck_configs() compares before it re-sorts, adjusts steps or recomputes FSRS state. */
function schedulingInputs(config: P.Decoded, deckRetention: unknown) {
  const params = [config.fsrsParams6, config.fsrsParams5, config.fsrsParams4] as number[][];
  return {
    "new card insert order": config.newCardInsertOrder,
    "learning steps": config.learnSteps,
    "relearning steps": config.relearnSteps,
    "FSRS parameters": params.find((p) => p.length) ?? [],
    "desired retention": deckRetention ?? config.desiredRetention,
  };
}

function assertPresetSwitchKeepsSchedule(db: Database, deck: Deck, presetId: number) {
  const cards = count(db, "select count() from cards where did = ?1 or odid = ?1", [deck.id]);
  if (!cards) return;
  const retention = deck.normal!.desiredRetention;
  const before = schedulingInputs(loadPreset(db, Number(deck.normal!.configId)).config, retention);
  const after = schedulingInputs(loadPreset(db, presetId).config, retention);
  const differs = Object.keys(before).filter(
    (key) => !same(before[key as keyof typeof before], after[key as keyof typeof after]),
  );
  if (differs.length)
    throw new Error(
      `Moving deck "${human(deck.name)}" to preset ${presetId} would reschedule its ${cards} card(s) because the ${differs.join(", ")} differ. Change presets in Anki instead.`,
    );
}

// Note types ----------------------------------------------------------------------------

/** notetype/mod.rs SPECIAL_FIELDS. */
const specialFields = new Set([
  "FrontSide",
  "Card",
  "CardFlag",
  "Deck",
  "Subdeck",
  "Tags",
  "Type",
  "CardID",
]);
const isClozeConditional = (key: string) =>
  /^c\+?\d+$/u.test(key) && Number(key.slice(1)) <= 0xffff_ffff;

/** find_field_references(…, cloze_only = false, with_conditionals = true). */
function fieldRefs(nodes: readonly TemplateNode[], out = new Set<string>()) {
  for (const node of nodes) {
    if (node.type === "replacement") out.add(node.key);
    else if (node.type !== "text") {
      if (!isClozeConditional(node.key)) out.add(node.key);
      fieldRefs(node.children, out);
    }
  }
  return out;
}

/** The {{…}} structure of a template; everything card generation and requirements read. */
const directives = (nodes: readonly TemplateNode[]): unknown[] =>
  nodes.flatMap((node): unknown[] =>
    node.type === "text"
      ? []
      : node.type === "replacement"
        ? [node]
        : [{ ...node, children: directives(node.children) }],
  );

interface Template {
  ord: number;
  name: string;
  bytes: Uint8Array;
  front: string;
  back: string;
}

function loadNoteType(db: Database, id: number) {
  const row = db.rows("select name, config from notetypes where id = ?", [id])[0];
  if (!row) throw new Error(`Note type ${id} does not exist.`);
  const bytes = blob(row[1]);
  const config = P.decode(P.NotetypeConfig, bytes);
  const templates: Template[] = db
    .rows("select ord, name, config from templates where ntid = ? order by ord", [id])
    .map(([ord, name, tconfig]) => {
      const t = blob(tconfig);
      const decoded = P.decode(P.TemplateConfig, t);
      return {
        ord: Number(ord),
        name: String(name),
        bytes: t,
        front: String(decoded.qFormat),
        back: String(decoded.aFormat),
      };
    });
  return {
    id,
    name: String(row[0]),
    bytes,
    cloze: config.kind === 1,
    css: String(config.css),
    fields: db
      .rows("select name from fields where ntid = ? order by ord", [id])
      .map(([n]) => String(n)),
    templates,
  };
}
type NoteType = ReturnType<typeof loadNoteType>;

/** check_templates(): fronts unique, every side parses, known fields only, cloze present. */
function checkTemplates(nt: NoteType) {
  const fronts = new Map<string, number>();
  nt.templates.forEach((t, index) => {
    const label = `Note type "${nt.name}" card ${index + 1} ("${t.name}")`;
    const earlier = fronts.get(t.front);
    if (earlier !== undefined && !/\{\{\s*Card\s*\}\}/u.test(t.front))
      throw new Error(`${label} has the same front template as card ${earlier + 1}.`);
    fronts.set(t.front, index);
    const front = parseTemplate(t.front);
    const back = parseTemplate(t.back);
    if (!front || !back)
      throw new Error(`${label} has an unclosed or mismatched {{#…}}/{{/…}} section.`);
    const frontRefs = fieldRefs(front);
    if (!frontRefs.size) throw new Error(`${label}'s front must use at least one field.`);
    const unknown = [...fieldRefs(back, frontRefs)].find(
      (name) => name && !specialFields.has(name) && !nt.fields.includes(name),
    );
    if (unknown !== undefined) throw new Error(`${label} uses unknown field "${unknown}".`);
    if (nt.cloze && index === 0 && (!clozeFieldNames(front).size || !clozeFieldNames(back).size))
      throw new Error(`${label} needs a {{cloze:Field}} on both its front and back.`);
  });
}

function summarizeNoteType(db: Database, nt: NoteType, withTemplates: boolean) {
  return {
    id: nt.id,
    name: nt.name,
    kind: nt.cloze ? ("cloze" as const) : ("standard" as const),
    fields: nt.fields,
    noteCount: count(db, "select count() from notes where mid = ?", [nt.id]),
    templates: nt.templates.map((t) => ({
      ord: t.ord,
      name: t.name,
      ...(withTemplates && { front: t.front, back: t.back }),
    })),
    ...(withTemplates && { css: nt.css }),
  };
}

// Tools ---------------------------------------------------------------------------------

const Id = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Limit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9999 }));

const getCollection = defineTool({
  description:
    "List the collection's decks, deck presets, note types (fields, card templates, CSS) and tags, with ids for the other tools.",
  parameters: Schema.Struct({
    includeTemplates: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Include template HTML and CSS (default false)." }),
    ),
  }),
  write: false,
  run(db, { includeTemplates = false }) {
    return {
      decks: db
        .rows(`${deckColumns} order by name`)
        .map((row) => summarizeDeck(db, deckFromRow(row))),
      deckPresets: db
        .rows("select id, name, config from deck_config order by name")
        .map(([id, name, config]) => summarizePreset(db, Number(id), String(name), blob(config))),
      noteTypes: db
        .rows("select id from notetypes order by name")
        .map(([id]) => summarizeNoteType(db, loadNoteType(db, Number(id)), includeTemplates)),
      tags: db.rows("select tag from tags order by tag").map(([tag]) => String(tag)),
    };
  },
});

const saveDeck = defineTool({
  description:
    "Create a deck (missing parents of 'Parent::Child' names are created too), or change an existing normal deck's name, preset or description. Pass id to rename; without id, an existing deck with that name is updated. Renaming moves subdecks along. Cards and review history are kept; moving a deck with cards to a preset with different steps, insert order, FSRS parameters or desired retention is refused because Anki would reschedule it.",
  parameters: Schema.Struct({
    id: Schema.optionalKey(Id.annotate({ description: "Existing deck to update." })),
    name: Schema.optionalKey(
      Schema.String.annotate({ description: "Full deck name, '::' between levels." }),
    ),
    presetId: Schema.optionalKey(Id.annotate({ description: "Deck preset to use." })),
    description: Schema.optionalKey(Schema.String.annotate({ description: "Deck description." })),
  }),
  write: true,
  run(db, { id, name, presetId, description }) {
    if (id === undefined && name === undefined) throw new Error("Provide id or name.");
    if (presetId !== undefined) loadPreset(db, presetId);
    const native = name === undefined ? undefined : deckName(name);
    const usn = colUsn(db);
    const deck = id === undefined ? deckWhere(db, "name", native!) : deckWhere(db, "id", id);
    if (id !== undefined && !deck) throw new Error(`Deck ${id} does not exist.`);

    if (!deck) {
      const final = matchParent(db, native!);
      if (presetId === undefined) loadPreset(db, 1);
      createMissingParents(db, final, usn);
      const created = insertDeck(db, final, presetId ?? 1, description ?? "", usn);
      return {
        created: true,
        changed: true,
        deck: summarizeDeck(db, deckWhere(db, "id", created)!),
      };
    }
    if (!deck.normal) throw new Error(`"${human(deck.name)}" is a filtered deck; edit it in Anki.`);

    const normal: Patch = {};
    if (presetId !== undefined && presetId !== Number(deck.normal.configId)) {
      assertPresetSwitchKeepsSchedule(db, deck, presetId);
      normal.configId = presetId;
    }
    if (description !== undefined && description !== deck.normal.description)
      normal.description = description;
    const rename = native !== undefined && id !== undefined && native !== deck.name;
    const target = rename ? matchParent(db, native) : deck.name;
    if (!rename && !Object.keys(normal).length)
      return { created: false, changed: false, deck: summarizeDeck(db, deck) };

    if (rename) {
      const clash = deckWhere(db, "name", target);
      if (clash && clash.id !== deck.id)
        throw new Error(`Deck "${human(clash.name)}" (id ${clash.id}) already exists.`);
      // rename_child_decks(): every subdeck keeps its suffix under the new name.
      const children = db.rows(`${deckColumns} where name >= ? and name < ? order by name`, [
        `${deck.name}\x1f`,
        `${deck.name}\x20`,
      ]);
      for (const [childId, childName] of children) {
        const renamed = target + String(childName).slice(deck.name.length);
        const taken = deckWhere(db, "name", renamed);
        if (taken && taken.id !== childId && !children.some(([cid]) => cid === taken.id))
          throw new Error(`Subdeck "${human(renamed)}" (id ${taken.id}) already exists.`);
        db.run("update decks set name = ?, mtime_secs = ?, usn = ? where id = ?", [
          renamed,
          nowSecs(),
          usn,
          childId!,
        ]);
      }
    }
    const kind = Object.keys(normal).length ? patch(P.DeckKind, deck.kind, { normal }) : deck.kind;
    db.run("update decks set name = ?, mtime_secs = ?, usn = ?, kind = ? where id = ?", [
      target,
      nowSecs(),
      usn,
      kind,
      deck.id,
    ]);
    // The old name may have been an ancestor of the new one (A -> A::B).
    if (rename) createMissingParents(db, target, usn);
    return {
      created: false,
      changed: true,
      deck: summarizeDeck(db, deckWhere(db, "id", deck.id)!),
    };
  },
});

const updateDeckPreset = defineTool({
  description:
    "Rename a deck preset or change its daily limits and sibling burying. Other settings (steps, FSRS, ordering) are left untouched.",
  parameters: Schema.Struct({
    id: Id.annotate({ description: "Deck preset to update." }),
    name: Schema.optionalKey(Schema.String),
    newPerDay: Schema.optionalKey(Limit.annotate({ description: "New cards per day." })),
    reviewsPerDay: Schema.optionalKey(Limit.annotate({ description: "Reviews per day." })),
    newPerDayMinimum: Schema.optionalKey(
      Limit.annotate({ description: "New cards shown even when the review limit is reached." }),
    ),
    buryNew: Schema.optionalKey(Schema.Boolean),
    buryReviews: Schema.optionalKey(Schema.Boolean),
    buryInterdayLearning: Schema.optionalKey(Schema.Boolean),
  }),
  write: true,
  run(db, { id, name, ...settings }) {
    const preset = loadPreset(db, id);
    const nextName = name === undefined ? preset.name : name.normalize("NFC").trim();
    if (!nextName) throw new Error("Preset name cannot be blank.");
    const changes: Patch = {};
    for (const key of presetSettings) {
      const value = settings[key];
      if (value !== undefined && value !== preset.config[key]) changes[key] = value;
    }
    const changed = nextName !== preset.name || Object.keys(changes).length > 0;
    const bytes = Object.keys(changes).length
      ? patch(P.DeckConfigInner, preset.bytes, changes)
      : preset.bytes;
    if (changed)
      db.run("update deck_config set name = ?, mtime_secs = ?, usn = ?, config = ? where id = ?", [
        nextName,
        nowSecs(),
        colUsn(db),
        bytes,
        id,
      ]);
    return { changed, preset: summarizePreset(db, id, nextName, bytes) };
  },
});

const updateNoteType = defineTool({
  description:
    "Change a note type's CSS or card template HTML. Back templates may use any of the note type's fields. Front template edits may change HTML and text only: the {{…}} fields, filters and sections must stay exactly as they are, because changing them would make Anki add or drop cards. Fields and card types cannot be added, removed or renamed.",
  parameters: Schema.Struct({
    id: Schema.Int.annotate({ description: "Note type to update." }),
    css: Schema.optionalKey(Schema.String.annotate({ description: "Replacement stylesheet." })),
    templates: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          ord: Schema.Int.annotate({ description: "Card template ord from get_collection." }),
          front: Schema.optionalKey(Schema.String),
          back: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  }),
  write: true,
  run(db, { id, css, templates = [] }) {
    const nt = loadNoteType(db, id);
    const edited = new Set<Template>();
    for (const edit of templates) {
      const t = nt.templates.find((candidate) => candidate.ord === edit.ord);
      if (!t) throw new Error(`Note type "${nt.name}" has no card template ${edit.ord}.`);
      if (edited.has(t)) throw new Error(`Card template ${edit.ord} is listed twice.`);
      if (edit.front !== undefined && edit.front !== t.front) {
        const before = parseTemplate(t.front);
        const after = parseTemplate(edit.front);
        if (!before || !after || !same(directives(before), directives(after)))
          throw new Error(
            `Card template ${edit.ord} ("${t.name}"): front edits must keep the same {{…}} fields, filters and sections in the same order.`,
          );
        t.front = edit.front;
        edited.add(t);
      }
      if (edit.back !== undefined && edit.back !== t.back) {
        t.back = edit.back;
        edited.add(t);
      }
    }
    const cssChanged = css !== undefined && css !== nt.css;
    if (!edited.size && !cssChanged)
      return { changed: false, noteType: summarizeNoteType(db, nt, true) };
    if (edited.size) checkTemplates(nt);

    // Fronts keep their directives, so card requirements and generated cards are unchanged;
    // template rows keep their own mtime and usn as in rslib.
    for (const t of edited)
      db.run("update templates set config = ? where ntid = ? and ord = ?", [
        patch(P.TemplateConfig, t.bytes, { qFormat: t.front, aFormat: t.back }),
        id,
        t.ord,
      ]);
    if (cssChanged) nt.css = css;
    db.run("update notetypes set mtime_secs = ?, usn = ?, config = ? where id = ?", [
      nowSecs(),
      colUsn(db),
      cssChanged ? patch(P.NotetypeConfig, nt.bytes, { css }) : nt.bytes,
      id,
    ]);
    return { changed: true, noteType: summarizeNoteType(db, nt, true) };
  },
});

export const catalogTools = {
  get_collection: getCollection,
  save_deck: saveDeck,
  update_deck_preset: updateDeckPreset,
  update_note_type: updateNoteType,
} as const;
