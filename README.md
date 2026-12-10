# anki-worker

A single-user Anki sync server for Cloudflare Workers. Sync edits, reviews, decks, note types, settings, and media between clients. The production Worker is named `anki`.

## Deploy and connect

Install Vite+, authenticate Alchemy with your Cloudflare account, and enable R2. Set `ANKI_SECRET` to a persistent random password in your environment or the ignored `.env` file. Keep the local `.alchemy` state for subsequent deployments.

```sh
vp install --frozen-lockfile
vp run deploy
```

In AnkiMobile or AnkiDroid, set the custom sync server to the printed HTTPS base URL, including its trailing slash. Sign in as `anki` with `ANKI_SECRET` and leave media sync enabled. For your first sync, back up your collection and upload from the device that has your cards. Other devices can then download. [Anki client setup](https://docs.ankiweb.net/manual/sync-server#client-setup)

## Storage and compatibility

One SQLite-backed Durable Object owns the collection and media index. A normal sync stages edits in SQLite Wasm and atomically saves the changed database blocks at finish. An interrupted sync can be retried from the previous commit. A full upload replaces the collection. R2 holds media files.

The server targets Anki 26.11, collection protocol v11, and schema 18. The maximum uncompressed collection is **16 MiB**, excluding media. Media uploads allow 12 MiB per file and 16 MiB per batch. SQLite opens the full collection in Worker memory. Local tests establish protocol compatibility. Hosted CPU consumption and individual mobile app releases need separate verification.

## Verify

```sh
vp exec effect-tsgo vp check --deny-warnings
vp run test:sync
```

The integration test needs uv. It runs the official Anki client against local workerd with temporary profiles and storage. It exercises full sync, incremental sync, reviews, multiple chunks, deletions, custom templates, deck settings, media, and recovery after restarting the Worker.

To also run Anki's upstream collection and media HTTP tests, build the Rust library test executable from the Anki 26.11 source and set `ANKI_TEST_BINARY` to its absolute path before running the same command. Each upstream case gets a fresh server.

The sync implementation includes adaptations of code by Anki Software, LLC and contributors, distributed under AGPL-3.0-or-later. The empty collection was generated with Anki 26.11. [Upstream source](https://github.com/ankitects/anki/tree/26.11/rslib/src/sync) · [License](LICENSE)
