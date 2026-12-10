import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { checkOAuth } from "./oauth.mjs";

const directory = await mkdtemp(join(tmpdir(), "anki-worker-"));
const secret = randomBytes(32).toString("hex");
const mcpSecret = randomBytes(32).toString("hex");
async function start(storagePath) {
  const name = "anki-worker";
  const modules = {
    "worker.mjs": { type: "esm", contents: await readFile("dist/worker.mjs", "utf8") },
  };
  for (const file of await readdir("dist")) {
    if (file.endsWith(".wasm"))
      modules[file] = { type: "wasm", contents: await readFile(join("dist", file)) };
  }
  const worker = new Miniflare({
    host: "127.0.0.1",
    handleStructuredLogs: ({ message }) => console.error(message),
    resourcePersistencePath: storagePath,
    workers: [
      {
        config: {
          name,
          compatibilityDate: "2026-09-25",
          compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
          manifest: {
            mainModule: "worker.mjs",
            modulesRoot: process.cwd(),
            modules,
          },
          exports: { Collection: { type: "durable-object", storage: "sqlite" } },
          env: {
            COLLECTION: { type: "durable-object", worker: name, exportName: "Collection" },
            OAUTH_KV: { type: "kv", id: "anki-test-oauth" },
            MEDIA: { type: "r2", name: "anki-test-media" },
            ANKI_SECRET: { type: "text", value: secret },
            MCP_SECRET: { type: "text", value: mcpSecret },
          },
        },
      },
    ],
  });
  return worker;
}
async function run(command, args, env) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...env } });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(command + " exited " + code)),
    );
  });
}

async function withWorker(storagePath, action) {
  const worker = await start(storagePath);
  try {
    await action((await worker.ready).href);
  } finally {
    await worker.dispose();
  }
}

const key = createHash("sha256")
  .update("anki-sync\0" + secret)
  .digest("hex");
async function checkInterruptedSync(url) {
  function post(method, payload, session = "interrupted") {
    return fetch(new URL("sync/" + method, url), {
      method: "POST",
      headers: { "anki-sync": JSON.stringify({ v: 11, k: key, s: session }) },
      body: zstdCompressSync(
        typeof payload === "string" || payload instanceof Uint8Array
          ? payload
          : JSON.stringify(payload),
      ),
    });
  }
  const rejected = await post("upload", "damaged database");
  assert.equal(rejected.status, 200);
  assert.match(zstdDecompressSync(await rejected.bytes()).toString(), /corrupt/);
  const oversized = await post("upload", Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.equal(oversized.status, 413);
  const started = await post("start", { minUsn: 0, lnewer: false });
  assert.equal(started.status, 200);
  const note = Number(await readFile(join(directory, "note-id"), "utf8"));
  const staged = await post("applyGraves", { chunk: { cards: [], notes: [note], decks: [] } });
  assert.equal(staged.status, 200);
}
beforeAll(() => run("vp", ["build"]));
afterAll(() => rm(directory, { recursive: true, force: true }));

const binary = process.env.ANKI_TEST_BINARY;
test.skipIf(!binary)("upstream sync tests", async () => {
  const list = execFileSync(binary, ["--list"], { encoding: "utf8" });
  const cases = Array.from(
    list.matchAll(/^(sync::(?:collection|media)::tests::\w+): test$/gm),
    (m) => m[1],
  );
  if (cases.length === 0) throw new Error("Binary contains no Anki sync tests");
  const failures = [];
  for (const name of cases) {
    try {
      await withWorker(join(directory, name.replaceAll("::", "-")), (url) =>
        run(binary, ["--exact", name], {
          TEST_ENDPOINT: url,
          TEST_AUTH: `anki:${secret}:${key}`,
        }),
      );
    } catch {
      failures.push(name);
    }
  }
  if (failures.length) throw new Error("Upstream tests failed: " + failures.join(", "));
});

test("OAuth and MCP", () =>
  withWorker(join(directory, "mcp"), (url) =>
    checkOAuth(url, mcpSecret, secret, (token) =>
      run("uv", ["run", "--script", "test/mcp_client.py", url, directory], {
        ANKI_SECRET: secret,
        MCP_SECRET: mcpSecret,
        OAUTH_ACCESS_TOKEN: token,
      }),
    ),
  ));

test("native sync", async () => {
  for (const phase of ["seed", "sync", "restore"]) {
    await withWorker(join(directory, "workerd"), async (url) => {
      if (phase === "restore") {
        const response = await fetch(new URL("sync/finish", url), {
          method: "POST",
          headers: { "anki-sync": JSON.stringify({ v: 11, k: key, s: "interrupted" }) },
          body: zstdCompressSync("{}"),
        });
        assert.equal(response.status, 409);
      }
      await run("uv", ["run", "--script", "test/sync_client.py", phase, url, directory], {
        ANKI_SECRET: secret,
      });
      if (phase === "sync") await checkInterruptedSync(url);
    });
  }
});
