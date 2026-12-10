import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";

const directory = await mkdtemp(join(tmpdir(), "anki-worker-"));
const secret = randomBytes(32).toString("hex");
async function start() {
  const name = "anki-worker";
  const worker = new Miniflare({
    host: "127.0.0.1",
    handleStructuredLogs: ({ message }) => console.error(message),
    resourcePersistencePath: directory,
    workers: [
      {
        config: {
          name,
          compatibilityDate: "2026-09-25",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.mjs",
            modulesRoot: process.cwd(),
            modules: {
              "worker.mjs": { type: "esm", contents: await readFile("dist/worker.mjs", "utf8") },
              "sqlite.wasm": { type: "wasm", contents: await readFile("dist/sqlite.wasm") },
            },
          },
          exports: { Collection: { type: "durable-object", storage: "sqlite" } },
          env: {
            COLLECTION: { type: "durable-object", worker: name, exportName: "Collection" },
            ANKI_SECRET: { type: "text", value: secret },
          },
        },
      },
    ],
  });
  return worker;
}
try {
  for (const phase of ["upload", "review", "restore"]) {
    const worker = await start();
    try {
      const url = await worker.ready;
      await new Promise((resolve, reject) => {
        const child = spawn(
          "uv",
          ["run", "--script", "test/client.py", phase, url.href, directory],
          {
            stdio: "inherit",
            env: { ...process.env, ANKI_SECRET: secret },
          },
        );
        child.once("error", reject);
        child.once("exit", (code) =>
          code === 0 ? resolve() : reject(new Error("Native client exited " + code)),
        );
      });
    } finally {
      await worker.dispose();
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
