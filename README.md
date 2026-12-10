# anki-worker

An Anki backend on Cloudflare Workers with a remote MCP endpoint. This proof of concept supports one disposable, text-only collection and one agent tool, `add_basic_note(front, back)`.

## Run the proof

Install Vite+ and uv, then run these commands from the checkout.

```sh
vp install --frozen-lockfile
vp exec effect-tsgo vp check --deny-warnings
vp run poc
```

The test starts Cloudflare's local workerd runtime on loopback and uses Anki 26.11's Rust sync client through its Python package. It uploads a seeded collection, creates a card through MCP, restarts workerd, and checks that the original client can download and review the card. A stale upload must fail. A fresh client downloads the reviewed collection after a second restart and checks its review log. All profiles, secrets, and Worker storage in the test are temporary.

## Scope

- Collection sync uses Anki protocol v11 with Zstandard compression and full schema-18 SQLite transfers. The uncompressed snapshot limit is 512 KiB. Media and incremental sync are unimplemented.
- Seed the test collection with one stock English Basic note. The MCP tool writes a two-field Basic note and one new card to the Default deck. A SQLite-backed Durable Object stores the snapshot. SQLite Wasm opens the native file to edit it.
- Downloads carry a revision in the collection config. Each accepted write rotates the revision. Replacing an existing snapshot requires the latest downloaded revision, so stale uploads fail. Use disposable profiles: full downloads replace the local collection. Everyday use with offline edits needs incremental sync.
- The local proof exercises native client compatibility. On-device behavior and hosted free-tier CPU usage still need measurement.

## Deploy a test instance

With an authenticated Alchemy Cloudflare profile, set a persistent random `ANKI_SECRET` (for example in the ignored `.env`). Keep the local Alchemy state for subsequent deployments.

```sh
vp run deploy
```

Use the printed base URL as the Anki custom sync server. Log in as `anki` with `ANKI_SECRET` as the password and disable media sync. Connect the agent to `/mcp` over Streamable HTTP with `Authorization: Bearer <ANKI_SECRET>`. Incremental sync returns an error. For this prototype use explicit full uploads and downloads.
