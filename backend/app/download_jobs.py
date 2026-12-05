"""مدیریت دانلودهای موازی در پس‌زمینه برای مانواها."""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from app.projects import ProjectManager

log = logging.getLogger(__name__)


@dataclass
class DownloadJob:
    job_id: str
    project_name: str
    project_id: Optional[str] = None
    mode: str = "missing"
    status: str = "running"  # "running" | "completed" | "cancelled" | "failed"
    cancel_requested: bool = False
    created_at: str = ""
    chapter_title: str = ""
    image_current: int = 0
    image_total: int = 0
    chapters_done: int = 0
    chapters_total: int = 0
    detail: str = "در حال آماده‌سازی دانلود…"
    error: str = ""
    result: Optional[Dict[str, Any]] = None
    progress: Dict[str, Any] = field(default_factory=dict)
    task: Optional[asyncio.Task] = None

    def to_dict(self) -> Dict[str, Any]:
        fraction = 0.0
        if self.status == "completed":
            fraction = 1.0
        elif self.chapters_total > 0:
            sub = (self.image_current / self.image_total) if self.image_total > 0 else 0.0
            fraction = min(1.0, (self.chapters_done + sub) / self.chapters_total)
        elif self.image_total > 0:
            fraction = min(1.0, self.image_current / self.image_total)

        return {
            "jobId": self.job_id,
            "type": "download",
            "projectId": self.project_id,
            "projectName": self.project_name,
            "mode": self.mode,
            "status": self.status,
            "queued": False,
            "running": self.status == "running",
            "cancelRequested": self.cancel_requested,
            "createdAt": self.created_at,
            "chapterTitle": self.chapter_title,
            "imageCurrent": self.image_current,
            "imageTotal": self.image_total,
            "chaptersDone": self.chapters_done,
            "chaptersTotal": self.chapters_total,
            "fraction": round(fraction, 4),
            "detail": self.detail,
            "error": self.error,
            "progress": dict(self.progress),
        }


class DownloadJobManager:
    """اجرای موازی جاب‌های دانلود چپتر بدون مسدود کردن رابط کاربری."""

    def __init__(self) -> None:
        self._jobs: List[DownloadJob] = []

    def _find_job(self, job_id: str) -> Optional[DownloadJob]:
        for job in self._jobs:
            if job.job_id == job_id:
                return job
        return None

    def list_jobs(self) -> List[Dict[str, Any]]:
        return [j.to_dict() for j in reversed(self._jobs)]

    def get_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        job = self._find_job(job_id)
        return job.to_dict() if job else None

    def latest_status(self) -> Dict[str, Any]:
        running_jobs = [j for j in self._jobs if j.status == "running"]
        if running_jobs:
            latest = running_jobs[-1]
            return {
                "running": True,
                "status": "downloading",
                "cancel_requested": latest.cancel_requested,
                "progress": dict(latest.progress),
                "jobId": latest.job_id,
            }
        return {
            "running": False,
            "status": "idle",
            "cancel_requested": False,
            "progress": {},
        }

    def cancel_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        job = self._find_job(job_id)
        if job is None:
            return None
        if job.status == "running":
            job.cancel_requested = True
            job.detail = "در حال لغو دانلود…"
        return job.to_dict()

    def cancel_all_running(self) -> None:
        for job in self._jobs:
            if job.status == "running":
                job.cancel_requested = True
                job.detail = "در حال لغو دانلود…"

    def dismiss_job(self, job_id: str) -> bool:
        job = self._find_job(job_id)
        if job is None or job.status == "running":
            return False
        self._jobs = [j for j in self._jobs if j.job_id != job_id]
        return True

    def start(
        self,
        *,
        series_name: str,
        proj_path: Path,
        mode: str,
        range_from: float,
        range_to: float,
        project_id: Optional[str] = None,
        pm_factory: Callable[[], ProjectManager] = ProjectManager,
    ) -> Dict[str, Any]:
        job = DownloadJob(
            job_id=f"dl-{uuid.uuid4().hex[:10]}",
            project_name=series_name.strip(),
            project_id=project_id,
            mode=mode,
            status="running",
            created_at=datetime.now(timezone.utc).isoformat(),
            detail=f"شروع دانلود برای «{series_name.strip()}»…",
        )
        self._jobs.append(job)
        job.task = asyncio.create_task(
            self._run_download(
                job=job,
                proj_path=proj_path,
                mode=mode,
                range_from=range_from,
                range_to=range_to,
                pm_factory=pm_factory,
            )
        )
        return job.to_dict()

    async def _run_download(
        self,
        *,
        job: DownloadJob,
        proj_path: Path,
        mode: str,
        range_from: float,
        range_to: float,
        pm_factory: Callable[[], ProjectManager],
    ) -> None:
        from app.crawler import MangaCrawler

        crawler = MangaCrawler(proj_path)

        def report(info: Dict[str, Any]) -> None:
            job.progress = dict(info)
            title = str(info.get("chapterTitle") or info.get("chapter") or "").strip()
            if title:
                job.chapter_title = title
            job.image_current = int(info.get("imageCurrent") or 0)
            job.image_total = int(info.get("imageTotal") or 0)
            if info.get("chaptersDone") is not None:
                job.chapters_done = int(info.get("chaptersDone") or 0)
            if info.get("chaptersTotal") is not None:
                job.chapters_total = int(info.get("chaptersTotal") or 0)
            if title and job.image_total > 0:
                job.detail = f"{title}: عکس {job.image_current} از {job.image_total}"
            elif title:
                job.detail = f"در حال دریافت {title}…"

        def check_cancel() -> bool:
            return bool(job.cancel_requested)

        try:
            result = await asyncio.to_thread(
                crawler.download_chapters,
                mode=mode,
                range_from=range_from,
                range_to=range_to,
                on_progress=report,
                cancel_check=check_cancel,
            )
            job.result = result
            # همگام‌سازی خودکار چپترهای پروژه پس از اتمام دانلود
            pm = pm_factory()
            target_pid = job.project_id
            if not target_pid:
                for p in pm.list_projects():
                    if str(p.get("name") or "").strip() == job.project_name:
                        target_pid = p.get("id")
                        job.project_id = target_pid
                        break
            if target_pid:
                try:
                    await asyncio.to_thread(pm.sync_project_folders, target_pid)
                except Exception:
                    log.exception("Auto-sync after download failed for project %s", target_pid)

            if job.cancel_requested:
                job.status = "cancelled"
                job.detail = "دانلود با درخواست کاربر متوقف شد."
            else:
                job.status = "completed"
                raw_dl = (result or {}).get("downloaded") if isinstance(result, dict) else 0
                dl_count = (
                    len(raw_dl)
                    if isinstance(raw_dl, (list, tuple, set, dict))
                    else int(raw_dl or 0)
                )
                job.detail = (
                    f"دانلود کامل شد ({dl_count} چپتر)"
                    if dl_count > 0
                    else "دانلود با موفقیت کامل شد ✓"
                )
        except Exception as exc:
            log.exception("Background download failed for %s", job.project_name)
            job.status = "failed"
            job.error = str(exc) or "خطا در دانلود چپترها"
            job.detail = f"خطا: {job.error}"


download_manager = DownloadJobManager()
