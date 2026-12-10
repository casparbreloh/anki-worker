import { maxPayloadBytes, reject } from "./protocol.ts";
import type { metadata } from "./snapshot.ts";

type Meta = ReturnType<typeof metadata>;
interface Manifest {
  bytes: number;
  meta: Meta;
}
const block = 128 * 1024;
const pageKey = (offset: number) => "collection/" + offset;

// Each committed database spans multiple KV values. The manifest and changed blocks
// commit in the same SQLite transaction, including during a full replacement.
export class CollectionStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  get meta() {
    return this.storage.kv.get<Manifest>("collection")?.meta;
  }

  read(): Uint8Array | undefined {
    const kv = this.storage.kv;
    const manifest = kv.get<Manifest>("collection");
    if (!manifest) return kv.get<Uint8Array>("snapshot");
    const bytes = new Uint8Array(manifest.bytes);
    for (let offset = 0; offset < bytes.length; offset += block) {
      const part = kv.get<Uint8Array>(pageKey(offset));
      if (part?.length !== Math.min(block, bytes.length - offset))
        throw new Error("Missing collection block");
      bytes.set(part, offset);
    }
    return bytes;
  }

  save(bytes: Uint8Array, meta: Meta) {
    if (bytes.length > maxPayloadBytes) throw reject(413, "Collection exceeds size limit");
    const kv = this.storage.kv;
    this.storage.transactionSync(() => {
      const previous = kv.get<Manifest>("collection");
      for (let offset = 0; offset < bytes.length; offset += block) {
        const part = bytes.subarray(offset, offset + block);
        const key = pageKey(offset);
        const prior = previous && offset < previous.bytes ? kv.get<Uint8Array>(key) : undefined;
        // Structured serialization includes a typed view’s entire backing buffer.
        if (!prior || Buffer.compare(prior, part) !== 0) kv.put(key, new Uint8Array(part));
      }
      for (
        let offset = Math.ceil(bytes.length / block) * block;
        offset < (previous?.bytes ?? 0);
        offset += block
      )
        kv.delete(pageKey(offset));
      kv.put("collection", { bytes: bytes.length, meta });
      if (!previous) {
        kv.delete("snapshot");
        kv.delete("revision");
      }
    });
  }
}
