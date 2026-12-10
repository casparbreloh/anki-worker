# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["anki==26.11", "mcp==2.3.0", "zstandard"]
# ///
"""Exercise a real MCP client and a native Anki client against the same Worker."""

import asyncio
import base64
import hashlib
import json
import os
import sys
from pathlib import Path

import httpx2
import zstandard
from anki.collection import Collection
from anki.sync_pb2 import FullUploadOrDownloadRequest
from anki.sync_pb2 import SyncCollectionResponse as Sync
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

url, directory = sys.argv[1:]
endpoint = url + "mcp"
token = os.environ["MCP_SECRET"]
password = os.environ["ANKI_SECRET"]


async def call(client, name, args, *, error=False):
    reply = await client.call_tool(name, args)
    assert bool(reply.is_error) == error, (name, reply)
    if error:
        return
    return json.loads(reply.content[0].text)


async def main():
    async with httpx2.AsyncClient() as http:
        for headers in ({}, {"Authorization": f"Bearer {password}"}):
            assert (await http.post(endpoint, headers=headers)).status_code == 401
        http.headers["Authorization"] = f"bearer {token}"
        assert (
            await http.post(endpoint, headers={"Origin": "https://other.invalid"})
        ).status_code == 403
        assert (
            await http.post(endpoint, content=b" " * (1024 * 1024 + 1))
        ).status_code == 413
        async with (
            streamable_http_client(endpoint, http_client=http) as streams,
            ClientSession(*streams, read_timeout_seconds=15) as modern,
        ):
            await modern.discover()
            assert await call(modern, "find_notes", {"noteIds": []}) == {
                "total": 0,
                "offset": 0,
                "notes": [],
            }
        http.headers["Authorization"] = "Bearer " + os.environ["OAUTH_ACCESS_TOKEN"]
        async with (
            streamable_http_client(endpoint, http_client=http) as streams,
            ClientSession(*streams, read_timeout_seconds=15) as client,
        ):
            await client.initialize()
            await exercise(client, http)


async def exercise(client, http):
    required = {
        "get_collection",
        "find_notes",
        "add_notes",
        "update_notes",
        "delete_notes",
        "save_deck",
        "update_cards",
        "update_deck_preset",
        "update_note_type",
        "store_media",
    }
    listed = (await client.list_tools()).tools
    assert required == {tool.name for tool in listed}
    assert all(tool.input_schema["type"] == "object" for tool in listed)

    # New server with no prior upload: the stock catalog must be usable.
    catalog = await call(client, "get_collection", {})
    assert "Basic" in str(catalog) and "Default" in str(catalog)
    assert all("css" not in model for model in catalog["noteTypes"])
    await call(
        client,
        "add_notes",
        {
            "notes": [
                {
                    "deck": "Default",
                    "fields": {
                        "Front": "First agent note",
                        "Back": "Created before any device synced",
                    },
                }
            ]
        },
    )
    data = b"agent test media"
    attachment = {
        "filename": "mcp-audio.mp3",
        "base64": base64.b64encode(data).decode(),
    }
    await call(client, "store_media", attachment)
    await call(client, "store_media", attachment)
    await call(
        client, "store_media", {**attachment, "base64": "ZGlmZmVyZW50"}, error=True
    )
    await call(client, "store_media", {**attachment, "filename": "../bad"}, error=True)

    col = Collection(str(Path(directory) / "mcp-client.anki2"))
    try:
        auth = col.sync_login("anki", password, url)
        assert col.sync_collection(auth, False).required in (
            Sync.FULL_SYNC,
            Sync.FULL_DOWNLOAD,
        )
        col.close_for_full_sync()
        try:
            col._backend.full_upload_or_download(
                FullUploadOrDownloadRequest(auth=auth, upload=False)
            )
        finally:
            col.reopen(after_full_sync=True)
        assert len(col.find_notes('"front:First agent note"')) == 1
        note = col.new_note(col.models.by_name("Basic"))
        note["Front"], note["Back"] = "Desktop seed", "Seed answer"
        col.add_note(note, 1)
        assert col.sync_collection(auth, False).required == Sync.NO_CHANGES
        col.sync_media(auth)
        async with asyncio.timeout(30):
            while col.media_sync_status().active:
                await asyncio.sleep(0.02)
        assert (Path(col.media.dir()) / attachment["filename"]).read_bytes() == data

        def sync():
            result = col.sync_collection(auth, False)
            assert result.required == Sync.NO_CHANGES, result

        async def anki_post(method, payload):
            key = hashlib.sha256(("anki-sync\0" + password).encode()).hexdigest()
            return await http.post(
                url + "sync/" + method,
                headers={
                    "anki-sync": json.dumps({"v": 11, "k": key, "s": "interrupted"})
                },
                content=zstandard.ZstdCompressor().compress(
                    json.dumps(payload).encode()
                ),
            )

        await exercise_notes(client, col, sync, anki_post)
    finally:
        col.close()


async def exercise_notes(client, col, sync, anki_post):
    async def find(**filters):
        return (await call(client, "find_notes", filters))["notes"]

    def basic(front):
        return {
            "deck": "Default",
            "fields": {"Front": front, "Back": "[sound:mcp-audio.mp3]"},
            "tags": ["agent::sample"],
        }

    assert len(await find(text="Desktop seed")) == 1
    # A rejected batch must roll back earlier items and leave the in-flight phone sync usable.
    assert (await anki_post("start", {"minUsn": 0, "lnewer": False})).status_code == 200
    await call(
        client,
        "add_notes",
        {"notes": [basic("Rollback me"), basic("Desktop seed")]},
        error=True,
    )
    assert not await find(text="Rollback me")
    assert (await anki_post("chunk", {})).status_code == 200

    cloze = {
        "deck": "Default",
        "notetype": "Cloze",
        "fields": {"Text": "{{c1::Alpha}} {{c2::Beta}}"},
    }
    added = (await call(client, "add_notes", {"notes": [basic("Agent seed"), cloze]}))[
        "added"
    ]
    note_id = added[0]["noteId"]
    card_id = added[0]["cards"][0]["cardId"]
    assert len(added[1]["cards"]) == 2
    assert (await anki_post("finish", {})).status_code == 409
    batches = await asyncio.gather(
        *[
            call(client, "add_notes", {"notes": [basic(f"Concurrent {n}")]})
            for n in range(2)
        ]
    )
    ids = [batch["added"][0]["noteId"] for batch in batches]
    assert len(await find(noteIds=ids)) == 2
    sync()
    assert len(col.find_notes("front:Concurrent*")) == 2
    assert col.get_note(note_id)["Front"] == "Agent seed"
    assert col.get_note(note_id).tags == ["agent::sample"]
    assert len(col.get_note(added[1]["noteId"]).cards()) == 2

    card = col.get_card(card_id)
    card.start_timer()
    col.sched.answerCard(card, 3)
    sync()
    history = col.db.all("select * from revlog where cid=?", card_id)
    fields = {"Back": "edited [sound:mcp-audio.mp3]"}
    await call(
        client,
        "update_notes",
        {"notes": [{"noteId": note_id, "fields": fields, "addTags": ["verified"]}]},
    )
    await call(
        client, "update_cards", {"cardIds": [card_id], "flag": 3, "suspended": True}
    )
    synced = await find(tags=["agent"], text="Agent seed")
    assert len(synced) == 1 and synced[0]["cards"][0]["queue"] == "suspended"
    sync()
    assert col.get_note(note_id)["Back"] == fields["Back"]
    assert col.get_card(card_id).queue == -1 and col.get_card(card_id).flags & 7 == 3
    assert col.db.all("select * from revlog where cid=?", card_id) == history
    await call(client, "update_cards", {"cardIds": [card_id], "suspended": False})
    sync()
    assert col.get_card(card_id).queue >= 0
    await exercise_catalog(client, col, sync)
    await call(client, "delete_notes", {"noteIds": [note_id, added[1]["noteId"]]})
    sync()
    assert not col.find_notes("front:Agent") and not col.find_notes("note:Cloze")
    assert col.db.scalar("select count(*) from notes where id=?", note_id) == 0
    assert col.db.scalar("select count(*) from cards where nid=?", note_id) == 0
    assert col.db.all("select * from revlog where cid=?", card_id) == history
    message, healthy = col.fix_integrity()
    assert healthy, message
    print(
        "MCP tools, atomic batches, interrupted sync, reviews, media and native Check Database passed."
    )


async def exercise_catalog(client, col, sync):
    await call(client, "save_deck", {"name": "Agent::Topics", "presetId": 1})
    await call(client, "save_deck", {"name": "Agent::Topics", "presetId": 1})
    catalog = await call(client, "get_collection", {"includeTemplates": True})
    decks = {d["name"]: d for d in catalog["decks"]}
    assert "Agent" in decks and "Agent::Topics" in decks
    await call(client, "save_deck", {"id": decks["Agent"]["id"], "name": "Study"})
    await call(
        client, "update_deck_preset", {"id": 1, "newPerDay": 33, "reviewsPerDay": 123}
    )
    model = next(nt for nt in catalog["noteTypes"] if nt["name"] == "Basic")
    css = ".card {color: teal;}"
    await call(
        client,
        "update_note_type",
        {
            "id": model["id"],
            "css": css,
            "templates": [{"ord": 0, "front": "<strong>{{Front}}</strong>"}],
        },
    )
    sync()
    assert col.decks.by_name("Study::Topics")["id"] == decks["Agent::Topics"]["id"]
    preset = col.decks.get_config(1)
    assert (preset["new"]["perDay"], preset["rev"]["perDay"]) == (33, 123)
    # ModelManager.get() caches Python dictionaries across background sync.
    model = json.loads(col._backend.get_notetype_legacy(model["id"]))
    assert (
        model["css"] == css
        and model["tmpls"][0]["qfmt"] == "<strong>{{Front}}</strong>"
    )


if __name__ == "__main__":
    asyncio.run(main())
