# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["anki==26.11", "requests>=2.32,<3"]
# ///
"""Exercise a disposable collection through Anki's actual Rust HTTP client."""
import os
import sys
from pathlib import Path

import requests
from anki.collection import Collection
from anki.errors import BackendError
from anki.sync_pb2 import FullUploadOrDownloadRequest, SyncCollectionResponse

phase, url, directory = sys.argv[1:]
secret = os.environ["ANKI_SECRET"]
filename = "upload" if phase == "review" else phase
col = Collection(str(Path(directory) / (filename + ".anki2")))

def transfer(auth, upload):
    col.close_for_full_sync()
    try:
        col._backend.full_upload_or_download(FullUploadOrDownloadRequest(auth=auth, upload=upload))
    finally:
        col.reopen(after_full_sync=True)

def rpc(method, params, request_id):
    response = requests.post(url + "mcp", headers={
        "Authorization": "Bearer " + secret,
        "Accept": "application/json, text/event-stream",
    }, json={"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}, timeout=15)
    response.raise_for_status()
    reply = response.json()
    assert "error" not in reply, reply
    return reply["result"]

try:
    if phase == "upload":
        note = col.new_note(col.models.by_name("Basic"))
        note["Front"], note["Back"] = "Already on the phone", "Before the agent edit"
        col.add_note(note, 1)
    auth = col.sync_login("anki", secret, url)
    status = col.sync_collection(auth, False)
    if phase == "upload":
        assert status.required in (SyncCollectionResponse.FULL_SYNC, SyncCollectionResponse.FULL_UPLOAD), status
        transfer(auth, True)
        assert requests.post(url + "mcp", timeout=5).status_code == 401
        rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "anki-poc", "version": "1"}}, 1)
        assert "add_basic_note" in [tool["name"] for tool in rpc("tools/list", {}, 2)["tools"]]
        result = rpc("tools/call", {"name": "add_basic_note", "arguments": {
            "front": "What does HTTP 201 mean?", "back": "Created",
        }}, 3)
        assert not result.get("isError"), result
        print("Native upload and MCP tool call passed.")
    else:
        assert status.required in (SyncCollectionResponse.FULL_SYNC, SyncCollectionResponse.FULL_DOWNLOAD), status
        if phase == "review":
            try:
                transfer(auth, True)
            except BackendError as error:
                assert "Upload refused" in str(error), error
            else:
                raise AssertionError("Server accepted a stale upload")
        transfer(auth, False)
        ids = col.find_notes("HTTP")
        assert len(ids) == 1
        note = col.get_note(ids[0])
        assert note["Back"] == "Created"
        cards = note.cards()
        assert len(cards) == 1 and cards[0].did == 1
        assert len(col.find_notes("Already")) == 1
        assert col.sync_collection(auth, False).required == SyncCollectionResponse.NO_CHANGES
        if phase == "review":
            assert cards[0].queue == 0
            cards[0].start_timer()
            col.sched.answerCard(cards[0], 3)
            assert cards[0].reps == 1
            transfer(auth, True)
            print("Original client downloaded the agent's card and uploaded its review.")
        else:
            assert cards[0].reps == 1
            assert col.db.scalar("select count(*) from revlog where cid=?", cards[0].id) == 1
            print("Fresh client recovered both notes, the scheduling change and exactly one review.")
finally:
    col.close()
