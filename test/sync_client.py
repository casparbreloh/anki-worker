# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["anki==26.11"]
# ///

import os
import sys
import time
from contextlib import contextmanager
from pathlib import Path

from anki.collection import Collection
from anki.sync_pb2 import FullUploadOrDownloadRequest
from anki.sync_pb2 import SyncCollectionResponse as Sync

phase, url, directory = sys.argv[1:]
root = Path(directory)
secret = os.environ["ANKI_SECRET"]


@contextmanager
def device(name):
    folder = root / name
    folder.mkdir(exist_ok=True)
    col = Collection(str(folder / "collection.anki2"))
    try:
        yield col, col.sync_login("anki", secret, url)
    finally:
        col.close()


def full(col, auth, *, upload):
    col.close_for_full_sync()
    try:
        col._backend.full_upload_or_download(
            FullUploadOrDownloadRequest(auth=auth, upload=upload)
        )
    finally:
        col.reopen(after_full_sync=True)


def sync(col, auth):
    result = col.sync_collection(auth, False)
    assert result.required == Sync.NO_CHANGES, result


def sync_media(col, auth):
    col.sync_media(auth)
    deadline = time.monotonic() + 30
    while col.media_sync_status().active:
        if time.monotonic() >= deadline:
            raise TimeoutError("native media sync did not finish")
        time.sleep(0.02)


def add(col, front, back, deck=1):
    note = col.new_note(col.models.by_name("Basic"))
    note["Front"], note["Back"] = front, back
    col.add_note(note, deck)
    return note


def edited_note(col):
    notes = col.find_notes("front:Capital")
    assert len(notes) == 1
    return col.get_note(notes[0])


if phase == "seed":
    with device("a") as (a, auth):
        add(a, "Capital", "Berlin")
        a.media.write_data("map.png", b"sample media")
        assert a.sync_collection(auth, False).required in (
            Sync.FULL_SYNC,
            Sync.FULL_UPLOAD,
        )
        full(a, auth, upload=True)
        sync_media(a, auth)
    with device("b") as (b, auth):
        assert b.sync_collection(auth, False).required in (
            Sync.FULL_SYNC,
            Sync.FULL_DOWNLOAD,
        )
        full(b, auth, upload=False)
        sync_media(b, auth)
        assert edited_note(b)["Back"] == "Berlin"
        assert (Path(b.media.dir()) / "map.png").read_bytes() == b"sample media"
    print("Initial collection and media transfer passed.")

elif phase == "sync":
    with device("a") as (a, aa), device("b") as (b, ba):
        note = edited_note(a)
        note["Back"] = "Berlin, Germany"
        note.tags = ["places"]
        a.update_note(note)
        deck_id = a.decks.id("Language::German")
        for i in range(260):
            add(
                a,
                f"Wort {i}",
                "x" * (3 * 1024 * 1024) if i == 1 else f"Meaning {i}",
                deck_id,
            )
        card = edited_note(b).cards()[0]
        card.start_timer()
        b.sched.answerCard(card, 3)
        sync(a, aa)
        sync(b, ba)
        sync(a, aa)
        for col in (a, b):
            assert len(col.find_notes('deck:"Language::German"')) == 260
            note = edited_note(col)
            assert note["Back"] == "Berlin, Germany" and "places" in note.tags
            assert note.cards()[0].reps == 1
            assert (
                col.db.scalar("select count(*) from revlog where cid=?", card.id) == 1
            )
        b.remove_notes(b.find_notes('"front:Wort 17"'))
        b.media.trash_files(["map.png"])
        sync(b, ba)
        sync_media(b, ba)
        sync(a, aa)
        sync_media(a, aa)
        assert len(a.find_notes('deck:"Language::German"')) == 259
        assert not (Path(a.media.dir()) / "map.png").exists()
        model = a.models.copy(a.models.by_name("Basic"), add=False)
        model["name"] = "Vocabulary"
        model["css"] += "\n.card { color: teal; }"
        model["tmpls"][0]["qfmt"] = "<b>{{Front}}</b>"
        a.models.add(model)
        vocab = a.new_note(model)
        vocab["Front"], vocab["Back"] = "Apfel", "apple"
        a.add_note(vocab, deck_id)
        config = a.decks.get_config(1)
        config["new"]["perDay"] = 37
        a.decks.update_config(config)
        a.set_config("testDictionary", {"language": "de", "markup": True})
        sync(a, aa)
        sync(b, ba)
        source = a.models.by_name("Vocabulary")
        received = b.models.by_name("Vocabulary")
        assert received["tmpls"][0]["qfmt"] == "<b>{{Front}}</b>"
        for key in ("flds", "tmpls"):
            assert [field["id"] for field in source[key]] == [
                field["id"] for field in received[key]
            ]
        assert b.decks.get_config(1)["new"]["perDay"] == 37
        assert b.get_config("testDictionary") == {"language": "de", "markup": True}
        (root / "note-id").write_text(str(edited_note(b).id))

    print(
        "Incremental changes, reviews, multiple chunks, deck, tags and deletions passed."
    )

elif phase == "restore":
    with device("fresh") as (col, auth):
        full(col, auth, upload=False)
        sync_media(col, auth)
        assert len(col.find_notes("")) == 261
        assert col.find_notes("note:Vocabulary front:Apfel")
        assert col.get_config("testDictionary")["language"] == "de"
        note = edited_note(col)
        assert note["Back"] == "Berlin, Germany" and note.cards()[0].reps == 1
        assert col.db.scalar("select count(*) from revlog") == 1
        assert not (Path(col.media.dir()) / "map.png").exists()
        sync(col, auth)
        message, healthy = col.fix_integrity()
        assert healthy, message
    print("Fresh restore and native Check Database passed after restart.")
else:
    raise ValueError(phase)
