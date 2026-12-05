import asyncio
from pathlib import Path
from PIL import Image

from app.batch_queue import BatchQueueManager, QueueHandlers, eligible_chapters
from app.download_jobs import DownloadJobManager
from app.projects import ProjectManager


def _make_proj(tmp_path: Path, name: str, count: int = 2):
    pm = ProjectManager(data_dir=tmp_path)
    proj = pm.create_project(name=name)
    pid = proj["id"]
    ch_ids = []
    for i in range(1, count + 1):
        ch_dir = tmp_path / "raw" / name / f"ch{i}"
        ch_dir.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (60, 80), color=(255, 255, 255)).save(ch_dir / "001.png")
        ch = pm.create_chapter(
            project_id=pid,
            name=f"Chapter {i}",
            chapter_number=float(i),
            source_path=str(ch_dir),
            source_mode="folder",
        )
        ch_ids.append(ch["id"])
    return pm, pid, ch_ids


def test_global_batch_queue_runs_multiple_projects_and_stages_sequentially(tmp_path: Path):
    async def _run():
        pm, pid1, ch1 = _make_proj(tmp_path, "ManhwaA", 2)
        _, pid2, ch2 = _make_proj(tmp_path, "ManhwaB", 1)
        mgr = BatchQueueManager()
        order = []
        counter = {"n": 0}

        def read_img(p: Path):
            counter["n"] += 1
            return {"jobId": f"job-{counter['n']}", "width": 60, "height": 80}

        async def fake_ocr(job_id: str):
            order.append(f"ocr:{job_id}")
            await asyncio.sleep(0.01)
            return {"ok": True}

        async def fake_src(job_id: str):
            return {"revision": "r1", "items": [{"number": 1, "text": "Hi", "tone": ""}]}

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

        j1 = mgr.start(pid1, "extract", [ch1[0]], handlers, pm_factory=lambda: pm)
        j2 = mgr.start(pid2, "extract", [ch2[0]], handlers, pm_factory=lambda: pm)
        j3 = mgr.start(pid1, "extract", [ch1[1]], handlers, pm_factory=lambda: pm)

        assert j2["status"] == "queued"
        assert j3["status"] == "queued"

        # Cancel j3 while still queued
        cancelled = mgr.cancel_job(j3["jobId"])
        assert cancelled is not None
        assert cancelled["status"] == "cancelled"

        await mgr._worker_task

        jobs = {j["jobId"]: j for j in mgr.list_jobs()}
        assert jobs[j1["jobId"]]["status"] == "completed"
        assert jobs[j2["jobId"]]["status"] == "completed"
        assert jobs[j3["jobId"]]["status"] == "cancelled"
        assert order == ["ocr:job-1", "ocr:job-2"]

        assert mgr.dismiss_job(j3["jobId"]) is True
        assert mgr.get_job(j3["jobId"]) is None
        assert mgr.dismiss_job(j1["jobId"]) is True

    asyncio.run(_run())


def test_marked_done_hides_from_eligible_and_persists(tmp_path: Path):
    pm, pid, ch_ids = _make_proj(tmp_path, "ManhwaC", 2)
    pm.save_chapter_state(pid, ch_ids[0], {
        "markedDone": True,
        "zipDone": True,
        "cleanDone": True,
        "cleanReviewed": True,
        "renderDone": True,
        "step": 4,
    })

    summaries = {c["id"]: c for c in pm.list_chapters(pid)}
    assert summaries[ch_ids[0]].get("markedDone") is True
    assert summaries[ch_ids[0]].get("zipDone") is True

    elig = eligible_chapters(pid, lambda: pm)
    extract_ids = [c["id"] for c in elig["extract"]]
    assert ch_ids[0] not in extract_ids
    assert ch_ids[1] in extract_ids


def test_parallel_download_jobs_complete_and_sync(tmp_path: Path, monkeypatch):
    async def _run():
        pm = ProjectManager(data_dir=tmp_path)
        proj = pm.create_project(name="SeriesOne")
        pid = proj["id"]
        proj_path = pm.get_storage_path("SeriesOne")

        class FakeCrawler:
            def __init__(self, p: Path):
                self.p = p

            def download_chapters(self, mode="missing", range_from=0, range_to=1, on_progress=None, cancel_check=None):
                if on_progress:
                    on_progress({
                        "stage": "downloading",
                        "chapterTitle": "Chapter 1",
                        "imageCurrent": 1,
                        "imageTotal": 2,
                        "chaptersDone": 0,
                        "chaptersTotal": 1,
                    })
                ch_dir = self.p / "en" / "ch1"
                ch_dir.mkdir(parents=True, exist_ok=True)
                Image.new("RGB", (40, 40), color=(255, 255, 255)).save(ch_dir / "001.png")
                return {"downloaded": ["ch1"]}

        import app.crawler as crawler_mod
        monkeypatch.setattr(crawler_mod, "MangaCrawler", FakeCrawler)

        dm = DownloadJobManager()
        job = dm.start(
            series_name="SeriesOne",
            project_id=pid,
            proj_path=proj_path,
            mode="missing",
            range_from=0,
            range_to=1,
            pm_factory=lambda: pm,
        )
        assert job["status"] == "running"
        assert job["type"] == "download"

        # Wait for background download task
        active = dm._find_job(job["jobId"])
        assert active is not None and active.task is not None
        await active.task

        done = dm.get_job(job["jobId"])
        assert done is not None
        assert done["status"] == "completed"
        assert len(pm.list_chapters(pid)) == 1

    asyncio.run(_run())


def test_global_batch_queue_continues_after_job_failure(tmp_path: Path):
    async def _run():
        pm, pid, ch_ids = _make_proj(tmp_path, "ManhwaErr", 1)
        mgr = BatchQueueManager()

        def read_img(p: Path):
            return {"jobId": "job-ok", "width": 60, "height": 80}

        async def fake_ocr(job_id: str):
            return {"ok": True}

        async def fake_src(job_id: str):
            return {"revision": "r1", "items": [{"number": 1, "text": "Ok", "tone": ""}]}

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

        def broken_pm():
            raise RuntimeError("boom in pm_factory")

        # Job 1 fails inside _run_queue (pm_factory raises)
        j1 = mgr.start(pid, "extract", [ch_ids[0]], handlers, pm_factory=lambda: pm)
        # Swap pm_factory on pending item #1 to simulate crash during execution
        mgr._pending[0] = (mgr._find_job(j1["jobId"]), handlers, broken_pm)
        # Job 2 should still run and complete cleanly
        j2 = mgr.start(pid, "extract", [ch_ids[0]], handlers, pm_factory=lambda: pm)

        await mgr._worker_task

        jobs = {j["jobId"]: j for j in mgr.list_jobs()}
        assert jobs[j1["jobId"]]["status"] == "failed"
        assert "boom in pm_factory" in jobs[j1["jobId"]]["error"]
        assert jobs[j2["jobId"]]["status"] == "completed"
        assert jobs[j2["jobId"]]["completedIds"] == [ch_ids[0]]

    asyncio.run(_run())


def test_tree_rss_mb_excludes_webview2_children(monkeypatch):
    import psutil
    from types import SimpleNamespace
    from app import execution

    class FakeProc:
        def __init__(self, name: str, rss_mb: int, kids=None):
            self._name = name
            self._rss = rss_mb * 1048576
            self._kids = kids or []

        def name(self):
            return self._name

        def memory_info(self):
            return SimpleNamespace(rss=self._rss)

        def children(self, recursive=False):
            return self._kids

    fake_parent = FakeProc(
        "T4Translate.exe",
        470,
        kids=[
            FakeProc("msedgewebview2.exe", 900),
            FakeProc("python.exe", 120),
        ],
    )
    monkeypatch.setattr(psutil, "Process", lambda: fake_parent)
    assert round(execution.tree_rss_mb(), 1) == 590.0


def test_delete_chapter_keeps_jobs_referenced_by_other_chapters(tmp_path):
    pm = ProjectManager(data_dir=tmp_path)
    proj = pm.create_project("TestManhwa")
    pid = proj["id"]
    c1 = pm.create_chapter(pid, name="ch1", chapter_number=1)
    c2 = pm.create_chapter(pid, name="ch2", chapter_number=2)

    shared_job = tmp_path / "jobs" / "job_shared"
    exclusive_job = tmp_path / "jobs" / "job_only_c1"
    shared_job.mkdir(parents=True)
    exclusive_job.mkdir(parents=True)

    pm.save_chapter_state(pid, c1["id"], {"pages": [{"jobId": "job_shared"}, {"jobId": "job_only_c1"}]})
    pm.save_chapter_state(pid, c2["id"], {"pages": [{"jobId": "job_shared"}]})

    assert pm.delete_chapter(pid, c1["id"]) is True
    assert shared_job.is_dir()
    assert not exclusive_job.exists()


def test_download_job_handles_int_downloaded_and_syncs_folders(tmp_path, monkeypatch):
    from app import crawler as crawler_mod

    pm = ProjectManager(data_dir=tmp_path)
    proj = pm.create_project("TestManhwa")
    pid = proj["id"]
    proj_path = pm.get_storage_path("TestManhwa")

    class FakeCrawler:
        def __init__(self, path):
            self.path = path

        def download_chapters(self, *, mode, range_from, range_to, on_progress, cancel_check):
            ch_dir = self.path / "en" / "Chapter 12"
            ch_dir.mkdir(parents=True, exist_ok=True)
            Image.new("RGB", (20, 20), color=(255, 255, 255)).save(ch_dir / "001.png")
            on_progress({"chapterTitle": "Chapter 12", "imageCurrent": 1, "imageTotal": 1})
            return {"downloaded": 1, "skipped": 0, "chapters": 1}

    monkeypatch.setattr(crawler_mod, "MangaCrawler", FakeCrawler)

    async def _run():
        mgr = DownloadJobManager()
        job = mgr.start(
            series_name="TestManhwa",
            proj_path=proj_path,
            mode="range",
            range_from=12,
            range_to=12,
            project_id=pid,
            pm_factory=lambda: pm,
        )
        await mgr._find_job(job["jobId"]).task
        done = mgr.get_job(job["jobId"])
        assert done is not None
        assert done["status"] == "completed"
        assert "1 چپتر" in done["detail"]
        chapters = pm.list_chapters(pid)
        assert any(c.get("name") == "Chapter 12" for c in chapters)

    asyncio.run(_run())
