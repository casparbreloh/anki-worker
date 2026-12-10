import { Schema } from "effect";
import { defineTool } from "./tool.ts";

/** Anki restores a suspended or buried card's queue from its type and due date. */
export function restoredQueue(type: number, due: number) {
  if (type === 1 || type === 3) return due > 1_000_000_000 ? 1 : 3;
  return type === 2 ? 2 : 0;
}

export const updateCards = defineTool({
  description:
    "Flag, unflag, suspend or resume cards by ID from find_notes. Set flag to 0 to clear it. Preserves review history and due dates.",
  parameters: Schema.Struct({
    cardIds: Schema.Array(Schema.Int).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    suspended: Schema.optionalKey(Schema.Boolean),
    flag: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 }))),
  }),
  write: true,
  run(db, { cardIds, suspended, flag }) {
    if (suspended === undefined && flag === undefined)
      throw new Error("Provide suspended or flag.");
    let changed = 0;
    for (const id of new Set(cardIds)) {
      const row = db.rows("SELECT queue, type, due, flags FROM cards WHERE id=?", [id])[0];
      if (!row) throw new Error(`Card ${id} does not exist.`);
      const oldQueue = Number(row[0]);
      const oldFlags = Number(row[3]);
      let queue = oldQueue;
      if (suspended === true) queue = -1;
      if (suspended === false && queue === -1)
        queue = restoredQueue(Number(row[1]), Number(row[2]));
      const flags = flag === undefined ? oldFlags : (oldFlags & ~7) | flag;
      if (queue === oldQueue && flags === oldFlags) continue;
      db.run("UPDATE cards SET queue=?, flags=?, mod=?, usn=(SELECT usn FROM col) WHERE id=?", [
        queue,
        flags,
        Math.floor(Date.now() / 1000),
        id,
      ]);
      changed++;
    }
    return { changed };
  },
});
