"""Local API for T-4. Image inspection does not yet start a processing job."""

import asyncio
import hashlib
import logging
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone

logger = logging.getLogger(__name__)
import warnings
import json
import os
import platform
import re
import shutil
import threading
import time
import uuid
from urllib.parse import quote
from typing import Literal
from functools import partial
from pathlib import Path
from tempfile import SpooledTemporaryFile

from fastapi import Body, FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles
from app.desktop_security import DesktopOriginGuard
from PIL import Image, ImageDraw, UnidentifiedImageError
from pydantic import BaseModel, Field

from app.request_limits import RequestBodyLimit
from app import (areas as area_overrides, bubbles, cleaning, diagnostics, fonts, hardware, inpaint, layout as layouts, models, ocr_geometry,
                 ocr, preview, progress, rendering, updater, execution)
from app.translations import parse_translation
from app.projects import ProjectManager

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """مدل‌های سنگین یک‌بار و در پس‌زمینه آماده می‌شوند (نصب اولیه سبک می‌ماند)."""
    profile=hardware.current_profile(refresh=True)
    hardware.configure_native_threads(profile)
    diagnostics.log_event('resources.profile', **profile)
    diagnostics.log_event(
        "app.start",
        dataDir=os.environ.get("T4_DATA_DIR") or str(Path.home() / ".t4-translate"),
        modelsDir=str(models.models_dir()),
        logFile=diagnostics.log_file(),
    )
    diagnostics.log_event(
        "system.runtime", os=platform.platform(), machine=platform.machine(),
        processor=platform.processor(), cores=os.cpu_count(), ramMb=hardware.total_ram_mb(),
    )
    try:
        result = models.auto_prepare()
        diagnostics.log_event("models.auto_prepare", result=result)
    except Exception:
        diagnostics.log_exception("models.auto_prepare.failed")
    yield
    diagnostics.log_event("app.stop")


app = FastAPI(title="T-4 Translate", version="0.1.0", lifespan=_lifespan)
Image.MAX_IMAGE_PIXELS = 250_000_000
MAX_UPLOAD_BYTES = 128 * 1024 * 1024
MAX_PIXELS = 150_000_000
FORMATS = {"JPEG", "PNG", "WEBP", "BMP"}
_ocr_lock = asyncio.Lock()
# Allow a small multipart envelope in addition to the image limit.
app.add_middleware(RequestBodyLimit, max_bytes=MAX_UPLOAD_BYTES + 1024 * 1024)


@app.middleware("http")
async def diagnostics_http(request, call_next):
    """Log every local API request's timing/result, never its body or secret headers."""
    request_id = uuid.uuid4().hex[:12]
    started = time.perf_counter()
    content_length = request.headers.get("content-length")
    diagnostics.log_event(
        "http.start", requestId=request_id, method=request.method, path=request.url.path,
        contentLength=content_length, client=request.client.host if request.client else None,
    )
    try:
        response = await call_next(request)
    except Exception as exc:
        diagnostics.log_exception(
            "http.exception", requestId=request_id, method=request.method,
            path=request.url.path, elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            errorType=type(exc).__name__, error=str(exc),
        )
        raise
    elapsed = round((time.perf_counter() - started) * 1000, 1)
    response.headers["X-T4-Request-ID"] = request_id
    diagnostics.log_event(
        "http.finish", requestId=request_id, method=request.method, path=request.url.path,
        status=response.status_code, elapsedMs=elapsed,
    )
    return response


@app.get("/api/system")
def system_report() -> dict:
    """سخت‌افزار و کتابخانه‌های شناسایی‌شده، برای پنل «تنظیمات و مدل‌ها»."""
    report = hardware.report()
    report["models"] = {
        "dir": str(models.models_dir()),
        "totalBytes": models.total_size(),
        "installed": [row["id"] for row in models.status() if row["installed"]],
        "inpaint": inpaint.available(),
        "ocrModel": ocr._model_options() != {},
    }
    report["diagnosticsLog"] = diagnostics.log_file()
    diagnostics.log_event("system.report", report=report)
    return report


class HardwareSettingsInput(BaseModel):
    allowMedium: bool


@app.get("/api/hardware/settings")
def get_hardware_settings_api() -> dict:
    """دریافت تنظیمات سخت‌افزاری پردازش."""
    return hardware.get_hardware_settings()


@app.post("/api/hardware/settings")
def save_hardware_settings_api(body: HardwareSettingsInput) -> dict:
    """به‌روزرسانی تنظیمات سخت‌افزاری پردازش (مانند فعال/غیرفعال بودن حالت Medium)."""
    saved = hardware.save_hardware_settings(body.model_dump())
    updated_profile = hardware.current_profile(refresh=True)
    return {"settings": saved, "resources": updated_profile}


@app.get("/api/models")
def models_state() -> dict:
    """فهرست مدل‌ها، وضعیت نصب/دانلود و حجم اشغال‌شده."""
    return {
        "models": models.status(),
        "progress": models.progress(),
        "totalBytes": models.total_size(),
        "dir": str(models.models_dir()),
        "mirror": models.mirror(),
    }


@app.post("/api/models/{model_id}")
def prepare_model(model_id: str) -> dict:
    """دانلود یک مدل در پس‌زمینه؛ اگر از قبل نصب باشد کاری نمی‌کند."""
    try:
        models.entry(model_id)
    except models.ModelError as exc:
        raise HTTPException(404, str(exc)) from None
    result = models.prepare_in_background(model_id)
    result["status"] = models.status()
    return result


@app.delete("/api/models/{model_id}")
def delete_model(model_id: str) -> dict:
    try:
        result = models.remove(model_id)
    except models.ModelError as exc:
        raise HTTPException(404, str(exc)) from None
    result["status"] = models.status()
    return result


@app.get("/healthz", response_class=PlainTextResponse)
def health() -> str:
    return "ok"


async def _read_image(file: UploadFile, save: bool = False, mode: str | None = None) -> dict:
    """Validate a single image and return dimensions; do not persist or decode it fully."""
    started = time.perf_counter()
    size = 0
    diagnostics.log_event("image.upload.start", filename=file.filename, contentType=file.content_type,
                          save=save)
    diagnostics.log_stage1(
        "IMAGE_UPLOAD_STARTED",
        "Image upload initiated",
        filename=file.filename,
        contentType=file.content_type,
        save=save,
    )
    try:
        with SpooledTemporaryFile(max_size=1024 * 1024) as temp:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, "حجم تصویر بیش از ۱۲۸ مگابایت است.")
                temp.write(chunk)
            temp.seek(0)
            try:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", Image.DecompressionBombWarning)
                    with Image.open(temp) as image:
                        width, height = image.size
                        if image.format not in FORMATS or width * height > MAX_PIXELS:
                            raise HTTPException(400, "فرمت یا ابعاد تصویر پشتیبانی نمی‌شود.")
                        image_format = image.format
                        image.verify()
            except (UnidentifiedImageError, OSError, SyntaxError, ValueError,
                    Image.DecompressionBombWarning, Image.DecompressionBombError):
                raise HTTPException(400, "فایل تصویر معتبر یا قابل پشتیبانی نیست.") from None
            info = {"width": width, "height": height, "format": image_format, "sizeBytes": size}
            if save:
                root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"
                root.mkdir(parents=True, exist_ok=True)
                job_id = uuid.uuid4().hex
                workspace = root / job_id
                workspace.mkdir()
                try:
                    temp.seek(0)
                    with (workspace / "source.img").open("wb") as output:
                        shutil.copyfileobj(temp, output)
                    info.update({"jobId": job_id, "status": "uploaded",
                                 "mode": mode or "single",
                                 "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds")})
                    (workspace / "state.json.tmp").write_text(json.dumps(info), encoding="utf-8")
                    os.replace(workspace / "state.json.tmp", workspace / "state.json")
                except Exception:
                    shutil.rmtree(workspace, ignore_errors=True)
                    raise
            diagnostics.log_event(
                "image.upload.accepted", jobId=info.get("jobId"), filename=file.filename,
                imageFormat=image_format, width=width, height=height, sizeBytes=size,
                elapsedMs=round((time.perf_counter() - started) * 1000, 1), saved=save,
            )
            profile = hardware.fresh_profile()
            diagnostics.log_stage1(
                "IMAGE_VALIDATED",
                "Image format, dimensions and security checks passed",
                jobId=info.get("jobId"),
                filename=file.filename,
                format=image_format,
                width=width,
                height=height,
                megapixels=round((width * height) / 1_000_000, 2),
                sizeBytes=size,
                sizeKb=round(size / 1024, 1),
                profileAssigned=profile["name"],
                maxAllowedPixels=profile.get("maxPixels"),
                elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            )
            return info
    except HTTPException as exc:
        diagnostics.log_event(
            "image.upload.rejected", level=30, filename=file.filename, sizeBytes=size,
            status=exc.status_code, detail=exc.detail,
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
        raise
    except Exception as exc:
        diagnostics.log_exception(
            "image.upload.failed", filename=file.filename, sizeBytes=size,
            errorType=type(exc).__name__, error=str(exc),
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
        raise
    finally:
        await file.close()


@app.post("/api/images/inspect")
async def inspect_image(file: UploadFile = File(...)) -> dict:
    return await _read_image(file)


@app.post("/api/jobs", status_code=201)
async def create_job(file: UploadFile = File(...), mode: str | None = Query(default=None)) -> dict:
    return await _read_image(file, save=True, mode=mode)


class JobFromPathInput(BaseModel):
    path: str
    mode: str | None = "batch"


def _read_image_from_path(file_path: Path, mode: str | None = None) -> dict:
    started = time.perf_counter()
    if not file_path.is_file():
        raise HTTPException(404, "فایل در مسیر مشخص‌شده یافت نشد.")
    size = file_path.stat().st_size
    if size > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "حجم تصویر بیش از ۱۲۸ مگابایت است.")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(file_path) as image:
                width, height = image.size
                if image.format not in FORMATS or width * height > MAX_PIXELS:
                    raise HTTPException(400, "فرمت یا ابعاد تصویر پشتیبانی نمی‌شود.")
                image_format = image.format
                image.verify()
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError,
            Image.DecompressionBombWarning, Image.DecompressionBombError):
        raise HTTPException(400, "فایل تصویر معتبر یا قابل پشتیبانی نیست.") from None

    root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"
    root.mkdir(parents=True, exist_ok=True)
    job_id = uuid.uuid4().hex
    workspace = root / job_id
    workspace.mkdir()
    try:
        shutil.copyfile(file_path, workspace / "source.img")
        info = {
            "width": width,
            "height": height,
            "format": image_format,
            "sizeBytes": size,
            "jobId": job_id,
            "status": "uploaded",
            "mode": mode or "batch",
            "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds")
        }
        (workspace / "state.json.tmp").write_text(json.dumps(info), encoding="utf-8")
        os.replace(workspace / "state.json.tmp", workspace / "state.json")
    except Exception:
        shutil.rmtree(workspace, ignore_errors=True)
        raise

    diagnostics.log_event(
        "image.upload.accepted", jobId=info.get("jobId"), filename=file_path.name,
        imageFormat=image_format, width=width, height=height, sizeBytes=size,
        elapsedMs=round((time.perf_counter() - started) * 1000, 1), saved=True,
    )
    return info


@app.post("/api/jobs/from-path", status_code=201)
def create_job_from_path(data: JobFromPathInput) -> dict:
    return _read_image_from_path(Path(data.path), mode=data.mode)



@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    if len(job_id) != 32 or any(c not in "0123456789abcdef" for c in job_id):
        raise HTTPException(404, "کار پیدا نشد.")
    root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"
    try:
        return json.loads((root / job_id / "state.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HTTPException(404, "کار پیدا نشد.") from None


@app.get("/api/jobs/{job_id}/artifacts")
def job_artifacts(job_id: str) -> dict:
    """کدام خروجی‌های این کار روی دیسک موجود است؛ رابط با آن مرحلهٔ جاری را تعیین می‌کند."""
    workspace = workspace_for(job_id)
    translation: dict | None = None
    try:
        translation = json.loads((workspace / "translations.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        pass
    stale = None
    if translation is not None:
        try:
            stale = _translation_stale(job_id, translation)
        except HTTPException:
            stale = True
    return {
        "jobId": job_id,
        "source": (workspace / "source.img").is_file(),
        "ocr": (workspace / "ocr.json").is_file(),
        "translations": translation is not None,
        "stale": stale,
        "clean": (workspace / "clean.png").is_file(),
        "render": (workspace / "render.png").is_file(),
    }


MAX_JOB_LIST = 50


def jobs_root() -> Path:
    return Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"


@app.get("/api/jobs")
def list_jobs(limit: int = 20, mode: str = "single") -> dict:
    """کارهای ذخیره‌شده روی همین سیستم، تازه‌ترین اول؛ برای بازکردن کار قبلی در رابط."""
    limit = max(1, min(MAX_JOB_LIST, limit))
    root = jobs_root()
    if not root.is_dir():
        return {"items": []}
    items = []
    for workspace in root.iterdir():
        if not workspace.is_dir() or len(workspace.name) != 32:
            continue
        try:
            state = json.loads((workspace / "state.json").read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            continue
        if not isinstance(state, dict) or state.get("jobId") != workspace.name:
            continue
        job_mode = state.get("mode", "single")
        if mode != "all":
            if mode == "single" and job_mode == "batch":
                continue
            if mode == "batch" and job_mode != "batch":
                continue
        created = state.get("createdAt")
        sort_key = 0.0
        try:
            sort_key = datetime.fromisoformat(created).timestamp()
        except (TypeError, ValueError):
            try:
                sort_key = (workspace / "state.json").stat().st_mtime
                created = datetime.fromtimestamp(sort_key, timezone.utc).isoformat(timespec="seconds")
            except OSError:
                continue
        items.append({"jobId": workspace.name, "createdAt": created,
                      "width": state.get("width"), "height": state.get("height"),
                      "format": state.get("format"), "sizeBytes": state.get("sizeBytes"),
                      "mode": job_mode,
                      "status": state.get("status", "uploaded"), "_sort": sort_key})
    items.sort(key=lambda item: item.pop("_sort"), reverse=True)
    return {"items": items[:limit]}


@app.delete("/api/jobs")
async def delete_all_jobs(keep: str | None = None, mode: str = "single") -> dict:
    """حذف کارهای قبلی از روی دیسک بر اساس حالت (تک‌تصویر یا دسته‌ای)."""
    async with _ocr_lock:
        root = jobs_root()
        if not root.is_dir():
            return {"deleted": 0}
        root_resolved = root.resolve()
        deleted_count = 0
        for workspace in list(root.iterdir()):
            if not workspace.is_dir() or len(workspace.name) != 32:
                continue
            if keep and workspace.name == keep:
                continue
            try:
                state = json.loads((workspace / "state.json").read_text(encoding="utf-8"))
                job_mode = state.get("mode", "single") if isinstance(state, dict) else "single"
                if mode != "all":
                    if mode == "single" and job_mode == "batch":
                        continue
                    if mode == "batch" and job_mode != "batch":
                        continue
            except Exception:
                pass
            try:
                resolved = workspace.resolve()
                if resolved.parent != root_resolved:
                    continue
                shutil.rmtree(resolved)
                deleted_count += 1
            except (FileNotFoundError, OSError):
                continue
        return {"deleted": deleted_count}


@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str) -> dict:
    """حذف کامل کار (تصویر، OCR، ترجمه و پیش‌نمایش‌ها) از روی دیسک."""
    async with _ocr_lock:  # حذف نباید وسط پاک‌سازی/رندر پیش‌نمایش انجام شود
        workspace = workspace_for(job_id)
        root = jobs_root().resolve()
        try:
            resolved = workspace.resolve()
        except OSError:
            raise HTTPException(404, "کار پیدا نشد.") from None
        if resolved.parent != root:
            raise HTTPException(400, "مسیر کار معتبر نیست.")
        try:
            shutil.rmtree(resolved)
        except FileNotFoundError:
            raise HTTPException(404, "کار پیدا نشد.") from None
        except OSError:
            raise HTTPException(500, "حذف کار ناموفق بود؛ ممکن است فایل در حال استفاده باشد.") from None
        return {"jobId": job_id, "deleted": True}


async def run_native_safely(func, *args):
    # Cancellation must not release the inference lock while a worker is still active.
    task = asyncio.create_task(asyncio.to_thread(func, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await task
        finally:
            raise


class UpdateSettings(BaseModel):
    """تنظیم آپدیت: مخزن، فعال بودن و فاصلهٔ بررسی (توکن فقط یک‌طرفه ذخیره می‌شود)."""

    repo: str | None = None
    enabled: bool | None = None
    token: str | None = None
    checkSeconds: int | None = None
    pollSeconds: int | None = None
    autoDownload: bool | None = None


@app.get("/api/update/status")
async def update_status() -> dict:
    """وضعیت آپدیت برای پرسش ۱۰ ثانیه‌ای رابط؛ ارزان است و همیشه جواب می‌دهد.

    اگر موعد بررسی تازه رسیده باشد، بررسی گیت‌هاب در پس‌زمینه آغاز می‌شود و همین
    پاسخِ فوری برگردانده می‌شود؛ پس رابط هرگز روی شبکه معطل نمی‌ماند.
    """
    state = updater.status()
    if updater.due_for_check() and not _update_check_running:
        _update_background_check()
    state["checking"] = _update_check_running
    return state


_update_check_running = False


def _update_background_check(force: bool = False) -> None:
    """بررسی گیت‌هاب بدون قفل‌کردن رابط کاربری."""
    global _update_check_running
    if _update_check_running:
        return
    _update_check_running = True

    async def runner() -> None:
        global _update_check_running
        try:
            await asyncio.to_thread(updater.check, force)
        except Exception:  # noqa: BLE001 - وضعیت خطا در کش ذخیره شده است
            pass
        finally:
            _update_check_running = False

    asyncio.create_task(runner())


@app.post("/api/update/check")
async def update_check(force: bool = True) -> dict:
    """بررسی اجباری ریلیز تازه (دکمهٔ «بررسی آپدیت»)."""
    result = await asyncio.to_thread(updater.check, force)
    return {"checked": result.get("checked"), "reason": result.get("reason"),
            "error": result.get("error"), "status": updater.status()}


@app.post("/api/update/download")
async def update_download() -> dict:
    """دانلود فقط فایل‌های تغییرکرده و آماده‌سازی برای اعمال."""
    if updater.download_state().get("running"):
        raise HTTPException(409, "دانلود آپدیت از قبل در جریان است.")
    try:
        result = await asyncio.to_thread(updater.download)
    except updater.UpdateError as exc:
        raise HTTPException(400, str(exc)) from None
    return {"status": result.get("status") or updater.status()}


@app.post("/api/update/apply")
async def update_apply() -> dict:
    """اعمال آپدیتِ آماده؛ میزبان دسکتاپ برنامه را می‌بندد و دوباره اجرا می‌کند."""
    if not updater.apply_supported():
        raise HTTPException(400, "اعمال خودکار آپدیت فقط در نسخهٔ نصب‌شدهٔ ویندوز ممکن است؛ "
                                 "در این محیط فایل‌ها را دستی جایگزین کنید.")
    try:
        request = await asyncio.to_thread(updater.request_apply)
    except updater.UpdateError as exc:
        raise HTTPException(400, str(exc)) from None
    return {"status": updater.status(), "version": request.get("version"),
            "message": "آپدیت آماده است؛ برنامه بسته و با نسخهٔ تازه دوباره باز می‌شود."}


@app.delete("/api/update/pending")
def update_reset() -> dict:
    """لغو آپدیت دانلودشده و پاک‌کردن فایل‌های آماده‌سازی."""
    updater.reset()
    return {"status": updater.status()}


@app.get("/api/update/settings")
def update_settings() -> dict:
    return updater.public_settings()


@app.put("/api/update/settings")
def update_settings_save(body: UpdateSettings) -> dict:
    try:
        saved = updater.save_settings(body.model_dump(exclude_none=True))
    except updater.UpdateError as exc:
        raise HTTPException(400, str(exc)) from None
    return {"settings": saved, "status": updater.status()}


@app.get("/api/ocr-status")
async def ocr_status() -> dict:
    """آیا موتور آزمایشی OCR نصب و قابل اجراست؟ (برای نمایش زودهنگام در رابط.)"""
    started = time.perf_counter()
    if os.environ.get('T4_WORKER_MODE') == 'inline':
        result = ocr.engine_status()
    else:
        root=Path(os.environ.get('T4_DATA_DIR',str(Path.home()/'.t4-translate')))
        root.mkdir(parents=True,exist_ok=True)
        async with _ocr_lock:
            try:
                result=await execution.run('status',{},root)
            except Exception as exc:
                result={'ready':False,'provider':'rapidocr-experimental','detail':str(exc)}
    diagnostics.log_event(
        "ocr.status", ready=result.get("ready"), provider=result.get("provider"),
        detail=result.get("detail"), elapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    return result


@app.post("/api/jobs/{job_id}/ocr")
async def run_ocr(job_id: str, filter_slanted: bool = False) -> dict:
    # The single shared engine is not used concurrently; work runs off the event loop.
    get_job(job_id)
    root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"
    workspace = root / job_id
    async with _ocr_lock:
        # پیشرفت زنده تا رابط کاربری نوار پیشرفت را پر کند.
        started = time.perf_counter()
        source_path = workspace / "source.img"
        try:
            image_bytes = source_path.stat().st_size
        except OSError:
            image_bytes = None
        diagnostics.log_event("ocr.job.start", jobId=job_id, imageBytes=image_bytes)
        profile = hardware.begin_job_profile()
        diagnostics.log_stage1(
            "OCR_PIPELINE_START",
            "Stage 1 OCR pipeline started",
            jobId=job_id,
            profile=profile["name"],
            cpuThreads=profile["cpuThreads"],
            gpuUsable=profile.get("gpuUsable"),
            gpuProviders=profile.get("gpuProviders", []),
            workerMode=os.environ.get("T4_WORKER_MODE", "process"),
        )
        progress.begin(job_id)
        report_progress = progress.callback(job_id)
        last_log = {"stage": None, "percent": -1, "at": time.monotonic()}

        def report_ocr_progress(fraction: float, stage: str | None = None) -> None:
            report_progress(fraction, stage)
            percent = int(max(0.0, min(1.0, fraction)) * 100)
            now = time.monotonic()
            if (stage != last_log["stage"] or percent >= last_log["percent"] + 5
                    or now - last_log["at"] >= 10):
                diagnostics.log_event(
                    "ocr.job.progress", jobId=job_id, stage=stage, percent=percent,
                    elapsedMs=round((time.perf_counter() - started) * 1000, 1),
                    sinceLastMs=round((now - last_log["at"]) * 1000, 1),
                )
                last_log.update(stage=stage, percent=percent, at=now)

        try:
            if os.environ.get('T4_WORKER_MODE') == 'inline':
                lines = await run_native_safely(ocr.recognize, source_path, report_ocr_progress)
            else:
                lines = await execution.run('ocr',{'path':str(source_path)},workspace,job_id)
            progress.check_cancelled(job_id)
        except progress.OperationCancelled:
            progress.cancelled(job_id)
            raise HTTPException(409,'پردازش لغو شد.') from None
        except execution.ResourceLimitError as exc:
            progress.fail(job_id,str(exc))
            raise HTTPException(507,str(exc)) from None
        except ocr.OcrUnavailable as exc:
            diagnostics.log_event(
                "ocr.job.unavailable", level=30, jobId=job_id, detail=str(exc),
                elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            )
            progress.fail(job_id, str(exc))
            raise HTTPException(503, str(exc)) from None
        except Exception as exc:
            diagnostics.log_exception(
                "ocr.job.failed", jobId=job_id, errorType=type(exc).__name__, error=str(exc),
                elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            )
            progress.fail(job_id, "پردازش OCR ناموفق بود.")
            raise HTTPException(500, "پردازش OCR ناموفق بود.") from None
        raw_lines = list(lines)
        active_lines = [l for l in raw_lines if not ocr.is_slanted_quad(l.get("quad")) or bubbles.is_promotional(l.get("text", ""))] if filter_slanted else list(raw_lines)
        result = {
            "jobId": job_id,
            "provider": "rapidocr-experimental",
            "lines": active_lines,
            "rawLines": raw_lines,
            "filterSlanted": filter_slanted,
            "revision": ocr_revision(active_lines),
        }
        state = get_job(job_id)
        result = _sanitize_ocr_document(result, int(state.get("width") or 0),
                                        int(state.get("height") or 0), job_id)
        result["revision"] = ocr_revision(result["lines"])
        tmp = workspace / "ocr.json.tmp"
        save_started = time.perf_counter()
        tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        try:
            progress.start_commit(job_id)
        except progress.OperationCancelled:
            tmp.unlink(missing_ok=True)
            progress.cancelled(job_id)
            raise HTTPException(409,'پردازش لغو شد.') from None
        os.replace(tmp, workspace / "ocr.json")
        progress.finish(job_id)
        diagnostics.log_event(
            "ocr.job.done", jobId=job_id, lineCount=len(active_lines),
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            saveMs=round((time.perf_counter() - save_started) * 1000, 1),
        )
        diagnostics.log_stage1(
            "OCR_PIPELINE_DONE",
            "Stage 1 OCR pipeline finished and saved to workspace",
            jobId=job_id,
            linesExtracted=len(active_lines),
            totalDurationMs=round((time.perf_counter() - started) * 1000, 1),
        )
        return result


@app.post("/api/jobs/{job_id}/cancel")
def cancel_operation(job_id: str, operation: Literal['ocr','clean','render'] = 'ocr') -> dict:
    get_job(job_id)
    key=job_id if operation=='ocr' else f'{job_id}:{operation}'
    accepted=progress.request_cancel(key)
    return {'jobId':job_id,'operation':operation,'accepted':accepted}


@app.get("/api/jobs/{job_id}/render-progress")
def get_render_progress(job_id: str) -> dict:
    get_job(job_id)
    return {**(progress.snapshot(f'{job_id}:render') or {'fraction':0,'stage':'idle','running':False}),
            'jobId':job_id}


@app.get("/api/jobs/{job_id}/progress")
def get_progress(job_id: str) -> dict:
    """درصد پیشرفتِ کار جاری (OCR) برای نوار پیشرفت؛ بدون کار فعال یعنی صفر."""
    get_job(job_id)
    data = progress.snapshot(job_id)
    if data is None:
        return {"jobId": job_id, "fraction": 0.0, "stage": "idle", "running": False,
                "finished": False, "error": None}
    return data


@app.get("/api/jobs/{job_id}/ocr")
def get_ocr(job_id: str) -> dict:
    get_job(job_id)
    root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"
    try:
        return json.loads((root / job_id / "ocr.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HTTPException(404, "نتیجهٔ OCR موجود نیست.") from None


class OcrSettingsPayload(BaseModel):
    filterSlanted: bool


@app.post("/api/jobs/{job_id}/ocr-settings")
async def update_ocr_settings(job_id: str, payload: OcrSettingsPayload) -> dict:
    get_job(job_id)
    workspace = workspace_for(job_id)
    doc = get_ocr(job_id)
    raw_lines = doc.get("rawLines")
    if raw_lines is None:
        raw_lines = list(doc.get("lines", []))
        doc["rawLines"] = raw_lines

    filter_slanted = payload.filterSlanted
    if filter_slanted:
        active_lines = [l for l in raw_lines if not ocr.is_slanted_quad(l.get("quad")) or bubbles.is_promotional(l.get("text", ""))]
    else:
        active_lines = list(raw_lines)

    state = get_job(job_id)
    sanitized = _sanitize_ocr_document(
        {"lines": active_lines, "rawLines": raw_lines},
        int(state.get("width") or 0), int(state.get("height") or 0), job_id)
    active_lines, raw_lines = sanitized["lines"], sanitized["rawLines"]
    rev = ocr_revision(active_lines)
    doc["lines"] = active_lines
    doc["rawLines"] = raw_lines
    doc["filterSlanted"] = filter_slanted
    doc["revision"] = rev

    tmp = workspace / "ocr.json.tmp"
    tmp.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, workspace / "ocr.json")

    # Invalidate previews and bubbles cache
    for fname in ["ocr-preview.png", "ocr-preview-rev.txt", "bubbles.json", "bubbles.json.tmp"]:
        fpath = workspace / fname
        if fpath.is_file():
            try:
                fpath.unlink()
            except OSError:
                pass

    # Invalidate display webp cache
    for fpath in workspace.glob("display-ocr-*"):
        try:
            fpath.unlink()
        except OSError:
            pass

    async with _ocr_lock:
        await run_native_safely(bubbles_for, job_id, active_lines)
        block_list = None
        try:
            block_list = translation_blocks(job_id, active_lines, filter_sfx=False)
            block_list = _effective_block_list(job_id, active_lines, block_list)
        except Exception:
            pass
        await run_native_safely(_write_overlay, workspace, active_lines, block_list, _line_boxes(job_id))

    return {"ok": True, "filterSlanted": filter_slanted, "linesCount": len(active_lines), "revision": rev}


def ocr_revision(lines: list) -> str:
    raw = json.dumps(lines, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


MEDIA_TYPES = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp", "BMP": "image/bmp"}


def source_media_type(workspace: Path) -> str:
    """نوع واقعی فایل ذخیره‌شده؛ فرمت از state.json خوانده می‌شود."""
    try:
        state = json.loads((workspace / "state.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return "application/octet-stream"
    return MEDIA_TYPES.get(state.get("format"), "application/octet-stream")


def workspace_for(job_id: str) -> Path:
    get_job(job_id)
    return Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs" / job_id


class TranslationInput(BaseModel):
    text: str = Field(max_length=1_000_000)
    sourceRevision: str = Field(min_length=64, max_length=64)
    # رفتار متن تبلیغاتی هنگام شماره‌گذاری: جانشینی با moonb.ir، حذف، یا دست‌نزدن
    promo: str = Field(default="replace")


class AreaBoxInput(BaseModel):
    """کادر دستی [چپ، بالا، راست، پایین] برای یک ناحیه؛ None یعنی بازگشت به خودکار."""

    box: list[int] | None = Field(default=None, max_length=4)


class OcrBoxesInput(BaseModel):
    """کادر دستی خطوط و بلوک‌ها؛ None یعنی همان مورد به کادر خودکار برگردد."""

    lines: dict[int, list[int] | None] = Field(default_factory=dict, max_length=ocr_geometry.MAX_LINES)
    blocks: dict[int, list[int] | None] = Field(default_factory=dict, max_length=ocr_geometry.MAX_LINES)
    geometryRevision: str | None = None
    overwrite: bool = False


class CleanInput(BaseModel):
    """ناحیه‌های انتخاب‌شده برای پاک‌سازی؛ خالی یعنی همهٔ ناحیه‌های ترجمه‌شده."""

    areas: list[int] | None = Field(default=None, max_length=9999)
    # تغییر اندازهٔ ناحیهٔ پاک‌سازی هر بالن (شمارهٔ بالن ← پیکسل؛ منفی = کوچک‌تر).
    grow: dict[int, int] = Field(default_factory=dict, max_length=9999)
    # جابه‌جایی ناحیهٔ پاک‌سازی هر بالن (شمارهٔ بالن ← [dx, dy] پیکسل).
    shift: dict[int, list[int]] = Field(default_factory=dict, max_length=9999)


class PatchInput(BaseModel):
    target_box: list[int]
    source_box: list[int]


class ManualCleanInput(BaseModel):
    """ماسک دستی به صورت base64، فهرستی از کادرها، یا وصله (patch)."""

    mask_base64: str | None = None
    boxes: list[list[int]] | None = None
    patch: PatchInput | None = None
    view_size: list[int] | None = None


class ManualTextInput(BaseModel):
    """تنظیمات درج دستی متن فارسی روی تصویر."""

    text: str
    box: list[int]
    view_size: list[int] | None = None
    font_id: str | None = None
    font_size: int | None = None
    color: str | None = None
    stroke_color: str | None = None
    stroke_width: int | None = None
    align: str | None = "center"
    angle: float = 0.0


PROMO_ACTIONS = ("replace", "remove", "keep")


def _check_promo(action: str) -> str:
    if action not in PROMO_ACTIONS:
        raise HTTPException(400, "رفتار متن تبلیغاتی نامعتبر است.")
    return action


BUBBLE_VERSION = 5  # با هر تغییر در هندسهٔ تشخیص/گروه‌بندی یک پله بالا می‌رود تا کش کهنه شود


def bubbles_for(job_id: str, lines: list) -> dict:
    """نتیجهٔ تشخیص بالن را از کش می‌خواند و اگر نبود/کهنه بود دوباره می‌سازد."""
    workspace = workspace_for(job_id)
    revision = ocr_revision(lines)
    cached = None
    try:
        cached = json.loads((workspace / "bubbles.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        cached = None
    if cached and cached.get("ocrRevision") == revision and cached.get("version") == BUBBLE_VERSION:
        return cached
    document = bubbles.analyze(workspace / "source.img", lines)
    document.update({"jobId": job_id, "ocrRevision": revision, "version": BUBBLE_VERSION})
    tmp = workspace / "bubbles.json.tmp"
    tmp.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, workspace / "bubbles.json")
    return document


def translation_blocks(job_id: str, lines: list, filter_sfx: bool = False) -> list:
    """بلوک‌های ترجمه: هر بالن یک متن، نه هر خط یک متن. به‌طور پیش‌فرض افکت‌های صوتی حفظ می‌شوند تا کاربر در رابط آن‌ها را فیلتر کند."""
    raw_blocks = bubbles.blocks(bubbles_for(job_id, lines), lines)
    result = bubbles.drop_junk_blocks(raw_blocks, lines, filter_sfx=filter_sfx)
    if len(result) < len(raw_blocks):
        diagnostics.log_event(
            "translation.block.dropped", jobId=job_id,
            before=len(raw_blocks), after=len(result), dropped=len(raw_blocks) - len(result),
        )
    for index, item in enumerate(result, 1):
        item["number"] = index
    return result


def saved_translation_blocks(job_id: str, lines: list, translation: dict) -> list:
    """Render/layout/area IDs must match the numbering the user translated."""
    blocks = translation_blocks(job_id, lines)
    action = translation.get("promo")
    if action in PROMO_ACTIONS:
        return apply_promo(blocks, action)
    # Older saves did not persist the policy. Recover it from the same revision
    # accepted by _translation_stale, rather than silently renumbering the job.
    for candidate in PROMO_ACTIONS:
        numbered = apply_promo(blocks, candidate)
        if blocks_revision(lines, numbered, candidate) == translation.get("sourceRevision"):
            return numbered
    return apply_promo(blocks, "replace")


def apply_promo(block_list: list, action: str) -> list:
    """متن‌های تبلیغاتی (واترمارک/آدرس سایت/نام اسکنر) را حذف یا با moonb.ir جایگزین می‌کند.

    در حالت جانشینی، خودِ متن بلوک به ``moonb.ir`` تبدیل می‌شود تا هم در متن
    شماره‌گذاری‌شده دیده شود و هم هنگام درج، همان آدرس روی تصویر بنشیند.
    """
    action = _check_promo(action)
    if action == "keep":
        return block_list
    result = []
    for item in block_list:
        if bubbles.is_promotional(item.get("text", "")):
            if action == "remove":
                continue
            result.append({**item, "text": bubbles.PROMO_REPLACEMENT, "kind": "promo",
                           "kindLabel": bubbles.BUBBLE_TYPES["promo"]["label"],
                           "tone": bubbles.BUBBLE_TYPES["promo"]["tone"], "promo": True})
        else:
            result.append(dict(item))
    for index, item in enumerate(result, 1):
        item["number"] = index
    return result


def blocks_revision(lines: list, block_list: list, promo: str = "replace") -> str:
    """نسخهٔ منبع ترجمه: هم OCR، هم گروه‌بندی خطوط و هم رفتار متن تبلیغاتی."""
    raw = json.dumps({"ocr": ocr_revision(lines), "promo": promo,
                      "blocks": [[item["number"], item["lines"], item["text"]] for item in block_list]},
                     ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


@app.get("/api/jobs/{job_id}/translation-source")
def translation_source(job_id: str, promo: str = "replace") -> dict:
    """متن شماره‌گذاری‌شده؛ با تنظیم ``promo`` متن تبلیغاتی حذف یا با moonb.ir عوض می‌شود."""
    started = time.perf_counter()
    action = _check_promo(promo)
    result = get_ocr(job_id)
    lines = result["lines"]
    if len(lines) > 9999:
        raise HTTPException(400, "تعداد خطوط برای ترجمهٔ شماره‌گذاری‌شده بیش از حد مجاز است.")
    block_list = apply_promo(translation_blocks(job_id, lines), action)
    response = {"revision": blocks_revision(lines, block_list, action), "blockCount": len(block_list),
                "promo": action,
                "items": [{"number": item["number"], "text": item["text"], "tone": item["tone"],
                           "kind": item["kind"], "kindLabel": item["kindLabel"],
                           "lines": item["lines"], "bbox": item["bbox"],
                           "promo": bool(item.get("promo"))}
                          for item in block_list]}
    diagnostics.log_event(
        "translation.source.done", jobId=job_id, lineCount=len(lines), blockCount=len(block_list),
        elapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    return response


async def _get_translation_source_safe(job_id: str, promo: str) -> dict:
    if (workspace_for(job_id) / "bubbles.json").exists():
        return translation_source(job_id, promo)
    async with _ocr_lock:
        return translation_source(job_id, promo)


@app.post("/api/jobs/{job_id}/translations")
async def save_translation(job_id: str, body: TranslationInput) -> dict:
    started = time.perf_counter()
    source = await _get_translation_source_safe(job_id, _check_promo(body.promo))
    if True:
        if body.sourceRevision != source["revision"]:
            diagnostics.log_event(
                "translations.save.rejected",
                level=30,
                jobId=job_id,
                reason="stale_revision",
                expectedRevision=source["revision"],
                gotRevision=body.sourceRevision,
            )
            raise HTTPException(409, "متن OCR تغییر کرده است؛ ابتدا منبع را دوباره بارگذاری کنید.")
        if not source["items"]:
            diagnostics.log_event("translations.save.rejected", level=30, jobId=job_id, reason="empty_items")
            raise HTTPException(409, "متنی برای ترجمه وجود ندارد.")
        parsed = parse_translation(body.text, {item["number"] for item in source["items"]})
        # هر بلوک (بالن) یک متن دارد؛ برای پاک‌سازی، همان متن به همهٔ خطوط بلوک نسبت داده می‌شود.
        # اگر براکت خالی باشد (بدون متن)، متن خالی یا فاصله است ولی در خطوط پاک‌سازی ثبت می‌شود تا تمیز شود بدون اینکه متنی درج گردد.
        line_translations: dict[str, str] = {}
        blanks_set = set(parsed.blanks)
        for item in source["items"]:
            num = item["number"]
            text = parsed.translations.get(num)
            if not text and item.get("promo"):
                # شمارهٔ تبلیغاتی جا افتاده است؛ همان جانشین پیش‌فرض نوشته می‌شود.
                text = bubbles.PROMO_REPLACEMENT
                parsed.translations[num] = text
                if num in parsed.missing:
                    parsed.missing.remove(num)
            if not text and num not in blanks_set:
                continue
            # برای براکت‌های خالی، یک کاراکتر فاصله‌ای به کار می‌رود تا در خطوط پاک‌سازی لحاظ شود
            val = text if text else ' '
            for line_number in item["lines"]:
                line_translations[str(line_number)] = val
        # متن تبلیغاتیِ «حذف‌شده» شماره‌ای در فهرست ندارد (شماره‌گذاری دوباره شده)،
        # پس برای این‌که از تصویر هم پاک شود، خط‌هایش جداگانه علامت می‌خورند.
        promo_lines = sorted({line for item in translation_blocks(job_id, get_ocr(job_id)["lines"])
                              if bubbles.is_promotional(item.get("text", ""))
                              for line in item["lines"]})
        result = {"sourceRevision": source["revision"], "promo": source["promo"], "text": body.text,
                  "translations": parsed.translations, "lineTranslations": line_translations,
                  "blanks": parsed.blanks,
                  "blocks": [{"number": item["number"], "lines": item["lines"], "bbox": item["bbox"],
                              "kind": item["kind"], "tone": item["tone"]} for item in source["items"]],
                  "missing": parsed.missing,
                  "duplicates": parsed.duplicates, "unknown": parsed.unknown,
                  # خط‌های متن تبلیغاتی که در حالت «حذف» باید از تصویر پاک شوند.
                  "cleanLines": promo_lines if source["promo"] == "remove" else []}
        workspace = workspace_for(job_id)
        tmp = workspace / "translations.json.tmp"
        tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, workspace / "translations.json")
        diagnostics.log_stage(
            "STAGE_2",
            "TRANSLATIONS_SAVED",
            "Stage 2 translations parsed and saved to workspace",
            jobId=job_id,
            promo=source["promo"],
            itemCount=len(source["items"]),
            translatedCount=len(parsed.translations),
            lineTranslationCount=len(line_translations),
            missingCount=len(parsed.missing),
            missingNumbers=parsed.missing[:20],
            duplicateCount=len(parsed.duplicates),
            unknownCount=len(parsed.unknown),
            cleanLineCount=len(result["cleanLines"]),
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
        return result


def _translation_stale(job_id: str, translation: dict) -> bool:
    """آیا ترجمه با منبع فعلی هم‌خوان است؟

    نسخهٔ منبع به تنظیم «متن تبلیغاتی» (جانشینی با moonb.ir یا حذف) وابسته است؛
    پس همان تنظیمی که ترجمه با آن ذخیره شده بررسی می‌شود، وگرنه ترجمهٔ سالم هم
    «کهنه» گزارش می‌شد و پاک‌سازی/رندر با ۴۰۹ رد می‌شد. فایل‌های قدیمی که این
    فیلد را ندارند با هر دو تنظیم سنجیده می‌شوند تا بی‌دلیل کهنه نشوند.
    """
    saved = translation.get("sourceRevision")
    stored = translation.get("promo")
    promos = [stored] if stored in PROMO_ACTIONS else list(PROMO_ACTIONS)
    for promo in promos:
        try:
            revision = translation_source(job_id, promo)["revision"]
        except HTTPException as exc:
            if exc.status_code == 404:
                return True
            raise
        if saved == revision:
            return False
    return True


@app.get("/api/jobs/{job_id}/translations")
def read_translation(job_id: str) -> dict:
    workspace = workspace_for(job_id)
    try:
        result = json.loads((workspace / "translations.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HTTPException(404, "ترجمه‌ای ذخیره نشده است.") from None
    result["stale"] = _translation_stale(job_id, result)
    return result


def _render_artifacts(workspace: Path) -> list[Path]:
    """فایل‌های پیش‌نمایش رندر که با تغییر پاک‌سازی منقضی می‌شوند."""
    artifacts = [workspace / "render.png", workspace / "render-meta.json"]
    for p in workspace.glob("render-*.webp"):
        artifacts.append(p)
    return artifacts


def _drop_render(workspace: Path) -> None:
    for path in _render_artifacts(workspace):
        try:
            path.unlink()
        except FileNotFoundError:
            pass


@app.get("/api/jobs/{job_id}/clean-progress")
def get_clean_progress(job_id: str) -> dict:
    """Independent from OCR so an old completed OCR cannot fill the clean bar."""
    get_job(job_id)
    data = progress.snapshot(f"{job_id}:clean")
    return {**(data or {"fraction": 0.0, "stage": "idle", "running": False,
                       "finished": False, "error": None}), "jobId": job_id}


@contextmanager
def _clean_run(job_id: str):
    key = f"{job_id}:clean"
    progress.begin(key, "clean_prepare")
    raw_report = progress.callback(key)
    tracker = diagnostics.ProgressLogger("cleaning.job.progress", job_id, min_percent_step=10, min_seconds=8.0)

    def report_clean(fraction: float, stage: str | None = None, **extra) -> None:
        raw_report(fraction, stage, **extra)
        tracker.record(fraction, stage)

    try:
        yield report_clean
    except progress.OperationCancelled:
        progress.cancelled(key)
        diagnostics.log_event("cleaning.job.cancelled", level=30, jobId=job_id)
        raise HTTPException(409,'پردازش لغو شد.') from None
    except execution.ResourceLimitError as exc:
        progress.fail(key,str(exc),'clean_error')
        diagnostics.log_event("cleaning.job.resource_limit", level=40, jobId=job_id, error=str(exc),
                              systemMetrics=diagnostics.system_metrics())
        raise HTTPException(507,str(exc)) from None
    except BaseException as exc:
        progress.fail(key, "پاک‌سازی ناموفق بود.", "clean_error")
        diagnostics.log_exception("cleaning.job.failed", jobId=job_id, errorType=type(exc).__name__)
        raise
    else:
        progress.finish(key, "clean_done")
    finally:
        workspace=workspace_for(job_id)
        for name in ('clean.png.tmp','mask.png.tmp','clean-meta.json.tmp'):
            (workspace/name).unlink(missing_ok=True)


def _area_boxes(job_id: str) -> dict[int, list[int]]:
    state = get_job(job_id)
    return area_overrides.read(workspace_for(job_id), int(state.get("width") or 0),
                               int(state.get("height") or 0))


def _line_boxes(job_id: str) -> dict[int, list[int]]:
    """کادرهای دستی خطوط (کادرهای آبی) که کاربر جابه‌جا کرده است."""
    state = get_job(job_id)
    return ocr_geometry.read(workspace_for(job_id), int(state.get("width") or 0),
                             int(state.get("height") or 0))


def _effective_block_list(job_id: str, lines: list, block_list: list) -> list:
    """بلوک‌ها با کادر مؤثر: اجتماع خطوط جابه‌جاشده، سپس کادر دستی ناحیه.

    کادر آبی جابه‌جا شده کادر قرمز بلوکش را هم با خود می‌برد، ولی شمارهٔ بلوک‌ها،
    عضویت خطوط و کادر دستی ناحیه دست نمی‌خورند.
    """
    boxes = _line_boxes(job_id)
    if boxes:
        block_list = ocr_geometry.with_block_boxes(block_list, lines, boxes)
    return area_overrides.effective_blocks(block_list, _area_boxes(job_id))


def _drop_area_preview_cache(workspace: Path) -> None:
    """پیش‌نمایش‌هایی که کادر نواحی را نشان می‌دهند با تغییر کادر باطل می‌شوند."""
    patterns = ("ocr-preview.png", "ocr-preview-rev.txt", "clean-preview.png",
                "thumb-ocr.*", "thumb-clean-areas.*", "display-ocr-*", "display-clean-areas-*")
    for pattern in patterns:
        for path in workspace.glob(pattern):
            try:
                path.unlink()
            except OSError:
                pass


@app.post("/api/jobs/{job_id}/clean")
async def clean_job(job_id: str, body: CleanInput | None = Body(default=None)) -> dict:
    """پاک‌سازی نواحی ترجمه‌شده؛ با ``areas`` فقط ناحیه‌های انتخاب‌شده دوباره پاک می‌شوند."""
    async with _ocr_lock:
        workspace = workspace_for(job_id)
        translation = read_translation(job_id)
        if translation["stale"]:
            raise HTTPException(409, "OCR تغییر کرده است؛ ترجمه را دوباره بررسی و ذخیره کنید.")
        line_translations = translation.get("lineTranslations") or translation.get("translations") or {}
        if not translation["translations"] and not line_translations:
            source = get_ocr(job_id)
            if len(source.get("lines", [])) == 0:
                return {"jobId": job_id, "cleaned": 0, "message": "تصویر متنی برای پاک‌سازی ندارد."}
            raise HTTPException(409, "ترجمه‌ای برای پاک‌سازی وجود ندارد.")
        source = get_ocr(job_id)
        # کادرهای دستی خطوط فقط روی کپی اعمال می‌شوند؛ ترجمه، کش بلوک‌ها و شماره‌گذاری
        # همچنان با هندسهٔ اصلی OCR کار می‌کنند تا کهنه نشوند.
        lines_geo = ocr_geometry.apply(source["lines"], _line_boxes(job_id))
        areas = None
        if body is not None and body.areas is not None:
            block_list = saved_translation_blocks(job_id, source["lines"], translation)
            known = {item["number"] for item in block_list}
            unknown = [number for number in body.areas if number not in known]
            if unknown:
                raise HTTPException(400, "ناحیهٔ انتخاب‌شده در این کار وجود ندارد.")
            areas = sorted({number for number in body.areas})
            if not areas:
                raise HTTPException(400, "هیچ ناحیه‌ای برای پاک‌سازی انتخاب نشده است.")
        only = None
        base = None
        line_grow: dict[int, int] = {}
        line_shift: dict[int, tuple[int, int]] = {}
        block_list = saved_translation_blocks(job_id, source["lines"], translation)
        # متن بیرون از بالن همیشه ۱۲ پیکسل ناحیهٔ بزرگ‌تر و یک دور پاک‌سازی دوباره می‌گیرد: نقطه و
        # تکه‌های حرف روی پس‌زمینه بیرون از کادر OCR می‌مانند. عدد کاربر روی همین مبنا اضافه می‌شود.
        outside_lines: set[int] = set()
        for item in block_list:
            if item.get("kind") == "outside":
                for line in item["lines"]:
                    outside_lines.add(line)
                    line_grow[line] = cleaning.OUTSIDE_GROW
        manual_boxes = _area_boxes(job_id)
        rects = area_overrides.rects_for(
            block_list, manual_boxes, set(areas) if areas is not None else None)
        if areas is not None:
            only = {line for item in block_list if item["number"] in areas for line in item["lines"]}
            for item in block_list:
                value = max(-30, min(80, int(body.grow.get(item["number"], 0))))
                if item["number"] in areas and value:
                    for line in item["lines"]:
                        line_grow[line] = line_grow.get(line, 0) + value
                moved = body.shift.get(item["number"])
                if item["number"] in areas and moved and len(moved) == 2 and any(moved):
                    pair = (max(-400, min(400, int(moved[0]))), max(-400, min(400, int(moved[1]))))
                    for line in item["lines"]:
                        line_shift[line] = pair
            existing = workspace / "clean.png"
            if not existing.is_file():
                raise HTTPException(409, "ابتدا یک‌بار پاک‌سازی کامل را اجرا کنید.")
            base = existing
        started = time.perf_counter()
        state = get_job(job_id)
        worker_mode = os.environ.get("T4_WORKER_MODE", "process")
        profile = hardware.begin_job_profile()
        diagnostics.log_stage(
            "STAGE_3",
            "CLEAN_PIPELINE_START",
            "Stage 3 cleaning pipeline started",
            jobId=job_id,
            mode="partial_areas" if areas is not None else "full",
            areaCount=len(areas) if areas is not None else len(block_list),
            lineCount=len(source["lines"]),
            outsideLineCount=len(outside_lines),
            extraLineCount=len(translation.get("cleanLines") or []),
            width=state.get("width"),
            height=state.get("height"),
            workerMode=worker_mode,
            profile=profile["name"],
            cpuThreads=profile["cpuThreads"],
        )
        with _clean_run(job_id) as report:
            clean_started = time.perf_counter()
            try:
                if os.environ.get('T4_WORKER_MODE') == 'inline':
                    clean, mask = await run_native_safely(
                        partial(cleaning.clean_image, workspace / "source.img", lines_geo,
                                line_translations, base=base, only=only, force=base is not None, grow=line_grow, shift=line_shift,
                                repeat=outside_lines, rects=rects,
                                extra=set(translation.get("cleanLines") or []), on_progress=report))
                else:
                    clean,mask=await execution.run('clean',{
                        'path':str(workspace/'source.img'),'lines':lines_geo,
                        'translations':line_translations,'base':str(base) if base else None,
                        'only':sorted(only) if only is not None else None,'force':base is not None,'grow':line_grow,'repeat':sorted(outside_lines),'shift':{k:list(v) for k,v in line_shift.items()},
                        'rects':rects,'extra':translation.get('cleanLines') or []},workspace,f'{job_id}:clean')
                progress.check_cancelled(f'{job_id}:clean')
            except cleaning.CleaningError as exc:
                diagnostics.log_event("cleaning.job.rejected", level=30, jobId=job_id, detail=str(exc),
                                      elapsedMs=round((time.perf_counter() - started) * 1000, 1))
                raise HTTPException(400, str(exc)) from None
            clean_ms = round((time.perf_counter() - clean_started) * 1000, 1)
            save_started = time.perf_counter()
            report(0.99, "clean_save")
            try:
                clean.save(workspace / "clean.png.tmp", format="PNG")
                mask.save(workspace / "mask.png.tmp", format="PNG")
                progress.start_commit(f'{job_id}:clean')
                os.replace(workspace / "clean.png.tmp", workspace / "clean.png")
                os.replace(workspace / "mask.png.tmp", workspace / "mask.png")
            finally:
                clean.close()
                mask.close()
            stamp = {"sourceRevision": translation["sourceRevision"], "translations": translation["translations"],
                     "areas": area_overrides.digest(workspace),
                     "geometry": ocr_geometry.digest(workspace)}
            (workspace / "clean-meta.json.tmp").write_text(json.dumps(stamp, ensure_ascii=False), encoding="utf-8")
            os.replace(workspace / "clean-meta.json.tmp", workspace / "clean-meta.json")
            # پاک‌سازی تغییر کرده است؛ پیش‌نمایش رندر قبلی دیگر معتبر نیست.
            _drop_render(workspace)
            try:
                (workspace / "clean-preview.png").unlink()
            except FileNotFoundError:
                pass
            save_ms = round((time.perf_counter() - save_started) * 1000, 1)
            clean_bytes = (workspace / "clean.png").stat().st_size if (workspace / "clean.png").is_file() else None
            mask_bytes = (workspace / "mask.png").stat().st_size if (workspace / "mask.png").is_file() else None
            diagnostics.log_stage(
                "STAGE_3",
                "CLEAN_PIPELINE_DONE",
                "Stage 3 cleaning pipeline finished and saved to workspace",
                jobId=job_id,
                mode="partial_areas" if areas is not None else "full",
                areaCount=len(areas) if areas is not None else len(block_list),
                workerMode=worker_mode,
                cleanMs=clean_ms,
                saveMs=save_ms,
                totalDurationMs=round((time.perf_counter() - started) * 1000, 1),
                cleanPngBytes=clean_bytes,
                maskPngBytes=mask_bytes,
            )
            if areas is not None:
                return {"jobId": job_id, "areas": areas,
                        "message": f"پاک‌سازی {len(areas)} ناحیهٔ انتخاب‌شده دوباره انجام شد."}
            return {"jobId": job_id, "message": "پاک‌سازی آزمایشی انجام شد؛ هنوز ترجمه روی تصویر قرار نگرفته است."}


@app.get("/api/jobs/{job_id}/clean-areas")
def clean_areas(job_id: str) -> dict:
    """فهرست ناحیه‌های پاک‌سازی (هر بالن) با کادر و متن ترجمه، برای انتخاب تک‌تک."""
    translation = read_translation(job_id)
    source = get_ocr(job_id)
    block_list = saved_translation_blocks(job_id, source["lines"], translation)
    boxes = _area_boxes(job_id)
    effective = _effective_block_list(job_id, source["lines"], block_list)
    texts = translation.get("translations") or {}
    blanks_set = set(translation.get("blanks") or [])
    areas = []
    for item in effective:
        num = item["number"]
        text = str(texts.get(str(num)) or texts.get(num) or "").strip()
        is_clean_only = num in blanks_set and not text
        clean_box = item.get("area") or item.get("bbox") or []
        areas.append({"number": num, "lines": item["lines"], "bbox": item["bbox"],
                      "area": item.get("area"), "kind": item["kind"], "kindLabel": item["kindLabel"],
                      "text": text, "translated": bool(text) or is_clean_only, "cleanOnly": is_clean_only,
                      "override": boxes.get(num), "cleanBox": clean_box})
    return {"jobId": job_id, "areas": areas, "blockCount": len(areas),
            "cleaned": (workspace_for(job_id) / "clean.png").is_file()}


@app.put("/api/jobs/{job_id}/clean-areas/{number}")
def save_clean_area(job_id: str, number: int, payload: AreaBoxInput) -> dict:
    """کادر دستی اختیاری یک ناحیه را ذخیره می‌کند (None = بازگشت به خودکار)."""
    get_job(job_id)
    translation = read_translation(job_id)
    source = get_ocr(job_id)
    block_list = saved_translation_blocks(job_id, source["lines"], translation)
    by_number = {item["number"]: item for item in block_list}
    if number not in by_number:
        raise HTTPException(404, "ناحیهٔ انتخاب‌شده در این کار وجود ندارد.")
    workspace = workspace_for(job_id)
    state = get_job(job_id)
    boxes = area_overrides.read(workspace, int(state.get("width") or 0), int(state.get("height") or 0))
    if payload.box is None:
        boxes.pop(number, None)
    else:
        box = area_overrides.sanitize(payload.box, int(state.get("width") or 0), int(state.get("height") or 0))
        if box is None:
            raise HTTPException(400, "کادر ناحیه معتبر نیست (حداقل ۸×۸ پیکسل).")
        boxes[number] = box
    boxes = area_overrides.write(workspace, boxes)
    _drop_area_preview_cache(workspace)
    _drop_render(workspace)
    item = area_overrides.effective_blocks([by_number[number]], boxes)[0]
    clean_box = item.get("area") or item.get("bbox") or []
    diagnostics.log_event("area.override.saved", jobId=job_id, number=number, box=boxes.get(number))
    return {"ok": True, "number": number, "override": boxes.get(number), "cleanBox": clean_box}


@app.delete("/api/jobs/{job_id}/clean-areas/{number}")
def reset_clean_area(job_id: str, number: int) -> dict:
    """کادر دستی یک ناحیه را حذف می‌کند و کادر خودکار برمی‌گردد."""
    return save_clean_area(job_id, number, AreaBoxInput(box=None))


@app.get("/api/jobs/{job_id}/ocr-boxes")
def ocr_boxes(job_id: str) -> dict:
    """کادر مؤثر خطوط (آبی) و بلوک‌ها (قرمز) برای ویرایش دستی روی پیش‌نمایش."""
    get_job(job_id)
    source = get_ocr(job_id)
    lines = source.get("lines") or []
    if len(lines) > 9999:
        raise HTTPException(400, "تعداد خطوط برای ویرایش کادر بیش از حد مجاز است.")
    workspace = workspace_for(job_id)
    state = get_job(job_id)
    width, height = int(state.get("width") or 0), int(state.get("height") or 0)
    boxes = ocr_geometry.read(workspace, width, height)
    try:
        block_list = saved_translation_blocks(job_id, lines, read_translation(job_id))
    except HTTPException:
        block_list = translation_blocks(job_id, lines)
    effective = _effective_block_list(job_id, lines, block_list)
    owner: dict[int, int] = {}
    for item in block_list:
        for number in item.get("lines") or []:
            try:
                owner[int(number)] = int(item["number"])
            except (TypeError, ValueError):
                continue
    line_items = []
    for number, line in enumerate(lines, 1):
        box = boxes.get(number) or ocr_geometry.line_box(line)
        if box is None:
            continue
        line_items.append({
            "number": number, "block": owner.get(number), "box": box,
            "overridden": number in boxes,
            "text": str(line.get("text") or "")[:80] if isinstance(line, dict) else "",
        })
    state = get_job(job_id)
    moved = ocr_geometry.block_boxes(lines, block_list, boxes)
    manual_blocks = _area_boxes(job_id)
    block_items = [{"number": item["number"], "lines": list(item.get("lines") or []),
                    "box": item.get("bbox"), "cleanBox": item.get("area") or item.get("bbox"),
                    "overridden": item["number"] in moved or item["number"] in manual_blocks}
                   for item in effective]
    return {"jobId": job_id, "width": int(state.get("width") or 0),
            "height": int(state.get("height") or 0),
            "geometryRevision": ocr_geometry.digest(workspace),
            "lines": line_items, "blocks": block_items}


@app.put("/api/jobs/{job_id}/ocr-boxes")
def save_ocr_boxes(job_id: str, payload: OcrBoxesInput) -> dict:
    """کادرهای خط و بلوک را یک‌جا ذخیره می‌کند؛ None یعنی همان مورد خودکار شود."""
    get_job(job_id)
    source = get_ocr(job_id)
    lines = source.get("lines") or []
    workspace = workspace_for(job_id)
    if payload.geometryRevision is not None and not payload.overwrite:
        current_rev = ocr_geometry.digest(workspace)
        if payload.geometryRevision != current_rev:
            raise HTTPException(409, "کادرهای این صفحه تغییر کرده‌اند؛ ابتدا نسخهٔ تازه را بارگذاری کنید.")
    state = get_job(job_id)
    width, height = int(state.get("width") or 0), int(state.get("height") or 0)
    boxes = ocr_geometry.read(workspace, width, height)
    manual_blocks = _area_boxes(job_id)
    for number, value in payload.lines.items():
        if number < 1 or number > len(lines):
            raise HTTPException(400, f"خط {number} در این کار وجود ندارد.")
        if value is None:
            boxes.pop(number, None)
            continue
        box = ocr_geometry.sanitize(value, width, height)
        if box is None:
            raise HTTPException(400, "کادر خط معتبر نیست (حداقل ۸×۸ پیکسل).")
        boxes[number] = box
    if payload.blocks:
        try:
            block_list = saved_translation_blocks(job_id, lines, read_translation(job_id))
        except HTTPException:
            block_list = translation_blocks(job_id, lines)
        known_blocks = {int(item["number"]) for item in block_list}
        for number, value in payload.blocks.items():
            if number not in known_blocks:
                raise HTTPException(400, f"ناحیهٔ {number} در این کار وجود ندارد.")
            if value is None:
                manual_blocks.pop(number, None)
                continue
            box = ocr_geometry.sanitize(value, width, height)
            if box is None:
                raise HTTPException(400, "کادر ناحیه معتبر نیست (حداقل ۸×۸ پیکسل).")
            manual_blocks[number] = box
    boxes = ocr_geometry.write(workspace, boxes)
    if payload.blocks:
        manual_blocks = area_overrides.write(workspace, manual_blocks)
    # کادر نو روی پیش‌نمایش‌ها و تصویر پاک‌شده اثر دارد، نه روی OCR یا ترجمه.
    _drop_area_preview_cache(workspace)
    _drop_render(workspace)
    diagnostics.log_event("ocr.geometry.saved", jobId=job_id, count=len(boxes), blockCount=len(manual_blocks))
    return {"ok": True, "jobId": job_id,
            "boxes": {str(key): value for key, value in boxes.items()},
            "blockBoxes": {str(key): value for key, value in manual_blocks.items()},
            "geometryRevision": ocr_geometry.digest(workspace)}


@app.delete("/api/jobs/{job_id}/ocr-boxes")
def reset_ocr_boxes(job_id: str) -> dict:
    """همهٔ کادرهای دستی خطوط را به هندسهٔ خودکار برمی‌گرداند."""
    get_job(job_id)
    workspace = workspace_for(job_id)
    ocr_geometry.write(workspace, {})
    _drop_area_preview_cache(workspace)
    _drop_render(workspace)
    diagnostics.log_event("ocr.geometry.reset", jobId=job_id)
    return {"ok": True, "jobId": job_id, "boxes": {},
            "geometryRevision": ocr_geometry.digest(workspace)}


@app.get("/api/jobs/{job_id}/clean")
def get_clean(job_id: str):
    workspace = workspace_for(job_id)
    path = workspace / "clean.png"
    if not path.is_file():
        raise HTTPException(404, "تصویر پاک‌شده موجود نیست.")
    if (workspace / "translations.json").is_file() and (workspace / "clean-meta.json").is_file():
        try:
            stamp = json.loads((workspace / "clean-meta.json").read_text(encoding="utf-8"))
            translation = read_translation(job_id)
            if not stamp.get("manual") and (translation["stale"] or not _clean_stamp_matches(workspace, translation)):
                raise HTTPException(409, "ترجمه، OCR یا کادر نواحی تغییر کرده است؛ دوباره پاک‌سازی کنید.")
        except HTTPException:
            raise
        except Exception:
            pass
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})


_JOB_EDIT_LOCKS_GUARD = threading.Lock()
_JOB_EDIT_LOCKS: dict[str, threading.Lock] = {}


def _job_edit_lock(job_id: str) -> threading.Lock:
    with _JOB_EDIT_LOCKS_GUARD:
        lock = _JOB_EDIT_LOCKS.get(job_id)
        if lock is None:
            lock = threading.Lock()
            _JOB_EDIT_LOCKS[job_id] = lock
        return lock


def _safe_zip_filename(raw: str, fallback: str = "t4-batch-webp.zip") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9 ._()-]+", "", str(raw or "")).strip(" .")
    if not cleaned:
        return fallback
    if not cleaned.lower().endswith(".zip"):
        cleaned = f"{cleaned}.zip"
    return cleaned[:120]


def _chapter_zip_filename(ch: dict) -> str:
    num = ch.get("chapterNumber")
    if num is not None:
        try:
            fnum = float(num)
            label = str(int(fnum)) if fnum.is_integer() else str(fnum)
            return f"Chapter {label}.zip"
        except (TypeError, ValueError):
            pass
    name = str(ch.get("name") or "").strip()
    ascii_name = re.sub(r"[^A-Za-z0-9 ._()-]+", "", name).strip(" .")
    if ascii_name:
        return f"{ascii_name}.zip"
    return "Chapter 1.zip"


@app.post("/api/jobs/{job_id}/manual-clean")
def manual_clean(job_id: str, body: ManualCleanInput):
    """پاک‌سازی و ترمیم دستی با قلم‌مو یا کادر انتخابی روی تصویر."""
    with _job_edit_lock(job_id):
        return _manual_clean_impl(job_id, body)


def _manual_clean_impl(job_id: str, body: ManualCleanInput):
    import base64
    from io import BytesIO
    import cv2
    import numpy as np

    workspace = workspace_for(job_id)
    if not workspace.is_dir():
        raise HTTPException(404, "کار یافت نشد.")

    base_path = workspace / "clean.png"
    if not base_path.is_file():
        base_path = workspace / "source.img"
    if not base_path.is_file():
        raise HTTPException(404, "تصویر مبدأ یافت نشد.")

    with Image.open(base_path) as img:
        img_rgb = img.convert("RGB")
        w, h = img_rgb.size
        arr_rgb = np.array(img_rgb)

    scale_x = (w / body.view_size[0]) if (body.view_size and len(body.view_size) >= 2 and body.view_size[0] > 0) else 1.0
    scale_y = (h / body.view_size[1]) if (body.view_size and len(body.view_size) >= 2 and body.view_size[1] > 0) else 1.0

    logger.info("manual_clean on %s: actual=(%d, %d), view_size=%s, scale=(%.3f, %.3f)",
                job_id, w, h, body.view_size, scale_x, scale_y)

    if body.patch:
        tb = body.patch.target_box
        sb = body.patch.source_box
        if len(tb) >= 4 and len(sb) >= 4:
            tx0, ty0, tx1, ty1 = [int(v) for v in tb[:4]]
            sx0, sy0, sx1, sy1 = [int(v) for v in sb[:4]]

            tx0, tx1 = int(round(tx0 * scale_x)), int(round(tx1 * scale_x))
            ty0, ty1 = int(round(ty0 * scale_y)), int(round(ty1 * scale_y))
            sx0, sx1 = int(round(sx0 * scale_x)), int(round(sx1 * scale_x))
            sy0, sy1 = int(round(sy0 * scale_y)), int(round(sy1 * scale_y))

            tx0, tx1 = max(0, min(tx0, tx1)), min(w, max(tx0, tx1))
            ty0, ty1 = max(0, min(ty0, ty1)), min(h, max(ty0, ty1))
            sx0, sx1 = max(0, min(sx0, sx1)), min(w, max(sx0, sx1))
            sy0, sy1 = max(0, min(sy0, sy1)), min(h, max(sy0, sy1))

            tw, th = tx1 - tx0, ty1 - ty0
            sw, sh = sx1 - sx0, sy1 - sy0

            if tw > 0 and th > 0 and sw > 0 and sh > 0:
                # پشتیبان‌گیری برای قابلیت بازگردانی (Undo)
                shutil.copyfile(base_path, workspace / "clean.png.bak")

                source_patch = arr_rgb[sy0:sy1, sx0:sx1]
                if (sw, sh) != (tw, th):
                    interp = cv2.INTER_AREA if (sw > tw or sh > th) else cv2.INTER_CUBIC
                    source_patch = cv2.resize(source_patch, (tw, th), interpolation=interp)

                feather = 2
                mask_patch = np.ones((th, tw), dtype=np.float32)
                for i in range(feather):
                    alpha = (i + 1) / (feather + 1)
                    if ty0 > 0:
                        mask_patch[i, :] = np.minimum(mask_patch[i, :], alpha)
                    if ty1 < h:
                        mask_patch[th - 1 - i, :] = np.minimum(mask_patch[th - 1 - i, :], alpha)
                    if tx0 > 0:
                        mask_patch[:, i] = np.minimum(mask_patch[:, i], alpha)
                    if tx1 < w:
                        mask_patch[:, tw - 1 - i] = np.minimum(mask_patch[:, tw - 1 - i], alpha)

                mask_patch = mask_patch[..., None]
                orig_target = arr_rgb[ty0:ty1, tx0:tx1].astype(np.float32)
                blended = orig_target * (1.0 - mask_patch) + source_patch.astype(np.float32) * mask_patch
                arr_rgb[ty0:ty1, tx0:tx1] = np.clip(blended, 0, 255).astype(np.uint8)

                out_img = Image.fromarray(arr_rgb)
                out_img.save(workspace / "clean.png.tmp", format="PNG")
                os.replace(workspace / "clean.png.tmp", workspace / "clean.png")

                if (workspace / "translations.json").is_file():
                    try:
                        translation = read_translation(job_id)
                        stamp = {"sourceRevision": translation["sourceRevision"], "translations": translation["translations"],
                                 "manual": True, "areas": area_overrides.digest(workspace)}
                        (workspace / "clean-meta.json").write_text(json.dumps(stamp, ensure_ascii=False), encoding="utf-8")
                    except Exception:
                        pass

                _drop_render(workspace)
                try:
                    (workspace / "clean-preview.png").unlink()
                except FileNotFoundError:
                    pass

                return {"ok": True, "jobId": job_id, "modified": True}

    mask = np.zeros((h, w), dtype=np.uint8)

    if body.boxes:
        for box in body.boxes:
            if len(box) >= 4:
                x0, y0, x1, y1 = [int(v) for v in box[:4]]
                x0, x1 = int(round(x0 * scale_x)), int(round(x1 * scale_x))
                y0, y1 = int(round(y0 * scale_y)), int(round(y1 * scale_y))
                x0, x1 = max(0, min(x0, x1)), min(w, max(x0, x1))
                y0, y1 = max(0, min(y0, y1)), min(h, max(y0, y1))
                if x1 > x0 and y1 > y0:
                    mask[y0:y1, x0:x1] = 255

    if body.mask_base64:
        raw_b64 = body.mask_base64
        if "," in raw_b64:
            raw_b64 = raw_b64.split(",", 1)[1]
        try:
            mask_bytes = base64.b64decode(raw_b64)
            with Image.open(BytesIO(mask_bytes)) as mask_img:
                if mask_img.mode in ("RGBA", "LA"):
                    alpha = np.array(mask_img.split()[-1])
                    m_arr = np.where(alpha > 10, 255, 0).astype(np.uint8)
                else:
                    m_arr = np.array(mask_img.convert("L"))
                    m_arr = np.where(m_arr > 10, 255, 0).astype(np.uint8)
                if m_arr.shape != (h, w):
                    m_arr = cv2.resize(m_arr, (w, h), interpolation=cv2.INTER_NEAREST)
                mask = np.bitwise_or(mask, m_arr)
        except Exception as exc:
            logger.warning("Failed to decode mask_base64: %s", exc)

    if not mask.any():
        return {"ok": True, "jobId": job_id, "modified": False}

    # پشتیبان‌گیری برای قابلیت بازگردانی (Undo)
    shutil.copyfile(base_path, workspace / "clean.png.bak")

    ys, xs = np.where(mask > 0)
    y0, y1 = int(ys.min()), int(ys.max() + 1)
    x0, x1 = int(xs.min()), int(xs.max() + 1)

    pad = 32
    cy0, cy1 = max(0, y0 - pad), min(h, y1 + pad)
    cx0, cx1 = max(0, x0 - pad), min(w, x1 + pad)
    crop_img = arr_rgb[cy0:cy1, cx0:cx1]
    crop_mask = mask[cy0:cy1, cx0:cx1]

    repaired = None
    if inpaint.available():
        try:
            repaired = inpaint._tiled_fill(np, cv2, crop_img, crop_mask)
        except Exception as exc:
            logger.warning("Inpaint tiled fill failed, falling back to cv2: %s", exc)
    if repaired is None:
        repaired = cv2.inpaint(crop_img, crop_mask, inpaintRadius=5, flags=cv2.INPAINT_TELEA)

    arr_rgb[cy0:cy1, cx0:cx1] = repaired
    out_img = Image.fromarray(arr_rgb)
    out_img.save(workspace / "clean.png.tmp", format="PNG")
    os.replace(workspace / "clean.png.tmp", workspace / "clean.png")

    if (workspace / "translations.json").is_file():
        try:
            translation = read_translation(job_id)
            stamp = {"sourceRevision": translation["sourceRevision"], "translations": translation["translations"],
                     "manual": True, "areas": area_overrides.digest(workspace)}
            (workspace / "clean-meta.json").write_text(json.dumps(stamp, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

    _drop_render(workspace)
    try:
        (workspace / "clean-preview.png").unlink()
    except FileNotFoundError:
        pass

    return {"ok": True, "jobId": job_id, "modified": True}


@app.post("/api/jobs/{job_id}/manual-clean/undo")
def manual_clean_undo(job_id: str):
    """بازگردانی آخرین تغییر دستی."""
    with _job_edit_lock(job_id):
        workspace = workspace_for(job_id)
        bak = workspace / "clean.png.bak"
        if not bak.is_file():
            raise HTTPException(400, "تغییری برای بازگردانی وجود ندارد.")

        shutil.copyfile(bak, workspace / "clean.png")
        bak.unlink()
        _drop_render(workspace)
        try:
            (workspace / "clean-preview.png").unlink()
        except FileNotFoundError:
            pass

        return {"ok": True, "restored": True}


@app.post("/api/jobs/{job_id}/manual-text")
def manual_text(job_id: str, body: ManualTextInput):
    """درج دستی متن فارسی با فونت، اندازه و چیدمان دلخواه روی تصویر."""
    with _job_edit_lock(job_id):
        return _manual_text_impl(job_id, body)


def _manual_text_impl(job_id: str, body: ManualTextInput):
    workspace = workspace_for(job_id)
    if not workspace.is_dir():
        raise HTTPException(404, "کار یافت نشد.")

    text = (body.text or "").strip()
    if not text:
        raise HTTPException(400, "متن نمی‌تواند خالی باشد.")
    if not body.box or len(body.box) < 4:
        raise HTTPException(400, "کادر درج متن نامعتبر است.")

    base_path = workspace / "clean.png"
    if not base_path.is_file():
        base_path = workspace / "source.img"
    if not base_path.is_file():
        raise HTTPException(404, "تصویر مبدأ یافت نشد.")

    with Image.open(base_path) as img:
        img_rgb = img.convert("RGB")
        w, h = img_rgb.size

    scale_x = (w / body.view_size[0]) if (body.view_size and len(body.view_size) >= 2 and body.view_size[0] > 0) else 1.0
    scale_y = (h / body.view_size[1]) if (body.view_size and len(body.view_size) >= 2 and body.view_size[1] > 0) else 1.0

    bx0, by0, bx1, by1 = [int(v) for v in body.box[:4]]
    bx0, bx1 = int(round(bx0 * scale_x)), int(round(bx1 * scale_x))
    by0, by1 = int(round(by0 * scale_y)), int(round(by1 * scale_y))
    bx0, bx1 = max(0, min(bx0, bx1)), min(w, max(bx0, bx1))
    by0, by1 = max(0, min(by0, by1)), min(h, max(by0, by1))
    box_w, box_h = bx1 - bx0, by1 - by0

    if box_w < 6 or box_h < 6:
        raise HTTPException(400, "کادر انتخابی برای درج متن بسیار کوچک است.")

    # پشتیبان‌گیری برای قابلیت بازگردانی (Undo)
    shutil.copyfile(base_path, workspace / "clean.png.bak")

    # پیدا کردن مسیر فونت
    font_path_str: str | None = None
    if body.font_id:
        for f_item in fonts.list_fonts():
            if f_item.get("id") == body.font_id or f_item.get("name") == body.font_id:
                font_path_str = f_item.get("path")
                break

    draw = ImageDraw.Draw(img_rgb)
    user_size = int(round((body.font_size or 0) * scale_y)) if body.font_size else 0

    if user_size >= 8:
        font = rendering._font(user_size, font_path_str)
        lines = rendering.wrap_text(text, font, box_w)
    else:
        font, lines = rendering._fit(text, box_w, box_h, font_path_str)

    if not font or not lines:
        font = rendering._font(max(12, int(box_h * 0.4)), font_path_str)
        lines = rendering.wrap_text(text, font, box_w)

    def _parse_color(c_str: str | None, default):
        if not c_str:
            return default
        c = c_str.strip()
        if c.startswith("#") and len(c) in (4, 7):
            try:
                if len(c) == 4:
                    return (int(c[1] * 2, 16), int(c[2] * 2, 16), int(c[3] * 2, 16))
                return (int(c[1:3], 16), int(c[3:5], 16), int(c[5:7], 16))
            except ValueError:
                return default
        return default

    fill_color = _parse_color(body.color, (20, 20, 20))
    stroke_color = _parse_color(body.stroke_color, (255, 255, 255) if fill_color[0] < 128 else (20, 20, 20))
    raw_stroke_w = body.stroke_width if body.stroke_width is not None else 2
    stroke_w = int(round(raw_stroke_w * (scale_x + scale_y) / 2)) if raw_stroke_w > 0 else 0

    metrics = rendering._line_metrics(draw, lines, font)
    line_height = max(1.0, max(h_val for _, _, _, h_val in metrics) * 1.24) if metrics else 20.0
    block_height = line_height * len(lines)
    start_y = by0 + (box_h - block_height) / 2
    center_x = bx0 + box_w / 2

    angle = float(body.angle or 0.0)
    use_layer = abs(angle) > 0.1
    text_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0)) if use_layer else None
    text_draw = ImageDraw.Draw(text_layer) if text_layer is not None else draw

    align = (body.align or "center").lower()
    for index, line in enumerate(lines):
        ink_left, ink_top, ink_width, ink_height = metrics[index]
        if align == "right":
            target_left = bx1 - ink_width - 4
        elif align == "left":
            target_left = bx0 + 4
        else:
            target_left = center_x - ink_width / 2

        target_top = start_y + index * line_height + (line_height - ink_height) / 2
        rendering.draw_text(
            text_draw,
            (target_left - ink_left, target_top - ink_top),
            line,
            font,
            fill=(*fill_color, 255) if use_layer else fill_color,
            stroke_width=stroke_w,
            stroke_fill=((*stroke_color, 255) if use_layer else stroke_color) if stroke_w > 0 else None,
        )

    if text_layer is not None:
        rotated = text_layer.rotate(-angle, center=(center_x, by0 + box_h / 2), resample=Image.BICUBIC)
        img_rgb.paste(rotated, (0, 0), rotated)

    img_rgb.save(workspace / "clean.png.tmp", format="PNG")
    os.replace(workspace / "clean.png.tmp", workspace / "clean.png")

    if (workspace / "translations.json").is_file():
        try:
            translation = read_translation(job_id)
            meta = {
                "sourceRevision": translation["sourceRevision"],
                "translations": translation["translations"],
                "manual": True,
                "areas": area_overrides.digest(workspace),
            }
            (workspace / "clean-meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

    _drop_render(workspace)
    try:
        (workspace / "clean-preview.png").unlink()
    except FileNotFoundError:
        pass
    for f in workspace.glob("display-clean-*.webp"):
        try:
            f.unlink()
        except OSError:
            pass
    for f in workspace.glob("display-clean-*.json"):
        try:
            f.unlink()
        except OSError:
            pass

    logger.info("manual_text on %s: text='%s', box=%s, font=%s, size=%s", job_id, text, body.box, body.font_id, body.font_size)
    return {"ok": True, "jobId": job_id, "status": "ok"}


def _font_paths() -> dict:
    """فونت هر دستهٔ بالن از فونت‌های نصب‌شده انتخاب می‌شود؛ در نبود آن، وزیرمتن."""
    font_paths = {}
    for kind, info in fonts.resolve_map().items():
        if info.get("font"):
            font_paths[kind] = info["font"]["path"]
    return font_paths


def _font_files() -> dict[str, str]:
    """نگاشت شناسهٔ فونت به مسیر فایل؛ برای فونتِ دستیِ هر متن."""
    return {font["id"]: font["path"] for font in fonts.list_fonts()
            if font.get("id") and font.get("path")}


def _render_files(clean_path: Path, translation: dict, blocks: list,
                  image_path: Path, meta_path: Path, layout: dict | None = None, on_progress=None) -> int:
    """رندر در نخ کارگر انجام می‌شود؛ هر بلوک (بالن) یک متن فارسی می‌گیرد.

    کادر بلوک‌ها تازه از نتیجهٔ تشخیص بالن خوانده می‌شود (نه از نسخهٔ ذخیره‌شده در
    translations.json) تا اصلاح هندسه روی کارهای قبلی هم اثر بگذارد.
    """
    started = time.perf_counter()
    font_paths = _font_paths()
    with Image.open(clean_path) as base:
        rendered, drawn = rendering.render_blocks(base, blocks, translation["translations"],
                                                 font_paths, layout, _font_files(), on_progress=on_progress)
    render_ms = round((time.perf_counter() - started) * 1000, 1)
    save_started = time.perf_counter()
    rendering.emit_progress(on_progress, 0.92, "render_save")
    tmp = image_path.with_name(image_path.name + ".tmp")
    try:
        rendered.save(tmp, format="PNG")
        os.replace(tmp, image_path)
    finally:
        rendered.close()
        if tmp.exists():
            tmp.unlink()
    meta_tmp = meta_path.with_name(meta_path.name + ".tmp")
    meta_tmp.write_text(json.dumps({"drawn": drawn,
                                    "layout": layouts.signature(layout or {})},
                                   ensure_ascii=False), encoding="utf-8")
    os.replace(meta_tmp, meta_path)
    rendering.emit_progress(on_progress, 0.98, "render_save")
    save_ms = round((time.perf_counter() - save_started) * 1000, 1)
    diagnostics.log_event(
        "rendering.files.done",
        drawn=drawn,
        blockCount=len(blocks),
        renderMs=render_ms,
        saveMs=save_ms,
        elapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    return drawn


def _render_layout_matches(workspace: Path) -> bool:
    """آیا پیش‌نمایش فعلی با چیدمانِ ذخیره‌شده ساخته شده است؟"""
    try:
        stamp = json.loads((workspace / "render-meta.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return False
    if not isinstance(stamp, dict):
        # نسخهٔ قدیمی فقط تعداد ترسیم را ذخیره می‌کرد؛ چیدمان دستی هم نداشت.
        return not layouts.read(workspace)
    return stamp.get("layout") == layouts.signature(layouts.read(workspace))


def _clean_stamp_matches(workspace: Path, translation: dict) -> bool:
    try:
        stamp = json.loads((workspace / "clean-meta.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return False
    if not isinstance(stamp, dict):
        return False
    if (
        stamp.get("sourceRevision") != translation.get("sourceRevision")
        or stamp.get("translations") != translation.get("translations")
    ):
        return False
    current_areas = area_overrides.digest(workspace)
    stored_areas = stamp.get("areas")
    if stored_areas != current_areas and not (stored_areas is None and not current_areas):
        return False
    # کادر آبیِ جابه‌جاشده هم تصویر پاک‌شده را کهنه می‌کند.
    current_geometry = ocr_geometry.digest(workspace)
    stored_geometry = stamp.get("geometry")
    if stored_geometry is None and not current_geometry:
        return True
    return stored_geometry == current_geometry


@app.post("/api/jobs/{job_id}/render")
async def render_job(job_id: str) -> dict:
    """ترجمهٔ فارسی را روی تصویر پاک‌شده می‌نویسد (رندر آزمایشی با فونت وزیرمتن)."""
    async with _ocr_lock:
        workspace = workspace_for(job_id)
        translation = read_translation(job_id)
        if translation["stale"]:
            raise HTTPException(409, "OCR تغییر کرده است؛ ترجمه را دوباره بررسی و ذخیره کنید.")
        if not translation["translations"]:
            source = get_ocr(job_id)
            if len(source.get("lines", [])) == 0:
                return {"jobId": job_id, "drawn": 0, "message": "تصویر متنی برای نمایش ندارد."}
            raise HTTPException(409, "ترجمه‌ای برای نمایش روی تصویر وجود ندارد.")
        if not (workspace / "clean.png").is_file() or not _clean_stamp_matches(workspace, translation):
            raise HTTPException(409, "ابتدا پاک‌سازی را با همین ترجمه اجرا کنید.")
        source = get_ocr(job_id)
        state = get_job(job_id)
        started = time.perf_counter()
        key=f'{job_id}:render'
        worker_mode = os.environ.get("T4_WORKER_MODE", "process")
        profile = hardware.begin_job_profile()
        layout_data = layouts.read(workspace)
        progress.begin(key,'render_plan')
        raw_report = progress.callback(key)
        tracker = diagnostics.ProgressLogger("rendering.job.progress", job_id, min_percent_step=15, min_seconds=8.0)

        def report_render(fraction: float, stage: str | None = None, **extra) -> None:
            raw_report(fraction, stage, **extra)
            tracker.record(fraction, stage)

        try:
            blocks = saved_translation_blocks(job_id, source["lines"], translation)
            diagnostics.log_stage(
                "STAGE_4",
                "RENDER_PIPELINE_START",
                "Stage 4 rendering pipeline started",
                jobId=job_id,
                blockCount=len(blocks),
                layoutOverrides=len(layout_data),
                width=state.get("width"),
                height=state.get("height"),
                workerMode=worker_mode,
                profile=profile["name"],
                raqm=rendering.has_raqm(),
            )
            if os.environ.get('T4_WORKER_MODE') == 'inline':
                drawn = await run_native_safely(
                    partial(
                        _render_files,
                        workspace / "clean.png",
                        translation,
                        blocks,
                        workspace / "render.png",
                        workspace / "render-meta.json",
                        layout_data,
                        on_progress=report_render,
                    )
                )
            else:
                result=await execution.run('render',{'path':str(workspace/'clean.png'),
                    'translation':translation,'blocks':blocks,'layout':layout_data},
                    workspace,key)
                drawn=result['drawn']
            progress.check_cancelled(key)
        except progress.OperationCancelled:
            progress.cancelled(key)
            diagnostics.log_event("rendering.job.cancelled", level=30, jobId=job_id,
                                  elapsedMs=round((time.perf_counter() - started) * 1000, 1))
            raise HTTPException(409,'پردازش لغو شد.') from None
        except execution.ResourceLimitError as exc:
            progress.fail(key,str(exc),'render_error')
            diagnostics.log_event("rendering.job.resource_limit", level=40, jobId=job_id, error=str(exc),
                                  elapsedMs=round((time.perf_counter() - started) * 1000, 1),
                                  systemMetrics=diagnostics.system_metrics())
            raise HTTPException(507,str(exc)) from None
        except rendering.RenderError as exc:
            progress.fail(key,str(exc),'render_error')
            diagnostics.log_event("rendering.job.rejected", level=30, jobId=job_id, detail=str(exc),
                                  elapsedMs=round((time.perf_counter() - started) * 1000, 1))
            raise HTTPException(400, str(exc)) from None
        except Exception as exc:
            progress.fail(key,'رندر ناموفق بود.','render_error')
            diagnostics.log_exception(
                "rendering.job.failed",
                jobId=job_id,
                errorType=type(exc).__name__,
                error=str(exc),
                elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            )
            raise HTTPException(500, "نمایش ترجمه روی تصویر ناموفق بود.") from None
        progress.finish(key,'render_done')
        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        render_bytes = (workspace / "render.png").stat().st_size if (workspace / "render.png").is_file() else None
        diagnostics.log_event("rendering.done", jobId=job_id, drawn=drawn,
                              blockCount=len(blocks), raqm=rendering.has_raqm(),
                              layoutOverrides=len(layout_data),
                              renderPngBytes=render_bytes, elapsedMs=elapsed_ms)
        diagnostics.log_stage(
            "STAGE_4",
            "RENDER_PIPELINE_DONE",
            "Stage 4 rendering pipeline finished and saved to workspace",
            jobId=job_id,
            drawn=drawn,
            blockCount=len(blocks),
            layoutOverrides=len(layout_data),
            workerMode=worker_mode,
            renderPngBytes=render_bytes,
            totalDurationMs=elapsed_ms,
        )
        return {"jobId": job_id, "drawn": drawn,
                "message": "ترجمهٔ فارسی روی پیش‌نمایش قرار گرفت؛ این خروجی هنوز آزمایشی است."}


def _fresh_render(job_id: str) -> Path:
    """مسیر خروجی نهایی، فقط اگر با ترجمه و چیدمانِ فعلی هم‌خوان باشد."""
    workspace = workspace_for(job_id)
    path = workspace / "render.png"
    if not path.is_file():
        ocr_path = workspace / "ocr.json"
        if ocr_path.is_file():
            try:
                ocr_data = json.loads(ocr_path.read_text(encoding="utf-8"))
                if len(ocr_data.get("lines", [])) == 0:
                    source_path = workspace / "source.img"
                    if source_path.is_file():
                        return source_path
            except Exception:
                pass
        try:
            translation = read_translation(job_id)
            if not translation.get("translations"):
                source_path = workspace / "source.img"
                if source_path.is_file():
                    return source_path
        except Exception:
            pass
        raise HTTPException(404, "پیش‌نمایش ترجمه موجود نیست.")
    try:
        translation = read_translation(job_id)
    except HTTPException:
        raise HTTPException(409, "ترجمه تغییر کرده است؛ دوباره نمایش را اجرا کنید.") from None
    if translation["stale"] or not _clean_stamp_matches(workspace, translation):
        raise HTTPException(409, "ترجمه یا پاک‌سازی تغییر کرده است؛ دوباره نمایش را اجرا کنید.")
    if not _render_layout_matches(workspace):
        raise HTTPException(409, "چیدمان متن تغییر کرده است؛ دوباره نمایش را اجرا کنید.")
    return path


@app.get("/api/jobs/{job_id}/render")
def get_render(job_id: str):
    path = _fresh_render(job_id)
    workspace = workspace_for(job_id)
    media_type = "image/png" if path.name == "render.png" else source_media_type(workspace)
    return FileResponse(path, media_type=media_type, headers={"Cache-Control": "no-store"})


WEBP_QUALITY_MIN = 60
WEBP_QUALITY_MAX = 95
WEBP_QUALITY_DEFAULT = 90


def _write_webp(source: Path, target: Path, quality: int) -> None:
    """خروجی نهایی (PNG) را به WebP تبدیل و اتمی ذخیره می‌کند."""
    with Image.open(source) as opened:
        image = opened.convert("RGB")
        tmp = target.with_name(target.name + ".tmp")
        try:
            image.save(tmp, format="WEBP", quality=quality, method=6)
            os.replace(tmp, target)
        finally:
            image.close()
            if tmp.exists():
                tmp.unlink()


@app.get("/api/jobs/{job_id}/render.webp")
async def download_render_webp(job_id: str, quality: int = WEBP_QUALITY_DEFAULT):
    """همان خروجی نهایی، تبدیل‌شده به WebP و آمادهٔ دانلود (نه نمایش در مرورگر)."""
    path = _fresh_render(job_id)
    quality = max(WEBP_QUALITY_MIN, min(WEBP_QUALITY_MAX, quality))
    workspace = workspace_for(job_id)
    image_path = workspace / f"render-{quality}.webp"
    meta_path = workspace / f"render-{quality}.json"
    stat = path.stat()
    stamp = {"size": stat.st_size, "mtimeNs": stat.st_mtime_ns, "quality": quality}
    try:
        cached = json.loads(meta_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        cached = None
    if cached != stamp or not image_path.is_file():
        started = time.perf_counter()
        try:
            await run_native_safely(_write_webp, path, image_path, quality)
        except Exception as exc:
            diagnostics.log_exception("render.webp.failed", jobId=job_id, quality=quality,
                                      errorType=type(exc).__name__, error=str(exc))
            raise HTTPException(500, "تبدیل خروجی به WebP ناموفق بود.") from None
        meta_tmp = meta_path.with_name(meta_path.name + ".tmp")
        meta_tmp.write_text(json.dumps(stamp), encoding="utf-8")
        os.replace(meta_tmp, meta_path)
        diagnostics.log_event(
            "render.webp.done",
            jobId=job_id,
            quality=quality,
            outputBytes=image_path.stat().st_size if image_path.is_file() else None,
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
    return FileResponse(
        image_path, media_type="image/webp",
        headers={"Cache-Control": "no-store",
                 "Content-Disposition": f'attachment; filename="t4-{job_id}.webp"'})


SEAM_PX = 24   # خطی که تا این فاصله از لبهٔ بالا/پایین باشد، احتمالاً از مرز دو صفحه بریده شده


class BatchExportItem(BaseModel):
    jobId: str
    name: str = ""
    # برش از خروجی کار؛ خالی یعنی کل تصویر.
    top: int | None = None
    bottom: int | None = None
    # فایلی که از چند تکه (از کارهای مختلف) زیر هم ساخته می‌شود: [{jobId, top, bottom, source?}, ...]
    pieces: list[dict] | None = None
    # صفحهٔ بدون متن: خروجی همان تصویر اصلی است (ترجمه و درجی در کار نیست).
    source: bool = False


class BatchExportInput(BaseModel):
    """خروجی دسته‌ای: فهرست کارها (به ترتیب صفحه) و نام فایل هر کدام."""

    jobIds: list[str] = Field(default_factory=list, max_length=500)
    names: list[str] = Field(default_factory=list, max_length=500)
    items: list[BatchExportItem] = Field(default_factory=list, max_length=1000)
    quality: int = WEBP_QUALITY_DEFAULT
    # الگوی سایت چپتر: نام پوشه (مثلاً «3»)؛ خالی یعنی ZIP سادهٔ تخت.
    folder: str = ""


def _clean_file_stem(raw: str, index: int) -> str:
    return "".join(ch for ch in Path(raw).stem if ch not in r'\/:*?"<>|').strip() or f"{index + 1:03d}"


def _site_folder(raw: str) -> str:
    """نام پوشهٔ چپتر در الگوی سایت؛ کاراکترهای ایراددار حذف و طول کوتاه می‌شود."""
    return "".join(ch for ch in (raw or "").strip() if ch not in r'\/:*?"<>|').strip(". ")[:40]


# سقف‌های اپلود سایت: ۵۰۰ تصویر و ۲۰۰ مگابایت ZIP.
SITE_IMAGE_LIMIT = 500
SITE_ZIP_BYTES = 200 * 1024 * 1024


def _site_warnings(folder: str, count: int, size: int) -> list[str]:
    """هشدارهای محدودیت سایت؛ فقط برای خروجی الگوی چپتر معنی دارد."""
    if not folder:
        return []
    warnings = []
    if count > SITE_IMAGE_LIMIT:
        warnings.append(f"{count} تصویر در این چپتر است؛ سایت تا {SITE_IMAGE_LIMIT} تصویر در هر چپتر می‌پذیرد.")
    if size > SITE_ZIP_BYTES:
        warnings.append(f"ZIP حدود {size / 1024 / 1024:.0f} مگابایت شد؛ سقف سایت ۲۰۰ مگابایت برای هر ZIP است.")
    return warnings


def _export_items(body: "BatchExportInput") -> list["BatchExportItem"]:
    """فهرست کارهای خروجی؛ شکل قدیمی (jobIds/names) هم پذیرفته می‌شود."""
    items = list(body.items) or [
        BatchExportItem(jobId=job_id, name=body.names[i] if i < len(body.names) else "")
        for i, job_id in enumerate(body.jobIds)]
    if not items:
        raise HTTPException(400, "کاری برای خروجی انتخاب نشده است.")
    return items


def _export_page_image(job_id: str, source: bool, name: str, stale: list[str]) -> Path:
    """تصویر یک صفحه برای خروجی؛ اگر درج تازه نباشد، بهترین نسخهٔ موجود.

    یک صفحهٔ کهنه (چیدمان یا ترجمه عوض شده، یا درج اجرا نشده) نباید کل خروجی فصل را
    بشکند؛ همان `render.png` موجود و در نبودش تصویر اصلی برمی‌گردد و نام صفحه در
    `stale` ثبت می‌شود تا رابط به کاربر بگوید.
    """
    workspace = workspace_for(job_id)
    if source:
        return workspace / "source.img"
    try:
        return _fresh_render(job_id)
    except HTTPException:
        for candidate in (workspace / "render.png", workspace / "source.img"):
            if candidate.is_file():
                stale.append(name)
                return candidate
        raise


def _safe_vertical_crop(image: Image.Image, top: int, bottom: int | None,
                        *, job_id: str = "", name: str = "") -> Image.Image:
    """Crop a vertical export piece without letting stale bounds abort the ZIP.

    Seam metadata can outlive a re-render or refer to a slightly different image
    height.  Pillow rejects an inverted box; clamp normal bounds and fall back to
    the complete image when the stored range has no usable intersection.
    """
    height = image.height
    requested_top = int(top)
    requested_bottom = height if bottom is None else int(bottom)
    clipped_top = max(0, min(height, requested_top))
    clipped_bottom = max(0, min(height, requested_bottom))
    if clipped_bottom <= clipped_top:
        diagnostics.log_event(
            "batch.export.invalid_crop", level=30, jobId=job_id,
            name=name, imageHeight=height, top=requested_top,
            bottom=requested_bottom,
        )
        return image.copy()
    return image.crop((0, clipped_top, image.width, clipped_bottom))


async def _build_batch_zip(items: list["BatchExportItem"], quality: int,
                          folder: str = "") -> tuple[Path, list[str]]:
    """هر صفحه را WebP می‌کند و همه را در یک ZIP موقت می‌ریزد.

    مسیر فایل و نام صفحه‌هایی که تازه نبودند برمی‌گردد. با `folder` خروجی
    مطابق الگوی سایت چپتر است: پوشه‌ای با شمارهٔ چپتر و فایل‌های 001، 002 …
    که مرتب‌سازی نامشان همان ترتیب صفحه‌ها را می‌دهد.
    """
    stale: list[str] = []
    import tempfile
    import zipfile

    quality = max(WEBP_QUALITY_MIN, min(WEBP_QUALITY_MAX, quality))
    folder = _site_folder(folder)
    prefix = f"{folder}/" if folder else ""
    digits = max(3, len(str(len(items))))
    used: set[str] = set()
    handle = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    handle.close()
    scratch = Path(tempfile.mkdtemp(prefix="t4-batch-"))
    try:
        with zipfile.ZipFile(handle.name, "w", zipfile.ZIP_STORED) as archive:
            for index, item in enumerate(items):
                if folder:
                    name = f"{index + 1:0{digits}d}"
                else:
                    stem = _clean_file_stem(item.name or f"{index + 1:03d}", index)
                    name, extra = stem, 1
                    while name.lower() in used:
                        extra += 1
                        name = f"{stem}-{extra}"
                    used.add(name.lower())
                if item.source and not item.pieces:
                    item.pieces = [{"jobId": item.jobId, "source": True}]
                if item.pieces:
                    sources = []
                    for piece in item.pieces:
                        job_key = str(piece["jobId"])
                        path = _export_page_image(job_key, bool(piece.get("source")), item.name or name, stale)
                        if not path.is_file():
                            raise HTTPException(409, "تصویر یکی از صفحه‌ها آماده نیست.")
                        sources.append((path, int(piece.get("top", 0)), piece.get("bottom")))
                    target = scratch / f"{index}.webp"

                    def stack(sources=sources, target=target):
                        crops = []
                        try:
                            for path, top, bottom in sources:
                                with Image.open(path) as opened:
                                    rgb = opened.convert("RGB")
                                    crops.append(_safe_vertical_crop(
                                        rgb, top, bottom, job_id=path.parent.name,
                                        name=item.name or name))
                                    rgb.close()
                            width = crops[0].width
                            canvas = Image.new("RGB", (width, sum(c.height for c in crops)), (255, 255, 255))
                            offset = 0
                            for crop in crops:
                                canvas.paste(crop, (0, offset))
                                offset += crop.height
                            canvas.save(target, format="WEBP", quality=quality, method=6)
                            canvas.close()
                        finally:
                            for crop in crops:
                                crop.close()

                    await run_native_safely(stack)
                    archive.write(target, f"{prefix}{name}.webp")
                    continue
                if item.top is None or item.bottom is None:
                    try:
                        response = await download_render_webp(item.jobId, quality)
                        archive.write(Path(response.path), f"{prefix}{name}.webp")
                        continue
                    except HTTPException:
                        fallback = _export_page_image(item.jobId, bool(item.source), item.name or name, stale)
                        if not fallback.is_file():
                            raise
                        target = scratch / f"{index}.webp"

                        def convert(fallback=fallback, target=target):
                            with Image.open(fallback) as opened:
                                opened.convert("RGB").save(target, format="WEBP", quality=quality, method=6)

                        await run_native_safely(convert)
                        archive.write(target, f"{prefix}{name}.webp")
                        continue
                render = _fresh_render(item.jobId)
                target = scratch / f"{index}.webp"

                def crop(render=render, target=target, top=item.top, bottom=item.bottom):
                    with Image.open(render) as opened:
                        rgb = opened.convert("RGB")
                        try:
                            part = _safe_vertical_crop(
                                rgb, top, bottom, job_id=item.jobId, name=item.name or name)
                        finally:
                            rgb.close()
                        part.save(target, format="WEBP", quality=quality, method=6)
                        part.close()

                await run_native_safely(crop)
                archive.write(target, f"{prefix}{name}.webp")
    except BaseException:
        Path(handle.name).unlink(missing_ok=True)
        raise
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    return Path(handle.name), stale


@app.post("/api/batch/export")
async def batch_export(body: BatchExportInput):
    """خروجی نهایی چند کار را WebP می‌کند و همه را در یک ZIP می‌دهد."""
    archive, _ = await _build_batch_zip(_export_items(body), body.quality)
    return FileResponse(
        archive, media_type="application/zip",
        headers={"Cache-Control": "no-store",
                 "Content-Disposition": 'attachment; filename="t4-batch-webp.zip"'},
        background=BackgroundTask(lambda: archive.unlink(missing_ok=True)))


EXPORT_KEEP = 3   # آخرین خروجی‌های آمادهٔ دانلود روی دیسک می‌مانند


def exports_dir() -> Path:
    """پوشهٔ خروجی‌های آمادهٔ دانلود (ZIP دسته‌ای)."""
    root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "exports"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _prune_exports(root: Path) -> None:
    """خروجی‌های قدیمی پاک می‌شوند تا دیسک پر نشود (آخری‌ها برای تلاش دوباره می‌مانند)."""
    staged = sorted((path for path in root.glob("*.zip") if path.is_file()),
                    key=lambda path: path.stat().st_mtime, reverse=True)
    for path in staged[EXPORT_KEEP:]:
        path.unlink(missing_ok=True)


@app.post("/api/batch/export/stage")
async def stage_batch_export(body: BatchExportInput) -> dict:
    """ZIP خروجی را می‌سازد و نگه می‌دارد تا از یک آدرس ساده دانلود شود.

    دانلودِ `blob:` در پنجرهٔ دسکتاپ (WebView2) به فایل تبدیل نمی‌شد و برای فصل
    بلند کل ZIP هم در حافظهٔ رابط جمع می‌شد؛ با آدرس GET خودِ مرورگر فایل را با
    نام درست و بی‌واسطه روی دیسک می‌نویسد.
    """
    items = _export_items(body)
    archive, stale = await _build_batch_zip(items, body.quality, body.folder)
    root = exports_dir()
    export_id = uuid.uuid4().hex
    target = root / f"{export_id}.zip"
    try:
        os.replace(archive, target)
    except OSError:
        archive.unlink(missing_ok=True)
        raise HTTPException(500, "ذخیرهٔ فایل خروجی ناموفق بود.") from None
    _prune_exports(root)
    size = target.stat().st_size
    return {"exportId": export_id, "count": len(items),
            "bytes": size,
            "url": f"/api/batch/export/file/{export_id}.zip",
            "stale": sorted(set(stale)),
            "warnings": _site_warnings(body.folder, len(items), size)}


@app.get("/api/batch/export/file/{export_id}.zip")
def download_batch_export(export_id: str, filename: str = ""):
    """فایل ZIP آماده‌شده؛ با نام درست به‌عنوان دانلود فرستاده می‌شود."""
    if len(export_id) != 32 or any(ch not in "0123456789abcdef" for ch in export_id):
        raise HTTPException(404, "فایل خروجی پیدا نشد.")
    path = exports_dir() / f"{export_id}.zip"
    if not path.is_file():
        raise HTTPException(404, "فایل خروجی پیدا نشد؛ دوباره ZIP را بسازید.")
    safe_name = _safe_zip_filename(filename)
    return FileResponse(path, media_type="application/zip",
                        headers={"Cache-Control": "no-store",
                                 "Content-Disposition": f'attachment; filename="{safe_name}"'})



class SeamInput(BaseModel):
    upper: str
    lower: str


SLICE_SHARE = 0.55       # سهم سقف پیکسلِ پروفایل که هر برش مجاز است (OCR و پاک‌سازی جا داشته باشند)
SLICE_WINDOW = 0.3       # برش را تا این سهم از ارتفاع هدف بالاتر برای یافتن ردیف خالی می‌گردد


def _slice_cuts(gray, max_rows: int) -> list[int]:
    """مرز برش‌های یک صفحهٔ بسیار بلند، در ردیف‌های تقریباً یکدست (فاصلهٔ بین صحنه‌ها و متن‌ها).

    برش از وسط متن هم اگر افتاد، بعداً مثل مرز دو صفحه با «نوار مرزی» کامل پردازش می‌شود.
    """
    import numpy as np

    height = gray.shape[0]
    cuts: list[int] = []
    start = 0
    while height - start > max_rows * 1.15:
        target = start + max_rows
        low = max(start + int(max_rows * (1 - SLICE_WINDOW)), start + 1)
        band = gray[low:target].astype(np.float32)
        std = band.std(axis=1)
        # میانگین چند ردیف پشت‌سرهم، تا یک ردیف تنهای یکدست میان متن فریب ندهد.
        smooth = np.convolve(std, np.ones(8, dtype=np.float32) / 8, mode="same")
        # بین ردیف‌های همان‌قدر یکدست، نزدیک‌ترِ به هدف انتخاب می‌شود (برش‌ها هم‌اندازه‌تر می‌مانند).
        penalty = smooth + (target - (low + np.arange(len(smooth)))) * 0.002
        cut = low + int(np.argmin(penalty))
        cuts.append(cut)
        start = cut
    return cuts


class SliceInput(BaseModel):
    jobId: str


@app.post("/api/batch/slice")
def batch_slice(body: SliceInput) -> dict:
    """صفحهٔ بیش‌ازحد بزرگ برای حافظهٔ این دستگاه را به چند برشِ کارِ جدا می‌شکند.

    صفحه‌های وب‌تونِ ۱۶۰۰×۱۰٬۰۰۰ از سقف پروفایل «کم‌حافظه» رد می‌شدند و OCR‌شان خطا می‌داد؛ حالا
    خودکار برش می‌خورند. اگر لازم نباشد ``sliced`` نادرست است و کار همان می‌ماند.
    """
    import numpy as np

    info = get_job(body.jobId)
    width, height = int(info["width"]), int(info["height"])
    profile = hardware.fresh_profile()
    limit = int(profile.get("maxPixels", 6_000_000) * SLICE_SHARE)
    if width * height <= limit:
        return {"sliced": False, "slices": []}
    max_rows = max(400, limit // max(1, width))
    with Image.open(workspace_for(body.jobId) / "source.img") as opened:
        rgb = opened.convert("RGB")
    try:
        gray = np.asarray(rgb.convert("L"))
        edges = [0, *_slice_cuts(gray, max_rows), height]
        slices = []
        for top, bottom in zip(edges, edges[1:]):
            part = rgb.crop((0, top, width, bottom))
            try:
                created = _new_job(part, None, None)
            finally:
                part.close()
            slices.append({"jobId": created["jobId"], "height": created["height"], "top": top})
    finally:
        rgb.close()
    return {"sliced": True, "slices": slices}


def _touches(lines: list, height: int, bottom: bool) -> bool:
    """آیا خطِ واقعی (نه نویز) به لبهٔ پایین/بالای تصویر می‌چسبد؟"""
    for line in lines:
        # حتی تکهٔ «بی‌معنی» (نصفِ یک کلمه که از مرز بریده شده، مثل «TONAY» به‌جای «TODAY») نشانهٔ
        # متنِ مرزی است؛ چسباندن بی‌دلیل فقط کمی کند است، ولی ندیدنش متن را نصفه می‌گذارد.
        if not str(line.get("text", "")).strip():
            continue
        ys = [point[1] for point in line.get("quad") or []]
        if not ys:
            continue
        if (bottom and max(ys) >= height - SEAM_PX) or (not bottom and min(ys) <= SEAM_PX):
            return True
    return False


@app.post("/api/batch/seam")
def batch_seam(body: SeamInput) -> dict:
    """اگر متنی از مرز این دو صفحهٔ پشت‌سرهم بریده شده باشد، ``join`` درست است."""
    upper, lower = get_job(body.upper), get_job(body.lower)
    top_lines = get_ocr(body.upper).get("lines") or []
    bottom_lines = get_ocr(body.lower).get("lines") or []
    return {"join": _touches(top_lines, int(upper["height"]), True) or _touches(bottom_lines, int(lower["height"]), False)}


SEAM_ZONE = 1500       # بیشترین ارتفاعِ ناحیهٔ مرزی از هر صفحه
SEAM_MIN_ZONE = 200    # کمترین ارتفاعِ ناحیهٔ مرزی از هر صفحه
SEAM_LINE_PAD = 24     # حاشیهٔ دور هر خط که برش نباید داخلش بیفتد


def _gap_cut(lines: list, height: int, bottom: bool) -> int:
    """محل برش در یک شکافِ بدون متن نزدیک مرز: وسطِ بزرگ‌ترین فاصلهٔ خالی میان خط‌های OCR.

    ناحیهٔ مرزی جدا پردازش می‌شود؛ پس برش نباید از وسط بالن/متن رد شود.
    """
    low, high = ((max(1, height - SEAM_ZONE), height - SEAM_MIN_ZONE) if bottom
                 else (SEAM_MIN_ZONE, min(height - 1, SEAM_ZONE)))
    if high <= low:
        return int(max(1, min(height - 1, high if bottom else low)))
    spans = []
    for line in lines:
        ys = [point[1] for point in line.get("quad") or []]
        if ys:
            spans.append((min(ys) - SEAM_LINE_PAD, max(ys) + SEAM_LINE_PAD))
    spans.sort()
    best, best_size, cursor = None, -1, low
    for start, end in spans + [(high + 1, high + 1)]:
        if start > cursor:
            gap = (cursor, min(start, high))
            if gap[1] - gap[0] > best_size:
                best, best_size = gap, gap[1] - gap[0]
        cursor = max(cursor, end)
    if best is None or best_size <= 0:
        return int(high if bottom else low)
    return int((best[0] + best[1]) // 2)


OCR_BOUNDS_TOLERANCE = 1.0   # گرد کردن مختصات اجازه دارد یک پیکسل از کادر بیرون بزند


def _line_inside(line: dict, width: int, height: int) -> bool:
    quad = line.get("quad") or []
    if not quad:
        return True  # بدون هندسه، کادرِ خارج از تصویر هم وجود ندارد
    xs = [float(point[0]) for point in quad]
    ys = [float(point[1]) for point in quad]
    return (min(xs) >= -OCR_BOUNDS_TOLERANCE and max(xs) <= width + OCR_BOUNDS_TOLERANCE
            and min(ys) >= -OCR_BOUNDS_TOLERANCE and max(ys) <= height + OCR_BOUNDS_TOLERANCE)


def _sanitize_ocr_document(document: dict, width: int, height: int, job_id: str = "") -> dict:
    """خطوطی را که کادرشان بیرون از تصویرِ همین کار است دور می‌ریزد.

    برشِ صفحه (stitch) و هر برش دیگری تصویر را کوچک می‌کند؛ اگر خطوطِ تصویرِ قبل از برش
    بمانند، متنِ صفحهٔ کناری به این صفحه می‌چسبد و با بازسازی از ``rawLines`` دوباره زنده می‌شود.
    """
    if width <= 0 or height <= 0:
        return document
    dropped = 0
    for key in ("lines", "rawLines"):
        lines = document.get(key)
        if not isinstance(lines, list):
            continue
        kept = [line for line in lines if _line_inside(line, width, height)]
        dropped += len(lines) - len(kept)
        document[key] = kept
    if dropped:
        diagnostics.log_event("ocr.lines.out_of_bounds", level=30,
                              jobId=job_id or document.get("jobId"),
                              dropped=dropped, width=width, height=height)
    return document


def _new_job(image: Image.Image, lines: list | None, base_ocr: dict | None, mode: str = "batch",
             raw_lines: list | None = None) -> dict:
    """تصویر را به‌صورت کار تازه ذخیره می‌کند؛ اگر ``lines`` داده شود، OCR هم همراهش نوشته می‌شود."""
    root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "jobs"
    job_id = uuid.uuid4().hex
    workspace = root / job_id
    workspace.mkdir(parents=True)
    try:
        image.save(workspace / "source.img", format="PNG")
        info = {"width": image.width, "height": image.height, "format": "PNG",
                "sizeBytes": (workspace / "source.img").stat().st_size, "jobId": job_id, "status": "uploaded",
                "mode": mode,
                "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        (workspace / "state.json.tmp").write_text(json.dumps(info), encoding="utf-8")
        os.replace(workspace / "state.json.tmp", workspace / "state.json")
        if lines is not None:
            # آنچه از سند قبلی می‌آید نباید مختصاتِ تصویرِ بریده‌نشده را با خود ببرد.
            base = {key: value for key, value in (base_ocr or {}).items()
                    if key not in ("lines", "rawLines", "revision")}
            document = {**base, "jobId": job_id, "lines": list(lines),
                        "rawLines": list(raw_lines if raw_lines is not None else lines),
                        "revision": ocr_revision(lines)}
            document = _sanitize_ocr_document(document, image.width, image.height, job_id)
            (workspace / "ocr.json.tmp").write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
            os.replace(workspace / "ocr.json.tmp", workspace / "ocr.json")
    except Exception:
        shutil.rmtree(workspace, ignore_errors=True)
        raise
    return info


def _raw_lines(document: dict) -> list:
    """خطوطِ کاملِ OCR یک کار، حتی خط‌هایی که فیلترِ مایل کنار گذاشته است."""
    raw = document.get("rawLines")
    return list(raw) if raw is not None else list(document.get("lines") or [])


def _crop_lines(lines: list, cut: int, bottom: bool) -> list:
    """خطوطی که کامل در یک سمتِ خطِ برش می‌افتند (بالا: تا cut، پایین: از cut)."""
    if bottom:
        return [line for line in lines
                if min((pt[1] for pt in line["quad"]), default=0) >= cut]
    return [line for line in lines
            if max((pt[1] for pt in line["quad"]), default=0) <= cut]


def _shift_lines(lines: list, dy: int) -> list:
    return [{**line, "quad": [[point[0], point[1] + dy] for point in line["quad"]]} for line in lines]


@app.post("/api/batch/stitch")
def batch_stitch(body: SeamInput) -> dict:
    """متنِ بریدهٔ مرز دو صفحه را در یک «نوار مرزی» جمع می‌کند.

    پایین صفحهٔ بالا و بالای صفحهٔ پایین (هرکدام تا حدود ۱۵۰۰ پیکسل، با برش در شکافِ بدون متن) زیر هم
    چسبانده می‌شوند و یک کار می‌شوند؛ بقیهٔ هر صفحه کار جدا می‌ماند و OCRِ قبلی‌اش دوباره استفاده می‌شود.
    نوار کوچک است و در سقف حافظه می‌ماند (چسباندن کل دو صفحه نمی‌ماند).
    """
    upper_info, lower_info = get_job(body.upper), get_job(body.lower)
    if int(upper_info["width"]) != int(lower_info["width"]):
        raise HTTPException(409, "عرض دو صفحه یکی نیست؛ متن مرزی خودکار پردازش نمی‌شود.")
    upper_ocr, lower_ocr = get_ocr(body.upper), get_ocr(body.lower)
    upper_h, lower_h = int(upper_info["height"]), int(lower_info["height"])
    cut_upper = _gap_cut(upper_ocr.get("lines") or [], upper_h, True)
    cut_lower = _gap_cut(lower_ocr.get("lines") or [], lower_h, False)
    if cut_upper < 100 or lower_h - cut_lower < 100:
        raise HTTPException(409, "صفحه برای جداکردن نوار مرزی بیش از حد کوتاه است.")
    width = int(upper_info["width"])
    with Image.open(workspace_for(body.upper) / "source.img") as a, \
            Image.open(workspace_for(body.lower) / "source.img") as b:
        top_img, tail_a = a.convert("RGB").crop((0, 0, width, cut_upper)), a.convert("RGB").crop((0, cut_upper, width, upper_h))
        head_b, rest_img = b.convert("RGB").crop((0, 0, width, cut_lower)), b.convert("RGB").crop((0, cut_lower, width, lower_h))
    strip = Image.new("RGB", (width, tail_a.height + head_b.height), (255, 255, 255))
    strip.paste(tail_a, (0, 0))
    strip.paste(head_b, (0, tail_a.height))
    lines_a = _crop_lines(upper_ocr.get("lines") or [], cut_upper, bottom=False)
    lines_b = _shift_lines(_crop_lines(lower_ocr.get("lines") or [], cut_lower, bottom=True), -cut_lower)
    # rawLines هم باید اندازهٔ تصویرِ بریده‌شده باشد؛ وگرنه دکمهٔ فیلتر مایل خطوطِ صفحهٔ کناری را زنده می‌کند.
    raw_a = _crop_lines(_raw_lines(upper_ocr), cut_upper, bottom=False)
    raw_b = _shift_lines(_crop_lines(_raw_lines(lower_ocr), cut_lower, bottom=True), -cut_lower)
    try:
        upper_job = _new_job(top_img, lines_a, upper_ocr, raw_lines=raw_a)
        seam_job = _new_job(strip, None, None)
        lower_job = _new_job(rest_img, lines_b, lower_ocr, raw_lines=raw_b)
    finally:
        for image in (top_img, tail_a, head_b, rest_img, strip):
            image.close()
    return {
        "upper": {"jobId": upper_job["jobId"], "height": upper_job["height"]},
        "seam": {"jobId": seam_job["jobId"], "height": seam_job["height"],
                 "upperPart": [0, upper_h - cut_upper],
                 "lowerPart": [upper_h - cut_upper, upper_h - cut_upper + cut_lower]},
        "lower": {"jobId": lower_job["jobId"], "height": lower_job["height"]},
    }


class LayoutInput(BaseModel):
    """چیدمان دستی متن‌ها: کلید = شمارهٔ بلوک، مقدار = فونت/اندازه/مرکز/چرخش."""

    blocks: dict[str, dict] = Field(default_factory=dict)


def _layout_worker(clean_path: Path, translations: dict, blocks: list, layout: dict) -> list[dict]:
    """محاسبهٔ چیدمانِ هر متن روی تصویر پاک‌شده (همان چیزی که درج می‌شود)."""
    with Image.open(clean_path) as base:
        return rendering.plan_blocks(base, blocks, translations, _font_paths(),
                                     layout, _font_files())


def _layout_blocks(job_id: str, workspace: Path, translation: dict, blocks: list,
                   layout: dict) -> list[dict]:
    entries = _layout_worker(workspace / "clean.png", translation["translations"],
                             blocks, layout)
    path_to_id = {v: k for k, v in _font_files().items()}
    result = []
    for entry in entries:
        override = layout.get(str(entry["number"])) or {}
        entry_path = entry.get("path")
        default_font_id = path_to_id.get(entry_path) if entry_path else None
        color_tuple = entry.get("color")
        hex_color = (
            f"#{color_tuple[0]:02x}{color_tuple[1]:02x}{color_tuple[2]:02x}"
            if isinstance(color_tuple, (tuple, list)) and len(color_tuple) >= 3
            else "#111111"
        )
        result.append({
            "number": entry["number"],
            "kind": entry["kind"],
            "kindLabel": entry.get("kindLabel") or entry["kind"],
            "text": entry["text"],
            "box": entry["box"],
            "bbox": entry["bbox"],
            "area": entry["area"],
            "lines": entry["lines"],
            "size": entry["size"],
            "textWidth": entry.get("textWidth"),
            "textHeight": entry.get("textHeight"),
            "center": entry["center"],
            "rotation": entry["rotation"],
            "color": override.get("color") or hex_color,
            "defaultColor": hex_color,
            "font": override.get("font"),
            "defaultFont": default_font_id,
            "auto": entry["auto"],
        })
    return result


@app.get("/api/jobs/{job_id}/layout")
async def read_layout(job_id: str) -> dict:
    """چیدمان هر متن درج‌شده: کادر، اندازه، مرکز و چرخشِ فعلی + فهرست فونت‌ها."""
    async with _ocr_lock:
        workspace = workspace_for(job_id)
        source = get_ocr(job_id)
        state = get_job(job_id)
        if len(source.get("lines", [])) == 0:
            return {
                "jobId": job_id,
                "width": state.get("width", 0),
                "height": state.get("height", 0),
                "blocks": [],
                "fonts": [],
                "layout": {},
            }
        try:
            translation = read_translation(job_id)
        except HTTPException:
            if len(source.get("lines", [])) == 0:
                return {
                    "jobId": job_id,
                    "width": state.get("width", 0),
                    "height": state.get("height", 0),
                    "blocks": [],
                    "fonts": [],
                    "layout": {},
                }
            raise
        if not translation.get("translations"):
            return {
                "jobId": job_id,
                "width": state.get("width", 0),
                "height": state.get("height", 0),
                "blocks": [],
                "fonts": [],
                "layout": {},
            }
        if translation["stale"]:
            raise HTTPException(409, "OCR تغییر کرده است؛ ترجمه را دوباره بررسی و ذخیره کنید.")
        if not (workspace / "clean.png").is_file() or not _clean_stamp_matches(workspace, translation):
            raise HTTPException(409, "ابتدا پاک‌سازی را با همین ترجمه اجرا کنید.")
        state = get_job(job_id)
        layout = layouts.read(workspace)
        started = time.perf_counter()
        try:
            blocks = saved_translation_blocks(job_id, source["lines"], translation)
            if os.environ.get('T4_WORKER_MODE') == 'inline':
                items = await run_native_safely(_layout_blocks, job_id, workspace, translation, blocks, layout)
            else:
                items = await execution.run('layout',{'path':str(workspace/'clean.png'),
                    'workspace':str(workspace),'jobId':job_id,'translation':translation,
                    'blocks':blocks,'layout':layout},workspace)
        except execution.ResourceLimitError as exc:
            diagnostics.log_event("layout.read.resource_limit", level=40, jobId=job_id, error=str(exc))
            raise HTTPException(507,str(exc)) from None
        except rendering.RenderError as exc:
            diagnostics.log_event("layout.read.rejected", level=30, jobId=job_id, detail=str(exc))
            raise HTTPException(400, str(exc)) from None
        except HTTPException:
            raise
        except Exception as exc:
            diagnostics.log_exception("layout.read.failed", jobId=job_id, errorType=type(exc).__name__, error=str(exc))
            raise HTTPException(500, "محاسبهٔ چیدمان متن ناموفق بود.") from None
        diagnostics.log_event("layout.read.done", jobId=job_id, blockCount=len(items),
                              overrideCount=len(layout), elapsedMs=round((time.perf_counter() - started) * 1000, 1))
        return {
            "jobId": job_id,
            "width": state.get("width"),
            "height": state.get("height"),
            "blocks": items,
            "layout": layout,
            "fonts": [{"id": font["id"], "name": font["name"], "file": font["file"]}
                      for font in fonts.list_fonts() if font.get("id")],
        }


@app.put("/api/jobs/{job_id}/layout")
def write_layout(job_id: str, body: LayoutInput) -> dict:
    """ذخیرهٔ چیدمان دستی؛ خروجی رندر کهنه می‌شود و باید دوباره ساخته شود."""
    workspace = workspace_for(job_id)
    source = get_ocr(job_id)
    translation = read_translation(job_id)
    if translation["stale"]:
        raise HTTPException(409, "OCR تغییر کرده است؛ ترجمه را دوباره بررسی و ذخیره کنید.")
    known = {str(item["number"]) for item in saved_translation_blocks(job_id, source["lines"], translation)}
    known_fonts = set(_font_files())
    for number, value in body.blocks.items():
        if number not in known:
            raise HTTPException(400, "ناحیهٔ انتخاب‌شده در این کار وجود ندارد.")
        chosen = (value or {}).get("font") if isinstance(value, dict) else None
        if isinstance(chosen, str) and chosen and chosen not in known_fonts:
            raise HTTPException(400, "فونت انتخاب‌شده نصب نیست.")
    saved = layouts.write(workspace, body.blocks)
    diagnostics.log_event("layout.write.done", jobId=job_id, overrideCount=len(saved))
    return {"jobId": job_id, "layout": saved, "blocks": len(saved),
            "message": "چیدمان متن‌ها ذخیره شد؛ برای دیدن نتیجه دوباره درج کنید."}


@app.delete("/api/jobs/{job_id}/layout")
def reset_layout(job_id: str) -> dict:
    """پاک‌کردن همهٔ تنظیم‌های دستی و برگشت به چیدمان خودکار."""
    workspace_for(job_id)
    layouts.clear(workspace_for(job_id))
    return {"jobId": job_id, "layout": {}, "message": "چیدمان به حالت خودکار برگشت."}


@app.get("/api/fonts/{font_id}/file")
def font_file(font_id: str):
    """فایل فونت برای پیش‌نمایش دقیق در ویرایشگر (هر فونت نصب‌شده یا همراه برنامه)."""
    for font in fonts.list_fonts():
        if font.get("id") == font_id and font.get("path"):
            path = Path(font["path"])
            if path.is_file():
                return FileResponse(path, media_type="font/ttf",
                                    headers={"Cache-Control": "public, max-age=3600"})
    raise HTTPException(404, "فونت پیدا نشد.")


@app.get("/api/jobs/{job_id}/source.img")
def get_source_img(job_id: str):
    workspace = workspace_for(job_id)
    path = workspace / "source.img"
    if not path.is_file():
        raise HTTPException(404, "تصویر اصلی موجود نیست.")
    return FileResponse(path, media_type=source_media_type(workspace), headers={"Cache-Control": "no-store"})


def _write_overlay(workspace: Path, lines: list, blocks: list | None = None,
                   boxes: dict[int, list[int]] | None = None) -> None:
    """رندر پیش‌نمایش در نخ کارگر و ذخیرهٔ اتمی همراه با نسخهٔ OCR.

    کادرهای دستی روی یک کپی از خطوط رسم می‌شوند؛ اثر انگشت ذخیره‌شده همان هندسهٔ
    اصلی OCR می‌ماند تا پیش‌نمایش با هر درخواست دوباره ساخته نشود.
    """
    image = preview.overlay(workspace / "source.img", ocr_geometry.apply(lines, boxes or {}),
                            blocks=blocks)
    tmp = workspace / "ocr-preview.png.tmp"
    try:
        image.save(tmp, format="PNG")
        os.replace(tmp, workspace / "ocr-preview.png")
    finally:
        image.close()
        if tmp.exists():
            tmp.unlink()
    (workspace / "ocr-preview-rev.txt.tmp").write_text(ocr_revision(lines), encoding="utf-8")
    os.replace(workspace / "ocr-preview-rev.txt.tmp", workspace / "ocr-preview-rev.txt")


async def _ensure_ocr_preview(job_id: str) -> Path:
    """پیش‌نمایش OCR را (اگر نبود یا کهنه بود) می‌سازد و مسیرش را برمی‌گرداند."""
    workspace = workspace_for(job_id)
    result = get_ocr(job_id)  # بدون OCR، ۴۰۴ برمی‌گردد.
    revision = ocr_revision(result["lines"])
    path = workspace / "ocr-preview.png"
    async with _ocr_lock:
        try:
            current = (workspace / "ocr-preview-rev.txt").read_text(encoding="utf-8")
        except FileNotFoundError:
            current = ""
        if current != revision or not path.is_file():
            try:
                block_list = None
                try:
                    block_list = translation_blocks(job_id, result["lines"], filter_sfx=False)
                    block_list = _effective_block_list(job_id, result["lines"], block_list)
                except Exception:
                    pass
                await run_native_safely(_write_overlay, workspace, result["lines"], block_list,
                                        _line_boxes(job_id))
            except preview.PreviewError as exc:
                raise HTTPException(400, str(exc)) from None
            except Exception as exc:
                diagnostics.log_exception("preview.ocr.failed", jobId=job_id, errorType=type(exc).__name__, error=str(exc))
                raise HTTPException(500, "ساخت پیش‌نمایش OCR ناموفق بود.") from None
    return path


@app.get("/api/jobs/{job_id}/ocr-preview")
async def get_ocr_preview(job_id: str):
    """تصویر منبع همراه کادر و شمارهٔ خطوط تشخیص‌داده‌شده."""
    path = await _ensure_ocr_preview(job_id)
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})


async def _ensure_bubble_preview(job_id: str) -> Path:
    """پیش‌نمایش بالن‌ها را از نتیجهٔ ذخیره‌شدهٔ تشخیص می‌سازد (اگر ساخته نشده باشد)."""
    workspace = workspace_for(job_id)
    path = workspace / "bubble-preview.png"
    if path.is_file():
        return path
    try:
        document = json.loads((workspace / "bubbles.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        raise HTTPException(404, "پیش‌نمایش بالن موجود نیست.") from None
    async with _ocr_lock:
        if path.is_file():  # شاید هم‌زمان کار دیگری ساخته باشد
            return path
        tmp = path.with_name(path.name + ".tmp")
        try:
            image = await run_native_safely(bubbles.overlay, workspace / "source.img", document,
                                            BUBBLE_PREVIEW_SIDE)
            image.save(tmp, format="PNG")
            image.close()
            os.replace(tmp, path)
        except bubbles.BubbleError as exc:
            raise HTTPException(400, str(exc)) from None
        except Exception as exc:
            diagnostics.log_exception("preview.bubble.failed", jobId=job_id, errorType=type(exc).__name__, error=str(exc))
            raise HTTPException(500, "ساخت پیش‌نمایش بالن ناموفق بود.") from None
        finally:
            if tmp.exists():
                tmp.unlink()
    return path


def _write_clean_preview(workspace: Path, block_list: list, texts: dict) -> None:
    """رندر پیش‌نمایش شماره‌دارِ ناحیه‌های پاک‌سازی در نخ کارگر."""
    image = preview.areas_overlay(workspace / "clean.png", block_list, texts)
    tmp = workspace / "clean-preview.png.tmp"
    try:
        image.save(tmp, format="PNG")
        os.replace(tmp, workspace / "clean-preview.png")
    finally:
        image.close()
        if tmp.exists():
            tmp.unlink()


async def _ensure_clean_preview(job_id: str) -> Path:
    """پیش‌نمایش شماره‌دار ناحیه‌های پاک‌شده؛ اگر نباشد ساخته می‌شود."""
    workspace = workspace_for(job_id)
    path = workspace / "clean-preview.png"
    if path.is_file():
        return path
    if not (workspace / "clean.png").is_file():
        ocr_path = workspace / "ocr.json"
        if ocr_path.is_file():
            try:
                ocr_data = json.loads(ocr_path.read_text(encoding="utf-8"))
                if len(ocr_data.get("lines", [])) == 0:
                    src = workspace / "source.img"
                    if src.is_file():
                        return src
            except Exception:
                pass
        raise HTTPException(404, "تصویر پاک‌شده موجود نیست.")
    translation = read_translation(job_id)
    source = get_ocr(job_id)
    block_list = saved_translation_blocks(job_id, source["lines"], translation)
    block_list = area_overrides.effective_blocks(block_list, _area_boxes(job_id))
    texts = translation.get("translations") or {}
    started = time.perf_counter()
    try:
        await run_native_safely(_write_clean_preview, workspace, block_list, texts)
    except preview.PreviewError as exc:
        raise HTTPException(400, str(exc)) from None
    except Exception as exc:
        diagnostics.log_exception("preview.clean.failed", jobId=job_id, errorType=type(exc).__name__, error=str(exc))
        raise HTTPException(500, "ساخت پیش‌نمایش ناحیه‌های پاک‌سازی ناموفق بود.") from None
    diagnostics.log_event(
        "preview.clean.done",
        jobId=job_id,
        blockCount=len(block_list),
        outputBytes=path.stat().st_size if path.is_file() else None,
        elapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    return path


@app.get("/api/jobs/{job_id}/clean-preview")
async def get_clean_preview(job_id: str):
    """تصویر پاک‌شده با کادر و شمارهٔ ناحیه‌ها (همان شمارهٔ فهرست)."""
    path = await _ensure_clean_preview(job_id)
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})


async def _preview_source(job_id: str, kind: str) -> Path:
    """فایل مبدأ پیش‌نمایش؛ پیش‌نمایش‌های OCR و بالن اگر آماده نباشند همان‌جا ساخته می‌شوند.

    بندانگشتی‌ها پیش‌تر فقط وقتی ساخته می‌شدند که کاربر تصویر بزرگ را باز کرده باشد؛
    نتیجه این بود که در مرحلهٔ ۲ تصویر شکسته دیده می‌شد و تنها با کلیک درست می‌شد.
    """
    workspace = workspace_for(job_id)
    source = workspace / THUMB_SOURCES[kind]
    if source.is_file():
        return source
    if kind == "ocr":
        return await _ensure_ocr_preview(job_id)
    if kind == "bubble":
        return await _ensure_bubble_preview(job_id)
    if kind == "clean-areas":
        return await _ensure_clean_preview(job_id)
    if kind in ("clean", "render"):
        ocr_path = workspace / "ocr.json"
        if ocr_path.is_file():
            try:
                ocr_data = json.loads(ocr_path.read_text(encoding="utf-8"))
                if len(ocr_data.get("lines", [])) == 0:
                    src = workspace / "source.img"
                    if src.is_file():
                        return src
            except Exception:
                pass
        try:
            translation = read_translation(job_id)
            if not translation.get("translations"):
                src = workspace / "source.img"
                if src.is_file():
                    return src
        except Exception:
            pass
        if kind == "render":
            clean_file = workspace / "clean.png"
            if clean_file.is_file():
                return clean_file
    raise HTTPException(404, "پیش‌نمایش موجود نیست.")


THUMB_SOURCES = {
    "source": "source.img",
    "ocr": "ocr-preview.png",
    "clean": "clean.png",
    "clean-areas": "clean-preview.png",
    "render": "render.png",
    "bubble": "bubble-preview.png",
}


def _write_thumb(workspace: Path, kind: str, source: Path, image_path: Path, meta_path: Path) -> None:
    image = preview.card(source)
    tmp = image_path.with_name(image_path.name + ".tmp")
    try:
        image.save(tmp, format="PNG")
        os.replace(tmp, image_path)
    finally:
        image.close()
        if tmp.exists():
            tmp.unlink()
    stat = source.stat()
    meta_tmp = meta_path.with_name(meta_path.name + ".tmp")
    meta_tmp.write_text(json.dumps({"size": stat.st_size, "mtimeNs": stat.st_mtime_ns}), encoding="utf-8")
    os.replace(meta_tmp, meta_path)


@app.get("/api/jobs/{job_id}/thumb/{kind}")
async def get_thumb(job_id: str, kind: str):
    """بندانگشتی همهٔ پیش‌نمایش‌ها تا فهرست با تصاویر بلند (مثلاً ۱۵۰۰۰ پیکسل) به‌هم نریزد."""
    if kind not in THUMB_SOURCES:
        raise HTTPException(404, "نوع پیش‌نمایش ناشناخته است.")
    source = await _preview_source(job_id, kind)
    workspace = workspace_for(job_id)
    image_path = workspace / f"thumb-{kind}.png"
    meta_path = workspace / f"thumb-{kind}.json"
    stat = source.stat()
    stamp = {"size": stat.st_size, "mtimeNs": stat.st_mtime_ns}
    try:
        cached = json.loads(meta_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        cached = None
    if cached != stamp or not image_path.is_file():
        started = time.perf_counter()
        try:
            await run_native_safely(_write_thumb, workspace, kind, source, image_path, meta_path)
        except preview.PreviewError as exc:
            raise HTTPException(400, str(exc)) from None
        except Exception as exc:
            diagnostics.log_exception("preview.thumb.failed", jobId=job_id, kind=kind,
                                      errorType=type(exc).__name__, error=str(exc))
            raise HTTPException(500, "ساخت بندانگشتی ناموفق بود.") from None
        diagnostics.log_event(
            "preview.thumb.done",
            jobId=job_id,
            kind=kind,
            outputBytes=image_path.stat().st_size if image_path.is_file() else None,
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
    return FileResponse(image_path, media_type="image/png",
                        headers={"Cache-Control": "no-store"})


DISPLAY_MIN_WIDTH = 240
DISPLAY_MAX_WIDTH = 2000


def _write_display(source: Path, width: int, image_path: Path, meta_path: Path) -> None:
    """نسخهٔ نمایشی با کیفیت (WebP) در نخ کارگر ساخته و اتمی ذخیره می‌شود."""
    tmp = image_path.with_name(f"{image_path.name}.{uuid.uuid4().hex}.tmp")
    try:
        image = preview.scaled_width(source, width)
        try:
            image.save(tmp, format="WEBP", quality=96, method=6)
        finally:
            image.close()

        # در ویندوز ممکن است فایل مقصد حین خواندن توسط نخی دیگر قفل باشد؛ تلاش مجدد با تأخیر کوتاه
        for attempt in range(5):
            try:
                os.replace(tmp, image_path)
                break
            except PermissionError:
                if attempt == 4:
                    if image_path.is_file():
                        break
                    raise
                time.sleep(0.08)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass

    stat = source.stat()
    meta_tmp = meta_path.with_name(f"{meta_path.name}.{uuid.uuid4().hex}.tmp")
    try:
        meta_tmp.write_text(json.dumps({"size": stat.st_size, "mtimeNs": stat.st_mtime_ns,
                                        "width": width}), encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(meta_tmp, meta_path)
                break
            except PermissionError:
                if attempt == 4:
                    break
                time.sleep(0.05)
    finally:
        if meta_tmp.exists():
            try:
                meta_tmp.unlink()
            except OSError:
                pass


@app.get("/api/jobs/{job_id}/display/{kind}")
async def get_display(job_id: str, kind: str, width: int = 1000):
    """نسخهٔ نمایشی با عرض مشخص و کیفیت بالا؛ برای مقایسهٔ پرده‌ای و نمایش خوانا."""
    if kind not in THUMB_SOURCES:
        raise HTTPException(404, "نوع پیش‌نمایش ناشناخته است.")
    width = max(DISPLAY_MIN_WIDTH, min(DISPLAY_MAX_WIDTH, width))
    source = await _preview_source(job_id, kind)
    workspace = workspace_for(job_id)
    image_path = workspace / f"display-{kind}-{width}.webp"
    meta_path = workspace / f"display-{kind}-{width}.json"
    stat = source.stat()
    stamp = {"size": stat.st_size, "mtimeNs": stat.st_mtime_ns, "width": width}
    try:
        cached = json.loads(meta_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        cached = None
    if cached != stamp or not image_path.is_file():
        started = time.perf_counter()
        try:
            await run_native_safely(_write_display, source, width, image_path, meta_path)
        except preview.PreviewError as exc:
            raise HTTPException(400, str(exc)) from None
        except Exception as exc:
            diagnostics.log_exception("preview.display.failed", jobId=job_id, kind=kind, width=width,
                                      errorType=type(exc).__name__, error=str(exc))
            if image_path.is_file():
                return FileResponse(image_path, media_type="image/webp",
                                    headers={"Cache-Control": "private, max-age=60"})
            media_type = "image/png" if source.suffix.lower() == ".png" else "image/webp"
            return FileResponse(source, media_type=media_type, headers={"Cache-Control": "no-store"})
        diagnostics.log_event(
            "preview.display.done",
            jobId=job_id,
            kind=kind,
            width=width,
            outputBytes=image_path.stat().st_size if image_path.is_file() else None,
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
    # اعتبار فایل با size/mtime مبدأ بررسی می‌شود؛ کش کوتاه مرورگر از ساخت مکرر جلوگیری می‌کند.
    return FileResponse(image_path, media_type="image/webp",
                        headers={"Cache-Control": "private, max-age=60"})


BUBBLE_PREVIEW_SIDE = 1800


@app.post("/api/jobs/{job_id}/bubbles")
async def detect_bubbles(job_id: str) -> dict:
    """بالن‌های صفحه را پیدا و دسته‌بندی می‌کند؛ برای هر خط OCR یک بالن یا «بیرون بالن»."""
    workspace = workspace_for(job_id)
    try:
        lines = json.loads((workspace / "ocr.json").read_text(encoding="utf-8"))["lines"]
    except (FileNotFoundError, json.JSONDecodeError, KeyError):
        raise HTTPException(409, "برای تشخیص بالن ابتدا OCR را اجرا کنید.") from None
    async with _ocr_lock:
        try:
            document = await run_native_safely(bubbles_for, job_id, lines)
        except bubbles.BubbleError as exc:
            raise HTTPException(400, str(exc)) from None
        except Exception:
            raise HTTPException(500, "تشخیص بالن ناموفق بود.") from None
        try:
            image = await run_native_safely(bubbles.overlay, workspace / "source.img", document,
                                            BUBBLE_PREVIEW_SIDE)
            image.save(workspace / "bubble-preview.png.tmp", format="PNG")
            image.close()
            os.replace(workspace / "bubble-preview.png.tmp", workspace / "bubble-preview.png")
        except Exception:
            pass  # پیش‌نمایش اختیاری است؛ خودِ نتیجهٔ تشخیص مهم است
    document["jobId"] = job_id
    tmp = workspace / "bubbles.json.tmp"
    tmp.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, workspace / "bubbles.json")
    counts = {}
    for b in document.get("bubbles", []):
        k = b.get("kind", "unknown")
        counts[k] = counts.get(k, 0) + 1
    diagnostics.log_stage1(
        "BUBBLES_ANALYZED",
        "Dialog bubbles, tone and contour geometry analyzed",
        jobId=job_id,
        totalBubbles=len(document.get("bubbles", [])),
        categories=counts,
        provider=document.get("provider", "geometry"),
    )
    return document


@app.get("/api/jobs/{job_id}/bubbles")
def read_bubbles(job_id: str) -> dict:
    workspace = workspace_for(job_id)
    try:
        result = json.loads((workspace / "bubbles.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        raise HTTPException(404, "نتیجهٔ تشخیص بالن موجود نیست.") from None
    result["jobId"] = job_id
    return result


@app.get("/api/jobs/{job_id}/bubble")
async def bubble_full(job_id: str):
    path = await _ensure_bubble_preview(job_id)
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})


@app.get("/api/bubble-types")
def bubble_types() -> dict:
    """فهرست دسته‌های بالن و فونت پیشنهادی هرکدام (برگرفته از راهنمای فونت مانهوا)."""
    return {"types": [{"id": key, **{field: value for field, value in meta.items() if field != "variants"},
                       **({"variants": [{"id": variant, **info}
                                        for variant, info in meta["variants"].items()]}
                          if "variants" in meta else {})}
                      for key, meta in bubbles.BUBBLE_TYPES.items()]}


@app.get("/api/fonts")
def list_fonts() -> dict:
    """فونت‌های نصب‌شده و فونت واقعیِ هر نوع بالن."""
    resolved = fonts.resolve_map()
    return {
        "fonts": [{key: value for key, value in font.items() if key != "path"}
                  for font in fonts.list_fonts()],
        "types": [{"kind": info["kind"], "label": info["label"], "suggestions": info["suggestions"],
                   "missing": info["missing"], "fallback": info["fallback"],
                   "resolved": info["font"]["name"] if info["font"] else None,
                   "resolvedId": info["font"]["id"] if info["font"] else None,
                   "resolvedFamily": info["font"]["family"] if info["font"] else None,
                   "resolvedCss": info["font"].get("cssFamily") if info["font"] else None,
                   "bundled": bool(info["font"]["bundled"]) if info["font"] else False}
                  for info in resolved.values()],
    }


@app.post("/api/fonts", status_code=201)
async def upload_font(file: UploadFile = File(...)) -> dict:
    """نصب فونت مخصوص تایپ؛ فایل در پوشهٔ داده‌های کاربر ذخیره و اعتبارسنجی می‌شود."""
    data = bytearray()
    while chunk := await file.read(1024 * 1024):
        data.extend(chunk)
        if len(data) > fonts.MAX_ARCHIVE_BYTES:
            raise HTTPException(413, "حجم فایل آپلودشده بیش از حد مجاز است.")
    filename = file.filename or ""
    raw = bytes(data)
    try:
        if fonts.is_archive(filename, raw):
            # آرشیو ZIP: همهٔ فونت‌های داخلش یکجا نصب می‌شوند.
            result = await run_native_safely(fonts.install_archive, raw)
            return {"fonts": [{key: value for key, value in font.items() if key != "path"}
                              for font in result["fonts"]],
                    "failed": result["failed"], "total": result["total"]}
        record = await run_native_safely(fonts.install, filename, raw)
    except fonts.FontError as exc:
        raise HTTPException(400, str(exc)) from None
    except Exception:
        raise HTTPException(500, "نصب فونت ناموفق بود.") from None
    finally:
        await file.close()
    return {"font": {key: value for key, value in record.items() if key != "path"}}


@app.delete("/api/fonts/{font_id}")
def delete_font(font_id: str) -> dict:
    try:
        fonts.remove(font_id)
    except fonts.FontError as exc:
        raise HTTPException(404, str(exc)) from None
    except OSError:
        raise HTTPException(500, "حذف فونت ناموفق بود.") from None
    return {"id": font_id, "deleted": True}


# --- Project Management Endpoints ---

class CreateProjectInput(BaseModel):
    name: str = ""
    source_path: str | None = None
    source_mode: str = "internal"
    settings: dict | None = None


class ProjectStateInput(BaseModel):
    step: int | None = None
    name: str | None = None
    pages: list | None = None
    outFiles: list | None = None
    translated: str | None = None
    cleanDone: bool | None = None
    cleanReviewed: bool | None = None
    renderDone: bool | None = None
    zipDone: bool | None = None
    markedDone: bool | None = None
    settings: dict | None = None
    sourcePath: str | None = None
    sourceMode: str | None = None


class ScanFolderInput(BaseModel):
    path: str


class CrawlerMapInput(BaseModel):
    url: str
    series_name: str
    target_dir: str | None = None
    max_chapters: int = 500


class CrawlerDownloadInput(BaseModel):
    series_name: str
    project_id: str | None = None
    target_dir: str | None = None
    mode: str = "missing"  # "missing", "all", "range"
    range_from: float = 0
    range_to: float = 1


class CrawlerScriptInput(BaseModel):
    content: str


class CreateChapterInput(BaseModel):
    name: str | None = None
    chapter_number: int | None = None
    source_path: str | None = None
    source_mode: str = "internal"
    settings: dict | None = None


@app.get("/api/projects")
def list_projects() -> list:
    pm = ProjectManager()
    return pm.list_projects()


@app.post("/api/projects")
def create_project(data: CreateProjectInput) -> dict:
    pm = ProjectManager()
    return pm.create_project(
        name=data.name,
        source_path=data.source_path,
        source_mode=data.source_mode,
        settings=data.settings,
    )


@app.get("/api/projects/{project_id}")
def get_project(project_id: str) -> dict:
    pm = ProjectManager()
    proj = pm.get_project(project_id)
    if proj is None:
        raise HTTPException(404, "پروژه یافت نشد.")
    return proj


@app.post("/api/projects/{project_id}/save-state")
def save_project_state(project_id: str, data: ProjectStateInput) -> dict:
    pm = ProjectManager()
    state_dict = data.model_dump(exclude_unset=True)
    proj = pm.save_project_state(project_id, state_dict)
    if proj is None:
        raise HTTPException(404, "پروژه یافت نشد.")
    return proj


@app.post("/api/projects/{project_id}/sync")
def sync_project(project_id: str) -> dict:
    pm = ProjectManager()
    proj = pm.get_project(project_id)
    if proj is None:
        raise HTTPException(404, "پروژه یافت نشد.")
    chapters = pm.sync_project_folders(project_id, proj.get("name"))
    refreshed = pm.get_project(project_id)
    return {"ok": True, "project": refreshed, "chapters": chapters}


@app.post("/api/projects/{project_id}/open-folder")
def open_project_folder_in_explorer(project_id: str) -> dict:
    import subprocess
    pm = ProjectManager()
    proj = pm.get_project(project_id)
    if proj is None:
        raise HTTPException(404, "پروژه یافت نشد.")
    
    storage_path = proj.get("storagePath") or str(pm.get_storage_path(proj.get("name", project_id)))
    path_obj = Path(storage_path).resolve()
    path_obj.mkdir(parents=True, exist_ok=True)
    (path_obj / "en").mkdir(parents=True, exist_ok=True)
    (path_obj / "fa").mkdir(parents=True, exist_ok=True)
    
    try:
        if platform.system() == "Windows":
            os.startfile(str(path_obj))
        elif platform.system() == "Darwin":
            subprocess.run(["open", str(path_obj)], check=False)
        else:
            subprocess.run(["xdg-open", str(path_obj)], check=False)
        return {"ok": True, "path": str(path_obj)}
    except Exception as exc:
        return {"ok": False, "path": str(path_obj), "error": str(exc)}


@app.delete("/api/projects/{project_id}")
def delete_project(project_id: str) -> dict:
    pm = ProjectManager()
    success = pm.delete_project(project_id)
    if not success:
        raise HTTPException(404, "پروژه یافت نشد.")
    return {"id": project_id, "ok": True}


@app.post("/api/projects/scan-folder")
def scan_project_folder(data: ScanFolderInput) -> dict:
    pm = ProjectManager()
    files = pm.scan_local_folder(data.path)
    return {"path": data.path, "files": files, "count": len(files)}


@app.post("/api/projects/browse-folder")
async def browse_project_folder() -> dict:
    from app.projects import pick_folder_native
    path = await asyncio.to_thread(pick_folder_native)
    return {"path": path, "canceled": not bool(path)}


_crawler_state: dict = {"running": False, "status": "idle", "progress": {}}


@app.get("/api/crawler/status")
def get_crawler_status() -> dict:
    if _crawler_state.get("running"):
        return _crawler_state
    from app.download_jobs import download_manager
    return download_manager.latest_status()


@app.post("/api/crawler/cancel")
def cancel_crawler() -> dict:
    _crawler_state["cancel_requested"] = True
    from app.download_jobs import download_manager
    download_manager.cancel_all_running()
    return {"ok": True}


def _resolve_crawler_project_path(series_name: str, target_dir: str | None) -> Path:
    from app.crawler import sanitize_filename
    safe_name = sanitize_filename(series_name)
    if target_dir and target_dir.strip():
        root = Path(target_dir.strip())
    else:
        root = Path(os.environ.get("T4_DATA_DIR", str(Path.home() / ".t4-translate"))) / "manhwa"
    root.mkdir(parents=True, exist_ok=True)
    return root / safe_name


@app.get("/api/crawler/script")
def get_crawler_script() -> dict:
    from app import crawler_sites

    content = crawler_sites.ensure_script()
    rules, error = crawler_sites.validate_script(content)
    return {
        "path": str(crawler_sites.script_path()),
        "content": content,
        "valid": error is None,
        "error": error,
        "sites": [rule.get("name") for rule in rules],
        "default": crawler_sites.DEFAULT_SCRIPT,
    }


@app.put("/api/crawler/script")
def save_crawler_script(data: CrawlerScriptInput) -> dict:
    from app import crawler_sites

    rules, error = crawler_sites.validate_script(data.content)
    if error:
        raise HTTPException(400, error)
    crawler_sites.save_script(data.content)
    return {"ok": True, "path": str(crawler_sites.script_path()), "sites": [rule.get("name") for rule in rules]}


@app.post("/api/crawler/script/reset")
def reset_crawler_script() -> dict:
    from app import crawler_sites

    content = crawler_sites.reset_script()
    rules, error = crawler_sites.validate_script(content)
    return {
        "ok": error is None,
        "path": str(crawler_sites.script_path()),
        "content": content,
        "valid": error is None,
        "error": error,
        "sites": [rule.get("name") for rule in rules],
    }


@app.post("/api/crawler/map")
async def crawler_build_map(data: CrawlerMapInput) -> dict:
    from app.crawler import MangaCrawler
    if not data.url.strip():
        raise HTTPException(400, "آدرس اینترنتی (URL) الزامی است.")
    if not data.series_name.strip():
        raise HTTPException(400, "نام پروژه الزامی است.")

    proj_path = _resolve_crawler_project_path(data.series_name, data.target_dir)
    crawler = MangaCrawler(proj_path)

    _crawler_state.update({"running": True, "status": "mapping", "cancel_requested": False, "progress": {}})

    def report(info: dict):
        _crawler_state["progress"] = info

    def check_cancel() -> bool:
        return bool(_crawler_state.get("cancel_requested"))

    try:
        manifest = await asyncio.to_thread(
            crawler.build_map,
            start_url=data.url.strip(),
            series_name=data.series_name.strip(),
            max_chapters=data.max_chapters,
            on_progress=report,
            cancel_check=check_cancel,
        )
        return {
            "ok": True,
            "manifest": manifest,
            "projectPath": str(proj_path),
            "enPath": str(crawler.en_dir),
            "faPath": str(crawler.fa_dir),
            "chaptersCount": len(manifest.get("chapters", [])),
        }
    except Exception as exc:
        raise HTTPException(500, f"خطا در بررسی چپترها: {str(exc)}") from None
    finally:
        _crawler_state["running"] = False
        _crawler_state["status"] = "idle"


@app.post("/api/crawler/download")
async def crawler_start_download(data: CrawlerDownloadInput) -> dict:
    from app.crawler import MangaCrawler
    from app.download_jobs import download_manager
    if not data.series_name.strip():
        raise HTTPException(400, "نام پروژه الزامی است.")

    proj_path = _resolve_crawler_project_path(data.series_name, data.target_dir)
    crawler = MangaCrawler(proj_path)
    manifest = crawler.load_manifest()
    if not manifest.get("chapters"):
        raise HTTPException(400, "هیچ چپتری برای دانلود پیدا نشد. ابتدا آدرس چپترها را بررسی کنید.")

    job = download_manager.start(
        series_name=data.series_name.strip(),
        project_id=data.project_id,
        proj_path=proj_path,
        mode=data.mode,
        range_from=data.range_from,
        range_to=data.range_to,
    )
    return {
        "ok": True,
        "jobId": job["jobId"],
        "job": job,
        "projectPath": str(proj_path),
        "enPath": str(crawler.en_dir),
        "faPath": str(crawler.fa_dir),
    }


@app.get("/api/projects/{project_id}/chapters")
def list_project_chapters(project_id: str) -> list:
    pm = ProjectManager()
    return pm.list_chapters(project_id)


@app.post("/api/projects/{project_id}/chapters")
def create_project_chapter(project_id: str, data: CreateChapterInput) -> dict:
    pm = ProjectManager()
    try:
        return pm.create_chapter(
            project_id=project_id,
            name=data.name,
            chapter_number=data.chapter_number,
            source_path=data.source_path,
            source_mode=data.source_mode,
            settings=data.settings,
        )
    except ValueError as e:
        raise HTTPException(404, str(e)) from None


@app.get("/api/projects/{project_id}/chapters/{chapter_id}")
def get_project_chapter(project_id: str, chapter_id: str) -> dict:
    pm = ProjectManager()
    ch = pm.get_chapter(project_id, chapter_id)
    if ch is None:
        raise HTTPException(404, "چپتر یافت نشد.")
    pages = ch.get("pages") or []
    if pages and any((not pg.get("text") and not pg.get("noText") and pg.get("jobId")) for pg in pages):
        from app.batch_queue import format_source_items, build_batch_text
        healed = []
        changed = False
        for pg in pages:
            pg = dict(pg)
            if not pg.get("text") and not pg.get("noText") and pg.get("jobId"):
                try:
                    src = translation_source(pg["jobId"])
                    items = src.get("items") or []
                    txt = format_source_items(items)
                    pg["revision"] = src.get("revision") or ""
                    pg["text"] = txt
                    pg["sourceItems"] = items
                    pg["noText"] = not bool(txt.strip())
                    pg["state"] = "done" if pg["noText"] else "extracted"
                    changed = True
                except Exception:
                    pass
            healed.append(pg)
        if changed:
            ch = pm.save_chapter_state(
                project_id, chapter_id,
                {"pages": healed, "combined": build_batch_text(healed)},
            ) or ch
    return ch


@app.post("/api/projects/{project_id}/chapters/{chapter_id}/save-state")
def save_project_chapter_state(project_id: str, chapter_id: str, data: ProjectStateInput) -> dict:
    pm = ProjectManager()
    state_dict = data.model_dump(exclude_unset=True)
    ch = pm.save_chapter_state(project_id, chapter_id, state_dict)
    if ch is None:
        raise HTTPException(404, "چپتر یافت نشد.")
    return ch


@app.post("/api/projects/{project_id}/chapters/{chapter_id}/activate")
def activate_project_chapter(project_id: str, chapter_id: str) -> dict:
    pm = ProjectManager()
    proj = pm.set_active_chapter(project_id, chapter_id)
    if proj is None:
        raise HTTPException(404, "چپتر یا پروژه یافت نشد.")
    return proj


@app.delete("/api/projects/{project_id}/chapters/{chapter_id}")
def delete_project_chapter(project_id: str, chapter_id: str) -> dict:
    pm = ProjectManager()
    success = pm.delete_chapter(project_id, chapter_id)
    if not success:
        raise HTTPException(404, "چپتر یافت نشد.")
    return {"id": chapter_id, "ok": True}




class BatchQueueInput(BaseModel):
    stage: str
    chapterIds: list[str]


def _queue_handlers():
    from app.batch_queue import QueueHandlers

    async def _translation_source(job_id: str) -> dict:
        return await asyncio.to_thread(translation_source, job_id)

    async def _save_translations(job_id: str, rev: str, text: str, promo: str) -> dict:
        return await save_translation(
            job_id,
            TranslationInput(sourceRevision=rev or None, text=text, promo=promo),
        )

    async def _clean(job_id: str) -> dict:
        return await clean_job(job_id, CleanInput())

    return QueueHandlers(
        read_image_from_path=_read_image_from_path,
        slice_job=lambda job_id: batch_slice(SliceInput(jobId=job_id)),
        run_ocr=run_ocr,
        translation_source=_translation_source,
        save_translations=_save_translations,
        run_clean=_clean,
        run_render=render_job,
    )


@app.get("/api/projects/{project_id}/batch-queue")
def get_project_batch_queue(project_id: str, jobId: str | None = None) -> dict:
    from app.batch_queue import queue_manager
    return queue_manager.get_status(project_id, job_id=jobId)


@app.get("/api/background-jobs")
def list_background_jobs() -> dict:
    from app.batch_queue import queue_manager
    from app.download_jobs import download_manager

    jobs = download_manager.list_jobs() + queue_manager.list_jobs()
    jobs.sort(
        key=lambda j: (
            0 if j.get("status") == "running" else (1 if j.get("status") == "queued" else 2),
            -(len(j.get("createdAt") or "")),
            j.get("createdAt") or "",
        )
    )
    # Sort within same priority by createdAt descending
    active = [j for j in jobs if j.get("status") in ("running", "queued")]
    finished = [j for j in jobs if j.get("status") not in ("running", "queued")]
    active.sort(key=lambda j: j.get("createdAt") or "", reverse=True)
    finished.sort(key=lambda j: j.get("createdAt") or "", reverse=True)
    ordered = active + finished
    return {
        "jobs": ordered,
        "activeCount": len(active),
    }


@app.get("/api/background-jobs/{job_id}")
def get_background_job(job_id: str) -> dict:
    from app.batch_queue import queue_manager
    from app.download_jobs import download_manager

    job = download_manager.get_job(job_id) or queue_manager.get_job(job_id)
    if job is None:
        raise HTTPException(404, "جاب یافت نشد.")
    return job


@app.post("/api/background-jobs/{job_id}/cancel")
def cancel_background_job(job_id: str) -> dict:
    from app.batch_queue import queue_manager
    from app.download_jobs import download_manager

    job = download_manager.cancel_job(job_id) or queue_manager.cancel_job(job_id)
    if job is None:
        raise HTTPException(404, "جاب یافت نشد.")
    return job


@app.post("/api/background-jobs/{job_id}/dismiss")
def dismiss_background_job(job_id: str) -> dict:
    from app.batch_queue import queue_manager
    from app.download_jobs import download_manager

    ok = download_manager.dismiss_job(job_id) or queue_manager.dismiss_job(job_id)
    if not ok:
        raise HTTPException(400, "جاب یافت نشد یا هنوز در حال اجراست.")
    return {"ok": True, "jobId": job_id}


@app.post("/api/projects/{project_id}/batch-queue")
async def start_project_batch_queue(project_id: str, data: BatchQueueInput) -> dict:
    from app.batch_queue import queue_manager
    try:
        return queue_manager.start(
            project_id=project_id,
            stage=data.stage,
            chapter_ids=data.chapterIds,
            handlers=_queue_handlers(),
        )
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


class BatchQueueExportInput(BaseModel):
    chapterIds: list[str]
    quality: int = 90


@app.post("/api/projects/{project_id}/batch-queue/cancel")
def cancel_project_batch_queue(project_id: str) -> dict:
    from app.batch_queue import queue_manager
    return queue_manager.cancel(project_id)


@app.post("/api/projects/{project_id}/batch-queue/export-zip")
async def export_project_batch_queue_zip(project_id: str, data: BatchQueueExportInput) -> dict:
    from app.batch_queue import is_plain_page

    pm = ProjectManager()
    proj = pm.get_project(project_id)
    if proj is None:
        raise HTTPException(404, "پروژه یافت نشد.")

    root = exports_dir()
    archives: list[dict] = []
    exported_ids: list[str] = []

    for cid in data.chapterIds:
        ch = pm.get_chapter(project_id, cid)
        if not ch:
            continue
        pages = ch.get("pages") or []
        out_files = ch.get("outFiles") or []
        plain_ids = {p["jobId"] for p in pages if is_plain_page(p)}
        folder = str(ch.get("chapterNumber") or 1)

        export_list = []
        if out_files:
            for f in out_files:
                pieces = f.get("pieces") or []
                if not pieces:
                    continue
                if len(pieces) == 1 and pieces[0].get("top", 0) == 0:
                    jid = pieces[0]["jobId"]
                    export_list.append(
                        BatchExportItem(jobId=jid, name=f["name"], source=(jid in plain_ids))
                    )
                else:
                    export_list.append(
                        BatchExportItem(
                            jobId=pieces[0]["jobId"],
                            name=f["name"],
                            pieces=[
                                {
                                    "jobId": pc["jobId"],
                                    **({"top": int(pc["top"]), "bottom": int(pc["bottom"])}
                                       if pc.get("bottom") is not None
                                       else {}),
                                    **({"source": True} if pc["jobId"] in plain_ids else {}),
                                }
                                for pc in pieces
                            ],
                        )
                    )
        elif pages:
            for p in pages:
                jid = p["jobId"]
                export_list.append(
                    BatchExportItem(jobId=jid, name=p["name"], source=(jid in plain_ids))
                )

        if not export_list:
            continue

        sub_body = BatchExportInput(items=export_list, quality=data.quality, folder=folder)
        sub_items = _export_items(sub_body)
        sub_archive, _ = await _build_batch_zip(sub_items, data.quality, folder)
        sub_id = uuid.uuid4().hex
        target = root / f"{sub_id}.zip"
        try:
            os.replace(sub_archive, target)
        except OSError:
            sub_archive.unlink(missing_ok=True)
            raise HTTPException(500, "ذخیرهٔ فایل خروجی ناموفق بود.") from None

        zip_name = _chapter_zip_filename(ch)
        archives.append({
            "chapterId": cid,
            "url": f"/api/batch/export/file/{sub_id}.zip?filename={quote(zip_name)}",
            "filename": zip_name,
        })
        exported_ids.append(cid)

    if not exported_ids:
        raise HTTPException(400, "هیچ چپتری برای ساخت ZIP آماده نبود.")

    # ثبت همزمان zipDone پس از آماده شدن همهٔ فایل‌ها تا لیست هنگام ساخت کم نشود.
    for cid in exported_ids:
        pm.save_chapter_state(project_id, cid, {"zipDone": True})

    _prune_exports(root)
    return {
        "archives": archives,
        "exportedIds": exported_ids,
    }


# Only enabled by the packaged desktop launcher; development uses Vite separately.
if os.environ.get("T4_DESKTOP") == "1":
    app.add_middleware(DesktopOriginGuard)
    web_dir = os.environ.get("T4_WEB_DIR")
    if not web_dir or not Path(web_dir, "index.html").is_file():
        raise RuntimeError("Desktop frontend is missing")
    app.mount("/", StaticFiles(directory=web_dir, html=True), name="desktop-ui")
