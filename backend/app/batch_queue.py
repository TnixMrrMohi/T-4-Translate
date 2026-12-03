"""صف اجرای ترتیبی و پایدار عملیات‌های گروهی روی چند چپتر (مرحلهٔ ۴، ۶، ۷)."""

from __future__ import annotations

import asyncio
import logging
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional

from app.projects import ProjectManager

log = logging.getLogger(__name__)

_PERSIAN_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_HEADER_RE = re.compile(r"^\\*===\s*([0-9۰-۹٠-٩]+)(?:\s*\|\s*.*?)?\s*===\s*$")


def _to_en_digits(text: str) -> str:
    return text.translate(_PERSIAN_DIGITS)


def split_batch_text(text: str) -> Dict[int, str]:
    """متن ترجمه‌شده را بر اساس تیتر صفحه‌ها (=== 001 | name ===) برش می‌زند."""
    buckets: Dict[int, List[str]] = {}
    current: Optional[int] = None
    for line in (text or "").splitlines():
        m = _HEADER_RE.match(line.strip())
        if m:
            current = int(_to_en_digits(m.group(1)))
            buckets[current] = []
        elif current is not None:
            buckets[current].append(line)
    if not buckets and (text or "").strip():
        buckets[1] = [(text or "").strip()]
    return {page: "\n".join(lines).strip() for page, lines in buckets.items()}


def is_plain_page(page: Dict[str, Any]) -> bool:
    return bool(
        not page.get("manualCleaned")
        and (page.get("noText") or not str(page.get("text") or "").strip())
    )


def format_source_items(items: List[Dict[str, Any]]) -> str:
    """قالب‌بندی خطوط استخراج‌شده دقیقاً همسان با فرانت‌اند ([1] (لحن: ...) متن)."""
    lines = []
    for item in items or []:
        num = item.get("number")
        tone = str(item.get("tone") or "").strip()
        text = str(item.get("text") or "")
        tone_part = f" (لحن: {tone})" if tone else ""
        lines.append(f"[{num}]{tone_part} {text}")
    return "\n".join(lines)


def build_batch_text(pages: List[Dict[str, Any]]) -> str:
    parts = []
    for p in pages:
        if is_plain_page(p):
            continue
        num = str(int(p.get("page", 1))).zfill(3)
        parts.append(f"=== {num} | {p.get('name', '')} ===\n{p.get('text', '')}\n")
    return "\n".join(parts)


@dataclass
class QueueHandlers:
    """وابستگی‌های اجراییِ تزریق‌شده از main.py (برای سادگی تست و دوری از import حلقوی)."""

    read_image_from_path: Callable[[Path], Dict[str, Any]]
    slice_job: Callable[[str], Dict[str, Any]]
    run_ocr: Callable[[str], Awaitable[Any]]
    translation_source: Callable[[str], Awaitable[Dict[str, Any]]]
    save_translations: Callable[[str, str, str, str], Awaitable[Any]]
    run_clean: Callable[[str], Awaitable[Any]]
    run_render: Callable[[str], Awaitable[Any]]


@dataclass
class QueueState:
    project_id: str
    stage: str = "extract"  # "extract" | "clean" | "render"
    job_id: str = ""
    project_name: str = ""
    status: str = "idle"  # "idle" | "queued" | "running" | "completed" | "cancelled" | "failed"
    running: bool = False
    cancel_requested: bool = False
    created_at: str = ""
    chapter_ids: List[str] = field(default_factory=list)
    completed_ids: List[str] = field(default_factory=list)
    failed: List[Dict[str, str]] = field(default_factory=list)
    current_chapter_id: Optional[str] = None
    current_chapter_name: str = ""
    page_done: int = 0
    page_total: int = 0
    detail: str = ""
    error: str = ""
    task: Optional[asyncio.Task] = None

    def to_dict(self) -> Dict[str, Any]:
        total = len(self.chapter_ids)
        done_count = len(self.completed_ids) + len(self.failed)
        fraction = 0.0
        if total > 0:
            sub = (self.page_done / self.page_total) if self.page_total > 0 else 0.0
            fraction = min(1.0, (done_count + (sub if self.running else 0.0)) / total)
        return {
            "jobId": self.job_id,
            "type": "batch",
            "projectId": self.project_id,
            "projectName": self.project_name,
            "stage": self.stage,
            "status": self.status,
            "queued": self.status == "queued",
            "running": self.running,
            "cancelRequested": self.cancel_requested,
            "createdAt": self.created_at,
            "total": total,
            "completedIds": list(self.completed_ids),
            "failed": list(self.failed),
            "currentChapterId": self.current_chapter_id,
            "currentChapterName": self.current_chapter_name,
            "pageDone": self.page_done,
            "pageTotal": self.page_total,
            "fraction": round(fraction, 4),
            "detail": self.detail,
            "error": self.error,
        }


def eligible_chapters(
    project_id: str,
    pm_factory: Callable[[], ProjectManager] = ProjectManager,
) -> Dict[str, List[Dict[str, Any]]]:
    """فهرست چپترهای واجد شرایط برای هر مرحلهٔ صف (استخراج، پاک‌سازی، درج)."""
    pm = pm_factory()
    summaries = pm.list_chapters(project_id)
    extract_list: List[Dict[str, Any]] = []
    clean_list: List[Dict[str, Any]] = []
    render_list: List[Dict[str, Any]] = []
    export_list: List[Dict[str, Any]] = []

    for summary in summaries:
        cid = summary.get("id")
        if not cid:
            continue
        ch = pm.get_chapter(project_id, cid) or summary
        if ch.get("markedDone") or summary.get("markedDone"):
            continue
        pages = ch.get("pages") or []
        has_extracted = len(pages) > 0
        has_translated = bool(str(ch.get("translated") or "").strip())
        step = int(ch.get("step") or 1)
        all_pages_done = has_extracted and all(p.get("state") == "done" for p in pages)
        clean_done = bool(ch["cleanDone"]) if ch.get("cleanDone") is not None else (step >= 3 and all_pages_done)
        render_done = bool(ch["renderDone"]) if ch.get("renderDone") is not None else (step >= 4 and all_pages_done)
        zip_done = bool(ch.get("zipDone"))

        item = {
            "id": cid,
            "name": ch.get("name") or summary.get("name") or cid,
            "chapterNumber": ch.get("chapterNumber", summary.get("chapterNumber")),
            "totalPages": len(pages) or summary.get("enCount") or 0,
        }
        if not has_extracted and ch.get("sourcePath"):
            extract_list.append(item)
        if has_extracted and has_translated and not clean_done:
            clean_list.append(item)
        if has_extracted and clean_done and not render_done:
            render_list.append(item)
        if has_extracted and render_done and not zip_done:
            export_list.append(item)

    return {
        "extract": extract_list,
        "clean": clean_list,
        "render": render_list,
        "export": export_list,
    }


class BatchQueueManager:
    """مدیر صف سراسری چندچپتری در حافظهٔ سرور (اجرای ترتیبی پشت‌سرهم بین پروژه‌ها و مراحل)."""

    def __init__(self) -> None:
        self._jobs: List[QueueState] = []
        self._queues: Dict[str, QueueState] = {}
        self._pending: List[tuple[QueueState, QueueHandlers, Callable[[], ProjectManager]]] = []
        self._worker_task: Optional[asyncio.Task] = None

    def _find_job(self, job_id: str) -> Optional[QueueState]:
        for job in self._jobs:
            if job.job_id == job_id:
                return job
        return None

    def _project_jobs(self, project_id: str) -> List[QueueState]:
        return [j for j in self._jobs if j.project_id == project_id]

    def _pick_project_job(self, project_id: str, job_id: Optional[str] = None) -> Optional[QueueState]:
        if job_id:
            found = self._find_job(job_id)
            if found and found.project_id == project_id:
                return found
        proj_jobs = self._project_jobs(project_id)
        for status in ("running", "queued"):
            for job in proj_jobs:
                if job.status == status:
                    return job
        return proj_jobs[-1] if proj_jobs else None

    def get_status(
        self,
        project_id: str,
        pm_factory: Callable[[], ProjectManager] = ProjectManager,
        job_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        state = self._pick_project_job(project_id, job_id=job_id)
        data = (QueueState(project_id=project_id) if state is None else state).to_dict()
        data["eligible"] = eligible_chapters(project_id, pm_factory)
        data["jobs"] = [j.to_dict() for j in reversed(self._project_jobs(project_id))]
        return data

    def list_jobs(self) -> List[Dict[str, Any]]:
        return [j.to_dict() for j in reversed(self._jobs)]

    def get_job(
        self,
        job_id: str,
        pm_factory: Callable[[], ProjectManager] = ProjectManager,
    ) -> Optional[Dict[str, Any]]:
        job = self._find_job(job_id)
        if job is None:
            return None
        data = job.to_dict()
        data["eligible"] = eligible_chapters(job.project_id, pm_factory)
        return data

    def cancel_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        job = self._find_job(job_id)
        if job is None:
            return None
        if job.status == "queued":
            job.cancel_requested = True
            job.status = "cancelled"
            job.running = False
            job.detail = "صف از لیست انتظار لغو شد."
            self._pending = [(st, h, f) for (st, h, f) in self._pending if st.job_id != job_id]
        elif job.running:
            job.cancel_requested = True
            job.detail = "در حال لغو صف پس از توقف عملیات جاری…"
        return job.to_dict()

    def dismiss_job(self, job_id: str) -> bool:
        job = self._find_job(job_id)
        if job is None or job.status in ("queued", "running"):
            return False
        self._jobs = [j for j in self._jobs if j.job_id != job_id]
        return True

    def cancel(self, project_id: str) -> Dict[str, Any]:
        for job in self._project_jobs(project_id):
            if job.status in ("queued", "running"):
                self.cancel_job(job.job_id)
        return self.get_status(project_id)

    def start(
        self,
        project_id: str,
        stage: str,
        chapter_ids: List[str],
        handlers: QueueHandlers,
        pm_factory: Callable[[], ProjectManager] = ProjectManager,
    ) -> Dict[str, Any]:
        if stage not in ("extract", "clean", "render"):
            raise ValueError(f"مرحلهٔ نامعتبر: {stage}")
        cleaned_ids = [cid for cid in chapter_ids if cid]
        if not cleaned_ids:
            raise ValueError("هیچ چپتری انتخاب نشده است.")

        pm = pm_factory()
        proj = pm.get_project(project_id) or {}
        project_name = str(proj.get("name") or project_id)

        state = QueueState(
            project_id=project_id,
            project_name=project_name,
            stage=stage,
            job_id=f"batch-{uuid.uuid4().hex[:10]}",
            status="queued",
            running=False,
            created_at=datetime.now(timezone.utc).isoformat(),
            chapter_ids=cleaned_ids,
            detail=f"در صف انتظار برای {len(cleaned_ids)} چپتر…",
        )
        self._jobs.append(state)
        self._queues[project_id] = state
        self._pending.append((state, handlers, pm_factory))
        if self._worker_task is None or self._worker_task.done():
            self._worker_task = asyncio.create_task(self._worker_loop())
        state.task = self._worker_task
        return state.to_dict()

    async def _worker_loop(self) -> None:
        while self._pending:
            state, handlers, pm_factory = self._pending.pop(0)
            if state.cancel_requested or state.status == "cancelled":
                state.status = "cancelled"
                state.running = False
                continue
            state.status = "running"
            state.running = True
            state.detail = f"شروع پردازش {len(state.chapter_ids)} چپتر…"
            try:
                await self._run_queue(state, handlers, pm_factory)
            except Exception as exc:
                log.exception("Worker loop isolated failure for job %s", state.job_id)
                state.running = False
                state.status = "failed"
                state.error = str(exc) or "خطای غیرمنتظره در صف"
                state.detail = f"خطا در اجرای صف: {state.error}"

    async def _run_queue(
        self,
        state: QueueState,
        handlers: QueueHandlers,
        pm_factory: Callable[[], ProjectManager],
    ) -> None:
        try:
            pm = pm_factory()
            for idx, chapter_id in enumerate(state.chapter_ids):
                if state.cancel_requested:
                    state.detail = "صف با درخواست کاربر لغو شد."
                    break
                chapter = pm.get_chapter(state.project_id, chapter_id)
                if chapter is None:
                    state.failed.append({
                        "chapterId": chapter_id,
                        "name": chapter_id,
                        "error": "چپتر یافت نشد.",
                    })
                    continue

                ch_name = chapter.get("name") or f"چپتر {chapter.get('chapterNumber', idx + 1)}"
                state.current_chapter_id = chapter_id
                state.current_chapter_name = ch_name
                state.page_done = 0
                state.page_total = 0
                state.detail = f"چپتر {idx + 1} از {len(state.chapter_ids)}: {ch_name}"

                try:
                    if state.stage == "extract":
                        await self._process_extract(state, pm, chapter, handlers)
                    elif state.stage == "clean":
                        await self._process_clean(state, pm, chapter, handlers)
                    elif state.stage == "render":
                        await self._process_render(state, pm, chapter, handlers)

                    if state.cancel_requested:
                        state.detail = "صف متوقف شد؛ چپترهای تکمیل‌شده ذخیره شدند."
                        break
                    state.completed_ids.append(chapter_id)
                except Exception as exc:
                    log.exception("Queue chapter failed: %s (%s)", chapter_id, state.stage)
                    state.failed.append({
                        "chapterId": chapter_id,
                        "name": ch_name,
                        "error": str(exc) or "خطای ناشناخته",
                    })
            else:
                state.detail = (
                    f"پایان صف: {len(state.completed_ids)} چپتر انجام شد"
                    + (f" ({len(state.failed)} ناموفق)" if state.failed else "")
                )
        except Exception as exc:
            state.error = str(exc)
            state.detail = f"خطا در اجرای صف: {exc}"
        finally:
            state.running = False
            state.current_chapter_id = None
            state.current_chapter_name = ""
            if state.cancel_requested:
                state.status = "cancelled"
            elif state.error or (state.failed and not state.completed_ids):
                state.status = "failed"
            else:
                state.status = "completed"

    async def _process_extract(
        self,
        state: QueueState,
        pm: ProjectManager,
        chapter: Dict[str, Any],
        handlers: QueueHandlers,
    ) -> None:
        source_path = chapter.get("sourcePath") or ""
        if not source_path:
            raise ValueError("مسیر پوشهٔ تصاویر چپتر ثبت نشده است.")
        files = pm.scan_local_folder(source_path)
        if not files:
            raise ValueError("هیچ تصویری در پوشهٔ چپتر پیدا نشد.")

        pages: List[Dict[str, Any]] = []
        out_files: List[Dict[str, Any]] = []
        state.page_total = len(files)
        page_num = 1

        for f_idx, file_info in enumerate(files):
            if state.cancel_requested:
                return
            state.detail = f"{state.current_chapter_name} — تصویر {f_idx + 1} از {len(files)}"
            job = await asyncio.to_thread(
                handlers.read_image_from_path, Path(file_info["path"])
            )
            sliced = await asyncio.to_thread(handlers.slice_job, job["jobId"])
            pieces_meta: List[Dict[str, Any]] = []

            if sliced.get("sliced") and sliced.get("slices"):
                slices = sliced["slices"]
                for s_idx, s_job in enumerate(slices):
                    if state.cancel_requested:
                        return
                    s_id = s_job["jobId"]
                    await handlers.run_ocr(s_id)
                    src = await handlers.translation_source(s_id)
                    items = src.get("items") or []
                    text = src.get("text") if isinstance(src.get("text"), str) else format_source_items(items)
                    no_text = not bool(text.strip())
                    pages.append({
                        "page": page_num,
                        "name": f"{file_info['name']} [{s_idx + 1}]",
                        "jobId": s_id,
                        "revision": src.get("revision") or src.get("sourceRevision") or "",
                        "text": text,
                        "sourceItems": items,
                        "noText": no_text,
                        "state": "done" if no_text else "extracted",
                        "height": int(s_job.get("height") or 0),
                    })
                    pieces_meta.append({
                        "jobId": s_id,
                        "top": int(s_job.get("top") or 0),
                        "height": int(s_job.get("height") or 0),
                    })
                    page_num += 1
            else:
                j_id = job["jobId"]
                await handlers.run_ocr(j_id)
                src = await handlers.translation_source(j_id)
                items = src.get("items") or []
                text = src.get("text") if isinstance(src.get("text"), str) else format_source_items(items)
                no_text = not bool(text.strip())
                pages.append({
                    "page": page_num,
                    "name": file_info["name"],
                    "jobId": j_id,
                    "revision": src.get("revision") or src.get("sourceRevision") or "",
                    "text": text,
                    "sourceItems": items,
                    "noText": no_text,
                    "state": "done" if no_text else "extracted",
                    "height": int(job.get("height") or 0),
                })
                pieces_meta.append({
                    "jobId": j_id,
                    "top": 0,
                    "height": int(job.get("height") or 0),
                })
                page_num += 1

            out_files.append({
                "name": file_info["name"],
                "width": int(job.get("width") or 0),
                "height": int(job.get("height") or 0),
                "order": f_idx,
                "pieces": pieces_meta,
            })
            state.page_done = f_idx + 1

        combined = build_batch_text(pages)
        pm.save_chapter_state(
            state.project_id,
            chapter["id"],
            {
                "pages": pages,
                "outFiles": out_files,
                "combined": combined,
                "step": 2,
                "cleanDone": False,
                "renderDone": False,
            },
        )

    async def _process_clean(
        self,
        state: QueueState,
        pm: ProjectManager,
        chapter: Dict[str, Any],
        handlers: QueueHandlers,
    ) -> None:
        pages = [dict(p) for p in (chapter.get("pages") or [])]
        translated = str(chapter.get("translated") or "")
        if not pages:
            raise ValueError("ابتدا استخراج متن را انجام دهید.")
        if not translated.strip():
            raise ValueError("متن ترجمهٔ فارسی برای این چپتر ذخیره نشده است.")

        split_map = split_batch_text(translated)
        settings = chapter.get("settings") or {}
        promo = str(chapter.get("promoAction") or settings.get("promoAction") or "replace")
        if promo not in ("replace", "remove"):
            promo = "replace"
        state.page_total = len(pages)

        for idx, page in enumerate(pages):
            if state.cancel_requested:
                return
            state.detail = f"{state.current_chapter_name} — پاک‌سازی {idx + 1} از {len(pages)}"
            if not is_plain_page(page):
                p_num = int(page.get("page", idx + 1))
                p_text = split_map.get(p_num, "")
                if p_text:
                    rev = str(page.get("revision") or "")
                    try:
                        await handlers.save_translations(
                            page["jobId"],
                            rev,
                            p_text,
                            promo,
                        )
                    except Exception as exc:
                        if getattr(exc, "status_code", None) == 409 or "409" in str(exc):
                            src = await handlers.translation_source(page["jobId"])
                            rev = str(src.get("revision") or "")
                            page["revision"] = rev
                            use_promo = str(src.get("promo") or promo)
                            await handlers.save_translations(
                                page["jobId"],
                                rev,
                                p_text,
                                use_promo,
                            )
                        else:
                            raise
                    await handlers.run_clean(page["jobId"])
            page["state"] = "done"
            state.page_done = idx + 1

        pm.save_chapter_state(
            state.project_id,
            chapter["id"],
            {
                "pages": pages,
                "cleanDone": True,
                "renderDone": False,
                "step": 3,
            },
        )

    async def _process_render(
        self,
        state: QueueState,
        pm: ProjectManager,
        chapter: Dict[str, Any],
        handlers: QueueHandlers,
    ) -> None:
        pages = [dict(p) for p in (chapter.get("pages") or [])]
        if not pages:
            raise ValueError("صفحه‌ای برای درج ترجمه یافت نشد.")
        state.page_total = len(pages)

        for idx, page in enumerate(pages):
            if state.cancel_requested:
                return
            state.detail = f"{state.current_chapter_name} — درج ترجمه {idx + 1} از {len(pages)}"
            if not is_plain_page(page):
                try:
                    await handlers.run_render(page["jobId"])
                except Exception as exc:
                    if getattr(exc, "status_code", None) == 409 or "409" in str(exc):
                        await handlers.run_clean(page["jobId"])
                        await handlers.run_render(page["jobId"])
                    else:
                        raise
            page["state"] = "done"
            state.page_done = idx + 1

        pm.save_chapter_state(
            state.project_id,
            chapter["id"],
            {
                "pages": pages,
                "renderDone": True,
                "step": 4,
            },
        )


queue_manager = BatchQueueManager()
