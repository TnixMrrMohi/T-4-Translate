import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.batch_queue import BatchQueueManager, QueueHandlers, eligible_chapters
from app.projects import ProjectManager


def _make_project(tmp_path: Path) -> tuple[ProjectManager, str, list[str]]:
    pm = ProjectManager(data_dir=tmp_path)
    proj = pm.create_project("Test Manga")
    pid = proj["id"]
    ch_ids = []
    for num in (1, 2, 3):
        img_dir = tmp_path / f"src_{num}"
        img_dir.mkdir(parents=True, exist_ok=True)
        (img_dir / "001.png").write_bytes(b"fake")
        ch = pm.create_chapter(
            project_id=pid,
            name=f"چپتر {num}",
            chapter_number=num,
            source_path=str(img_dir),
            source_mode="external",
        )
        ch_ids.append(ch["id"])
    return pm, pid, ch_ids


def test_batch_queue_extract_persists_per_chapter_and_updates_eligibility(tmp_path: Path):
    asyncio.run(_run_extract_test(tmp_path))


async def _run_extract_test(tmp_path: Path):
    pm, pid, ch_ids = _make_project(tmp_path)
    mgr = BatchQueueManager()

    # Initially all 3 chapters are eligible for extract, none for clean/render.
    elig0 = eligible_chapters(pid, lambda: pm)
    extract_ids0 = [c["id"] for c in elig0["extract"]]
    assert all(cid in extract_ids0 for cid in ch_ids)
    assert elig0["clean"] == []
    assert elig0["render"] == []

    counter = {"n": 0}

    def read_img(p: Path):
        counter["n"] += 1
        return {"jobId": f"job-{counter['n']}", "width": 800, "height": 1200}

    async def fake_ocr(job_id: str):
        return {"ok": True}

    async def fake_src(job_id: str):
        return {
            "revision": f"rev-{job_id}",
            "items": [{"number": 1, "text": "Hello", "tone": ""}],
        }

    async def noop(*args, **kwargs):
        return {"ok": True}

    handlers = QueueHandlers(
        read_image_from_path=read_img,
        slice_job=lambda jid: {"sliced": False, "slices": []},
        run_ocr=fake_ocr,
        translation_source=fake_src,
        save_translations=noop,
        run_clean=noop,
        run_render=noop,
    )

    mgr.start(pid, "extract", ch_ids[:2], handlers, pm_factory=lambda: pm)
    state = mgr._queues[pid]
    assert state.task is not None
    await state.task

    status = mgr.get_status(pid, pm_factory=lambda: pm)
    assert status["running"] is False
    assert status["completedIds"] == ch_ids[:2]
    assert status["failed"] == []

    # Completed chapters are saved on disk and no longer appear in extract.
    ch1 = pm.get_chapter(pid, ch_ids[0])
    assert ch1 is not None
    assert len(ch1["pages"]) == 1
    assert "Hello" in ch1["combined"]

    elig1 = status["eligible"]
    extract_ids1 = [c["id"] for c in elig1["extract"]]
    assert ch_ids[0] not in extract_ids1
    assert ch_ids[1] not in extract_ids1
    assert ch_ids[2] in extract_ids1

    # Once translated text is saved on ch1, ch1 becomes eligible for clean.
    pm.save_chapter_state(pid, ch_ids[0], {"translated": "=== 001 | 001.png ===\n[1] سلام"})
    elig2 = eligible_chapters(pid, lambda: pm)
    assert [c["id"] for c in elig2["clean"]] == [ch_ids[0]]


def test_batch_queue_cancel_preserves_completed_chapters(tmp_path: Path):
    asyncio.run(_run_cancel_test(tmp_path))


async def _run_cancel_test(tmp_path: Path):
    pm, pid, ch_ids = _make_project(tmp_path)
    mgr = BatchQueueManager()
    counter = {"n": 0}

    def read_img(p: Path):
        counter["n"] += 1
        return {"jobId": f"job-{counter['n']}", "width": 800, "height": 1200}

    async def fake_ocr(job_id: str):
        if counter["n"] >= 2:
            mgr.cancel(pid)
        await asyncio.sleep(0)

    async def fake_src(job_id: str):
        return {"sourceRevision": "r1", "text": "[1] Hi", "noText": False}

    async def noop(*args, **kwargs):
        return {"ok": True}

    handlers = QueueHandlers(
        read_image_from_path=read_img,
        slice_job=lambda jid: {"sliced": False, "slices": []},
        run_ocr=fake_ocr,
        translation_source=fake_src,
        save_translations=noop,
        run_clean=noop,
        run_render=noop,
    )

    mgr.start(pid, "extract", ch_ids, handlers, pm_factory=lambda: pm)
    await mgr._queues[pid].task

    status = mgr.get_status(pid, pm_factory=lambda: pm)
    assert status["running"] is False
    # Chapter 1 finished and was saved before chapter 2 triggered cancel.
    assert status["completedIds"] == [ch_ids[0]]
    assert len(pm.get_chapter(pid, ch_ids[0])["pages"]) == 1
    assert pm.get_chapter(pid, ch_ids[2]).get("pages", []) == []
