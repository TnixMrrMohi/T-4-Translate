"""Experimental CPU OCR adapter. The optional package includes its own models.

صفحهٔ وب‌تون معمولاً بلند است (مثلاً ۶۹۰×۵۸۸۰). دادن کل صفحه به موتور تشخیص متن
حافظهٔ زیادی می‌برد، چون موتور تصویر را یک‌جا مقیاس و پردازش می‌کند. اینجا صفحه به
نوارهای افقی با هم‌پوشانی شکسته می‌شود؛ هر نوار جدا خوانده و کادرها به مختصات صفحه
جابه‌جا می‌شوند. اندازه‌گیری روی یک صفحهٔ ۴ مگاپیکسلی: اوج حافظه از حدود ۹۶۰ به
حدود ۴۰۰ مگابایت و زمان از ۶٫۲ به ۴٫۴ ثانیه رسید.
"""
from functools import lru_cache
import logging
import math
from pathlib import Path
import time
from typing import Callable

import numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = 250_000_000

from . import diagnostics, hardware, progress

# ارتفاع هر نوار و هم‌پوشانی آن؛ هم‌پوشانی باید از بلندترین خط متن بیشتر باشد تا
# خطی که روی مرز نوار می‌افتد، دست‌کم در یکی از دو نوار کامل دیده شود.
STRIP_HEIGHT = 1000
STRIP_OVERLAP = 100

# --- بازخوانی خط‌به‌خط ---------------------------------------------------------
# موتور تشخیص، همهٔ کادرهای یک تصویر را یک‌جا و با نسبتِ همان دسته به مدل بازشناسی
# می‌دهد؛ خط کج و فونتِ کشیدهٔ کمیک در آن مسیر خراب خوانده می‌شد (نمونهٔ واقعی:
# «THIS IS MY» → «KW SI SIHI» حتی با اطمینان ۰٫۹۷). این‌جا بعد از تشخیص، هر خط
# جداگانه از کادرِ خودش بریده، صاف و بزرگ می‌شود و تنها همان تکه به مدل می‌رود.
# اندازه‌گیری روی ۴۸ حالت (۶ جمله × ۴ فونت/اندازه/کجی): خواندن دسته‌ای ۱۴ مورد
# درست، خواندن خط‌به‌خط ۳۱ مورد درست.
MIN_LINE_HEIGHT = 32      # ارتفاع پایه برای بازشناسی (مدل با ارتفاع ۳۲ و درون‌یابی خطی بدون هاله کار می‌کند)
MAX_LINE_SCALE = 4.0      # بزرگ‌تر از این، متن ریز بی‌دلیل کند می‌شود
MAX_LINE_WIDTH = 2400     # پهنای هدفِ پس از بزرگ‌نمایی؛ تکهٔ طبیعیِ پهن کوچک نمی‌شود
RETRY_CONFIDENCE = 0.80   # زیر این مقدار، نسخهٔ خاکستریِ متعادل‌شده هم امتحان می‌شود
FLIP_CONFIDENCE = 0.55    # زیر این مقدار، تکه ۱۸۰ درجه چرخانده و دوباره خوانده می‌شود
VERTICAL_ASPECT = 2.0     # کادر بلند و باریک (ارتفاع ≥ ۲ عرض) احتمالاً متن ۹۰ درجه است
VERTICAL_READ_PAD = 0.18       # حاشیهٔ برشِ خواندن؛ نویسهٔ آخر به کمی فضای بعدش نیاز دارد
VERTICAL_READ_MAX_PAD = 96
VERTICAL_BOX_PAD = 0.10        # حاشیهٔ کادری که ذخیره/درج می‌شود
VERTICAL_BOX_MAX_PAD = 56

# گزارش پیشرفت: (کسر ۰ تا ۱، نام مرحله)
ProgressReporter = Callable[[float, str], None]


class OcrUnavailable(Exception):
    pass


INSTALL_HINT = 'python -m pip install -e ".[ocr-experimental]"'

# پس از OOM روی GPU (DirectML/CUDA)، موتور با CPU بازسازی می‌شود و دیگر GPU
# امتحان نمی‌شود؛ وگرنه هر نوار همان خطا را تکرار می‌کرد.
_gpu_disabled = False


def _is_gpu_oom(exc: BaseException) -> bool:
    """آیا خطا «کمبود حافظهٔ GPU» یا تعلیق سخت‌افزاری است؟"""
    message = str(exc).lower()
    return ("8007000e" in message or "not enough memory" in message
            or "out of memory" in message or "outofmemory" in message
            or "887a0005" in message or "887a0006" in message or "887a0007" in message
            or "device removed" in message or "device suspended" in message or "device reset" in message)


def _disable_gpu() -> None:
    """غیرفعال‌کردن GPU برای بقیهٔ این فرایند و بازسازی موتور روی CPU."""
    global _gpu_disabled
    _gpu_disabled = True
    _engine.cache_clear()


def _silence_rapidocr_logs() -> None:
    """ساکت‌کردن لاگ INFO داخلی RapidOCR («OrtInferSession»).

    هر ساخت موتور OCR سه خط «Windows 10 or above detected, try to use DirectML...»
    چاپ می‌کند و چون هر کار در فرایند جدا اجرا می‌شود (max_tasks_per_child=1)،
    کنسول و فایل دیباگ پر از همین خطوط تکراری می‌شود. لاگر RapidOCR سطح DEBUG
    دارد و هندلر خودش را اضافه می‌کند؛ پس پیش از ساخت موتور، همان لاگرِ کش‌شده
    را به WARNING می‌بریم و هندلرش را برمی‌داریم تا هیچ‌چیز چاپ نشود. اگر ساختار
    داخلی بسته عوض شده باشد، بی‌صدا رد می‌شویم (فقط لاگ می‌ماند، برنامه کار می‌کند).
    """
    try:
        from rapidocr_onnxruntime.utils.logger import get_logger

        logger = get_logger("OrtInferSession")
        logger.setLevel(logging.WARNING)
        for handler in list(logger.handlers):
            logger.removeHandler(handler)
    except Exception:  # noqa: BLE001 - ساکت‌کردن لاگ نباید جلوی کار را بگیرد
        pass


@lru_cache(maxsize=1)
def _engine():
    """موتور OCR؛ مدل دقیق اگر نصب باشد، وگرنه مدل همراهِ بستهٔ RapidOCR."""
    started = time.perf_counter()
    diagnostics.log_event("ocr.engine.init.start")
    try:
        from rapidocr_onnxruntime import RapidOCR
    except ImportError as exc:
        diagnostics.log_exception("ocr.engine.import.failed", errorType=type(exc).__name__, error=str(exc))
        # پیام باید بگوید *چه چیزی* کم است و چگونه نصب می‌شود؛ پیام کلیِ
        # «نصب نشده یا قابل اجرا نیست» کاربر را در بن‌بست می‌گذاشت.
        missing = getattr(exc, 'name', None) or 'rapidocr_onnxruntime'
        raise OcrUnavailable(
            'موتور آزمایشی OCR نصب نیست: بستهٔ '
            f'«{missing}» پیدا نشد. برای نصب: {INSTALL_HINT} '
            '(در لینوکس بدون رابط گرافیکی: python -m pip install opencv-python-headless)'
        ) from exc
    except OSError as exc:
        diagnostics.log_exception("ocr.engine.import.failed", errorType=type(exc).__name__, error=str(exc))
        # بسته نصب است ولی کتابخانهٔ سیستمی‌اش بارگذاری نمی‌شود (اغلب libGL).
        raise OcrUnavailable(
            'موتور OCR نصب است ولی کتابخانهٔ سیستمیِ لازم بارگذاری نشد؛ اغلب '
            'libGL در لینوکس بدون رابط گرافیکی است. راه‌حل: '
            'python -m pip install opencv-python-headless. '
            f'جزئیات: {exc}'
        ) from exc
    _silence_rapidocr_logs()
    import_started = time.perf_counter()
    profile = hardware.current_profile(refresh=True)
    # پردازش ۱۰۰٪ روی CPU انجام می‌شود؛ شتاب‌دهنده‌های GPU برای پایداری کامل و جلوگیری از خطاهای حافظه خاموش هستند
    use_cuda = False
    use_dml = False
    use_server = False
    options = {}
    options.update(intra_op_num_threads=profile['cpuThreads'], inter_op_num_threads=1,
                   use_cuda=False,
                   use_dml=False)
    for module in ('det','cls','rec'):
        options[f'{module}_use_cuda'] = False
        options[f'{module}_use_dml'] = False
    options.update(use_cls=False,
                   rec_batch_num=1 if profile['name'] == 'Low' else 6,
                   cls_batch_num=1 if profile['name'] == 'Low' else 6,
                   det_limit_type='max',
                   det_limit_side_len={'Medium': 960, 'Low': 640}.get(profile['name'], 960),
                   det_unclip_ratio=1.5,
                   det_thresh=0.3,
                   det_box_thresh=0.55)
    custom_model = any(key.endswith('_model_path') for key in options)
    diagnostics.log_event(
        "ocr.engine.package.ready", elapsedMs=round((import_started - started) * 1000, 1),
        customModel=custom_model,
    )
    import psutil
    proc = psutil.Process()
    rss_before_mb = round(proc.memory_info().rss / (1024 * 1024), 2)

    if custom_model:
        model_started = time.perf_counter()
        try:
            engine = RapidOCR(**options)
            rss_after_mb = round(proc.memory_info().rss / (1024 * 1024), 2)
            diagnostics.log_event(
                "ocr.engine.init.done", modelSource="custom", customModel=True,
                elapsedMs=round((time.perf_counter() - started) * 1000, 1),
                modelLoadMs=round((time.perf_counter() - model_started) * 1000, 1),
            )
            diagnostics.log_stage1(
                "OCR_MODEL_LOADED",
                "High-accuracy custom OCR model (PP-OCRv4 server) initialized into memory",
                modelSource="custom_server",
                loadMs=round((time.perf_counter() - model_started) * 1000, 1),
                detLimitSideLen=options.get("det_limit_side_len"),
                recBatchNum=options.get("rec_batch_num"),
                cpuThreads=profile["cpuThreads"],
                providers=profile["providers"],
                rssBeforeMb=rss_before_mb,
                rssAfterMb=rss_after_mb,
                rssDeltaMb=round(rss_after_mb - rss_before_mb, 2),
            )
            return engine
        except Exception as exc:  # noqa: BLE001 - مدل دقیق لود نشد؛ مدل پیش‌فرض می‌آید
            diagnostics.log_exception(
                "ocr.engine.custom_model.failed", errorType=type(exc).__name__, error=str(exc),
                modelLoadMs=round((time.perf_counter() - model_started) * 1000, 1),
            )
            diagnostics.log_stage1(
                "OCR_MODEL_FALLBACK",
                "Custom server OCR model failed to load; falling back to bundled mobile model",
                error=str(exc),
            )
    model_started = time.perf_counter()
    try:
        fallback_options = {k:v for k,v in options.items() if not k.endswith('_model_path') and k!='rec_keys_path'}
        engine = RapidOCR(**fallback_options)
        detector=getattr(getattr(engine,'text_det',None),'infer',None)
        if detector and getattr(detector,'session',None): hardware.confirm_session(detector.session)
        rss_after_mb = round(proc.memory_info().rss / (1024 * 1024), 2)
        diagnostics.log_event(
            "ocr.engine.init.done", modelSource="bundled", customModel=False,
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            modelLoadMs=round((time.perf_counter() - model_started) * 1000, 1),
        )
        diagnostics.log_stage1(
            "OCR_MODEL_LOADED",
            "Bundled mobile OCR model (RapidOCR) initialized into memory",
            modelSource="bundled_mobile",
            loadMs=round((time.perf_counter() - model_started) * 1000, 1),
            detLimitSideLen=options.get("det_limit_side_len"),
            recBatchNum=options.get("rec_batch_num"),
            cpuThreads=profile["cpuThreads"],
            providers=profile["providers"],
            rssBeforeMb=rss_before_mb,
            rssAfterMb=rss_after_mb,
            rssDeltaMb=round(rss_after_mb - rss_before_mb, 2),
        )
        return engine
    except Exception as exc:
        diagnostics.log_exception(
            "ocr.engine.init.failed", errorType=type(exc).__name__, error=str(exc),
            elapsedMs=round((time.perf_counter() - started) * 1000, 1),
        )
        raise OcrUnavailable(f'بارگذاری مدل OCR ناموفق بود: {exc}') from exc


def _model_options() -> dict:
    """مسیر مدل‌های دقیق‌تر، اگر یک‌بار دانلود شده باشند.

    مدل‌های سنگین‌تر (PP-OCR server) در انبار مدل‌ها نگه‌داری می‌شوند؛ چون بیرون از
    پوشهٔ نصب‌اند، با آپدیت برنامه دوباره دانلود نمی‌شوند. اگر نبودند، همان مدل
    پیش‌فرضِ بستهٔ RapidOCR استفاده می‌شود. فهرست نویسه‌ها هم کنار مدل دانلود
    می‌شود؛ بدون آن، خروجی مدل server به متن بی‌معنا تبدیل می‌شد.
    """
    try:
        from . import models

        if not models.is_installed('ocr-server'):
            return {}
        det = models.model_path('ocr-server', 'ch_PP-OCRv4_det_server_infer.onnx')
        rec = models.model_path('ocr-server', 'ch_PP-OCRv4_rec_server_infer.onnx')
        keys = models.model_path('ocr-server', 'ch_dict.txt')
    except Exception:  # noqa: BLE001
        return {}
    if det is None or rec is None:
        return {}
    options = {'det_model_path': str(det), 'rec_model_path': str(rec)}
    if keys is not None:
        options['rec_keys_path'] = str(keys)
    return options


def engine_status() -> dict:
    """وضعیت موتور OCR بدون اجرای تشخیص؛ رابط پیش از کلیک آن را نشان می‌دهد."""
    try:
        _engine()
    except OcrUnavailable as exc:
        return {'ready': False, 'provider': 'rapidocr-experimental', 'detail': str(exc)}
    except Exception as exc:  # pragma: no cover - محافظِ نهایی
        return {'ready': False, 'provider': 'rapidocr-experimental', 'detail': str(exc)}
    return {'ready': True, 'provider': 'rapidocr-experimental', 'detail': ''}


def _load_bgr(path) -> np.ndarray:
    """تصویر را به آرایهٔ BGR می‌خواند.

    موتور OCR آرایهٔ سه‌کاناله را BGR فرض می‌کند و تصویرِ مسیر/PIL را RGB می‌گیرد و
    خودش تبدیل می‌کند؛ اگر تصویر RGB را بدون تبدیل بدهیم، کانال‌ها جابه‌جا می‌شوند و
    تصمیم مدل روی لبه‌های نازک عوض می‌شود. یک‌بار این‌جا درست می‌کنیم تا همهٔ
    مسیرها (صفحهٔ کوتاه و نوارهای صفحهٔ بلند) یکسان باشند.
    """
    try:
        import cv2
    except (ImportError, OSError) as exc:  # pragma: no cover - وابستگی نصب‌شده
        raise OcrUnavailable('ابزار پردازش تصویر برای OCR نصب نشده است.') from exc
    image = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if image is None:
        with Image.open(path) as source:
            image = np.array(source.convert('RGB'))[:, :, ::-1]
    return np.ascontiguousarray(image)


def _collision_free_horizontal_pad(
    quad: np.ndarray,
    other_quads: list[np.ndarray] | None = None,
    target_pad_w: float = 0.03,
    safe_clearance: float = 16.0,
) -> tuple[float, float]:
    """محاسبهٔ حاشیهٔ افقی بدون برخورد:
    اگر کادر همسایه‌ای نزدیک بود، اصلاً گسترش انجام نمی‌شود (۰٫۰).
    اما اگر خط تنها و آزاد بود، با خیال راحت گسترش اعمال می‌شود.
    """
    try:
        pts = np.asarray(quad, dtype=np.float32)
    except (TypeError, ValueError):
        return 0.0, 0.0
    if pts.shape != (4, 2):
        return 0.0, 0.0
    p0, p1 = pts[0], pts[1]
    dx = p1 - p0
    w = float(np.linalg.norm(dx))
    dy = pts[3] - p0
    h = float(np.linalg.norm(dy))
    if w < 1.0 or h < 1.0:
        return 0.0, 0.0

    pad = target_pad_w * w if w < 2500 else 0.0
    if not other_quads or len(other_quads) <= 1:
        return pad, pad

    u = dx / w
    v = dy / h
    pad_l = pad
    pad_r = pad

    for other in other_quads:
        try:
            o_pts = np.asarray(other, dtype=np.float32)
        except (TypeError, ValueError):
            continue
        if o_pts.shape != (4, 2) or np.array_equal(o_pts, pts):
            continue
        diff = o_pts - p0
        u_proj = np.dot(diff, u)
        v_proj = np.dot(diff, v)
        u_min, u_max = float(u_proj.min()), float(u_proj.max())
        v_min, v_max = float(v_proj.min()), float(v_proj.max())

        # هم‌پوشانی یا قرابت عمودی: آیا در همان تراز افقی قرار دارند؟
        v_overlap = min(h, v_max) - max(0.0, v_min)
        if v_overlap > -0.2 * h:
            # کادر همسایه در سمت چپ
            if u_max <= w * 0.5:
                gap_l = 0.0 - u_max
                if gap_l < safe_clearance:
                    pad_l = 0.0
                else:
                    pad_l = min(pad_l, max(0.0, gap_l - safe_clearance))
            # کادر همسایه در سمت راست
            elif u_min >= w * 0.5:
                gap_r = u_min - w
                if gap_r < safe_clearance:
                    pad_r = 0.0
                else:
                    pad_r = min(pad_r, max(0.0, gap_r - safe_clearance))

    return pad_l, pad_r


def _line_crop(image, quad, other_quads: list | None = None):
    """تکهٔ یک خط، صاف‌شده و بزرگ‌شده، از کادر چهارنقطه‌ای خودش.

    با تبدیل پرسپکتیو، کجیِ خط برداشته می‌شود و متن افقی و بی‌کشیدگی به مدل می‌رسد.
    قاعدهٔ گسترش: اگر کادر همسایه‌ای نزدیک بود، اصلاً گسترش داده نمی‌شود؛
    اگر خط تنها و آزاد بود، گسترش با خیال راحت اعمال می‌گردد.
    """
    import cv2

    try:
        points = np.asarray(quad, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if points.shape != (4, 2):
        return None
    width = float(max(np.linalg.norm(points[0] - points[1]),
                      np.linalg.norm(points[3] - points[2])))
    height = float(max(np.linalg.norm(points[0] - points[3]),
                       np.linalg.norm(points[1] - points[2])))
    if width < 4 or height < 4:
        return None

    # حاشیهٔ افقی: اگر همسایه نزدیک بود، صفر؛ اگر آزاد بود، گسترش کامل
    pad_l, pad_r = _collision_free_horizontal_pad(points, other_quads, target_pad_w=0.03, safe_clearance=16.0)

    u = (points[1] - points[0]) / max(1.0, width)
    exp_points = np.array([
        points[0] - u * pad_l,
        points[1] + u * pad_r,
        points[2] + u * pad_r,
        points[3] - u * pad_l,
    ], dtype=np.float32)
    ew = width + pad_l + pad_r
    eh = height

    target = np.array([[0, 0], [ew, 0], [ew, eh], [0, eh]], dtype=np.float32)
    matrix = cv2.getPerspectiveTransform(exp_points, target)
    crop = cv2.warpPerspective(image, matrix, (max(1, int(round(ew))),
                                               max(1, int(round(eh)))),
                               flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    scale = min(MAX_LINE_SCALE, max(1.0, MIN_LINE_HEIGHT / max(1.0, crop.shape[0])))
    if crop.shape[1] * scale > MAX_LINE_WIDTH:
        scale = max(1.0, MAX_LINE_WIDTH / max(1.0, crop.shape[1]))
    if scale > 1.0:
        crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_LINEAR)
    return crop


def _recognize_crop(engine, crop):
    """متن یک تکهٔ آماده را می‌خواند: (متن، اطمینان) یا `None`."""
    try:
        result = engine.text_rec([crop])[0]
    except Exception:  # noqa: BLE001 - یک خط خراب نباید کل صفحه را از کار بیندازد
        return None
    if not result:
        return None
    item = result[0]
    text = str(item[0]).strip()
    confidence = float(item[1]) if len(item) > 1 else 0.0
    return (text, confidence) if text else None


def _stable_crop_variants(crop):
    """نسخه‌های کمکیِ یک خط برای تلاش دوباره (فقط وقتی نتیجه ضعیف است)."""
    import cv2

    yield crop
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    yield cv2.cvtColor(cv2.equalizeHist(gray), cv2.COLOR_GRAY2BGR)


def _read_line(engine, image, quad, other_quads: list | None = None):
    """خواندن یک خط: (متن، اطمینان، چرخش).

    اگر نتیجهٔ مستقیم ضعیف بود، نسخهٔ تعادل‌یافته و برگردانده (۱۸۰ درجه) هم امتحان
    می‌شود. کادرِ بلند و باریک هم نشانهٔ متنِ ۹۰ درجه است: موتور بازشناسی فقط متن
    افقی را می‌خواند، پس تکه یک‌بار ۹۰ درجه چپ و یک‌بار راست می‌چرخد و اگر خواندنش
    بهتر شد، همان چرخش برای درج فارسی هم نگه داشته می‌شود.
    """
    crop = _line_crop(image, quad, other_quads=other_quads)
    if crop is None:
        return None
    best = None
    for variant in _stable_crop_variants(crop):
        found = _recognize_crop(engine, variant)
        if found and (best is None or found[1] > best[1]):
            best = found
        if best and best[1] >= RETRY_CONFIDENCE:
            break
    if best is None or best[1] < FLIP_CONFIDENCE:
        # متن وارونه/چرخیده؛ چرخش ۱۸۰ درجه گاهی تنها راه خواندن است.
        flipped = _recognize_crop(engine, np.ascontiguousarray(crop[::-1, ::-1]))
        if flipped and (best is None or flipped[1] > best[1]):
            best = flipped
    rotation = 0.0
    height, width = crop.shape[:2]
    if height >= width * VERTICAL_ASPECT:
        for angle, turns in ((90.0, 1), (-90.0, 3)):
            # نسخهٔ چرخیده هم مثل متن افقی با نسخهٔ تعادل‌یافته امتحان می‌شود؛
            # وگرنه متن‌های کم‌کنتراست به‌خاطر چند صدم اطمینان رد می‌شدند.
            turned = None
            for variant in _stable_crop_variants(np.ascontiguousarray(np.rot90(crop, turns))):
                found = _recognize_crop(engine, variant)
                if found and (turned is None or found[1] > turned[1]):
                    turned = found
                if turned and turned[1] >= RETRY_CONFIDENCE:
                    break
            if not turned or turned[1] < RETRY_CONFIDENCE:
                continue
            # خواندنِ برش عمودیِ بدون چرخش ذاتاً خراب است؛ پس همین خواندنِ
            # چرخیده (با اطمینان کافی) هم متن را می‌دهد و هم جهت چرخش را.
            best = turned
            rotation = angle
            break
    if best is None:
        return None
    return best[0], best[1], rotation


def _prefer_reread(batch: tuple[str, float], reread: tuple[str, float]) -> bool:
    """کدام نتیجه بهتر است: متنِ دسته‌ای یا متنِ تکهٔ صاف‌شده؟

    «اطمینان» معیار قابل اعتمادی نیست؛ روی نمونهٔ واقعیِ کاربر، خواندنِ غلط
    «KW SI SIHI» اطمینان ۰٫۹۷ داشت و خواندنِ درست «THIS IS MY» هم ۰٫۹۷. پس
    مقایسهٔ عددی، درست را رد می‌کرد. در عوض دو شرط ساده و سنجیده‌شده:

    * متن بازخوانی خالی نباشد و اطمینانش از حد پایه (``FLIP_CONFIDENCE``) کمتر نباشد.
    * تکه بریده نشده باشد: اگر متنِ دسته‌ای مطمئن است (≥ ۰٫۸) و بازخوانی متنی
      به‌مراتب کوتاه‌تر داده (زیر ۶۰٪ نویسه‌ها)، حق با دسته‌ای است.

    روی ۴۸ حالت آزمایشی (چهار اندازه/کجی، چند فونت): دسته‌ای ۱۴ مورد کامل درست،
    این قاعده ۳۱ مورد — و مقایسهٔ اطمینان فقط ۱۷ مورد.
    """
    batch_text, batch_confidence = batch
    reread_text, reread_confidence = reread
    if not reread_text.strip():
        return False
    if reread_confidence < FLIP_CONFIDENCE:
        return False
    if not batch_text.strip():
        return True
    if (batch_confidence >= RETRY_CONFIDENCE
            and len(reread_text) < len(batch_text) * 0.6):
        return False
    if batch_confidence >= 0.85 and reread_confidence < batch_confidence - 0.04:
        return False
    if (batch_confidence >= 0.85 and batch_text.count(' ') > reread_text.count(' ')
            and len(reread_text.replace(' ', '')) >= len(batch_text.replace(' ', '')) * 0.9):
        return False
    return True


def _reread(lines: list, image, on_progress=None) -> list:
    """بازخوانی خط‌به‌خطِ کادرهای تشخیص‌داده‌شده.

    کادرها از موتور تشخیص می‌آیند (همان‌ها که در پیش‌نمایش هم دیده می‌شوند) و متنِ
    دسته‌ای هم نگه داشته می‌شود؛ بعد هر خط از تکهٔ صاف‌شدهٔ خودش دوباره خوانده
    می‌شود و نتیجهٔ بهتر انتخاب می‌گردد. اگر بازخوانی شکست بخورد یا ضعیف‌تر بود،
    همان متنِ قبلی می‌ماند — هیچ متنی از دست نمی‌رود.
    """
    reread_started = time.perf_counter()
    engine = _engine()
    result = []
    total = len(lines)
    diagnostics.log_event("ocr.reread.start", lineCount=total)
    diagnostics.log_stage1(
        "OCR_READ_LINES_START",
        f"مرحله ۳ از ۴: آغاز استخراج و بازخوانی خطوط متن ({total} خط برای پردازش)",
        totalLines=total,
    )
    all_quads = [item[0] for item in lines if isinstance(item, (list, tuple)) and len(item) > 0]
    for index, item in enumerate(lines, 1):
        line_started = time.perf_counter()
        quad = item[0]
        text = str(item[1]) if len(item) > 1 and item[1] is not None else ''
        confidence = float(item[2]) if len(item) > 2 and item[2] is not None else 0.0
        better = _read_line(engine, image, quad, other_quads=all_quads)
        rotation = 0.0
        if better and _prefer_reread((text, confidence), better[:2]):
            text, confidence, rotation = better
        result.append((quad, text, confidence, rotation))
        line_ms = (time.perf_counter() - line_started) * 1000
        if on_progress:
            on_progress(index / max(1, total), 'ocr_read')
        if index == 1 or index == total or index % 10 == 0 or line_ms >= 2000:
            diagnostics.log_event(
                "ocr.reread.progress", line=index, lineCount=total,
                lineElapsedMs=round(line_ms, 1), elapsedMs=round((time.perf_counter() - reread_started) * 1000, 1),
            )
    diagnostics.log_event(
        "ocr.reread.done", lineCount=total,
        elapsedMs=round((time.perf_counter() - reread_started) * 1000, 1),
    )
    diagnostics.log_stage1(
        "OCR_READ_LINES_DONE",
        f"مرحله ۳ از ۴: استخراج و بازخوانی خطوط متن پایان یافت ({len(result)} خط)",
        linesExtracted=len(result),
        elapsedMs=round((time.perf_counter() - reread_started) * 1000, 1),
    )
    return result


def _punctuation_side_extension(strip_lab, valid_strip, bx0: int, bx1: int, by0: int, by1: int, side: str) -> float:
    """پیدا کردن گسترش افقی لازم برای علائم نگارشی چسبیده به ابتدای یا انتهای خط."""
    import cv2

    box_w = max(1, bx1 - bx0)
    box_h = max(1, by1 - by0)
    slice_w = max(24, min(max(box_w // 2, 1), int(round(1.6 * box_h))))
    if side == 'left':
        sx0, sx1 = bx0, min(bx1, bx0 + slice_w)
    else:
        sx0, sx1 = max(bx0, bx1 - slice_w), bx1

    bg_chunks = []
    if by0 >= 2:
        top_valid = valid_strip[0:by0, sx0:sx1]
        if np.any(top_valid):
            bg_chunks.append(strip_lab[0:by0, sx0:sx1][top_valid])
    if by1 + 2 <= strip_lab.shape[0]:
        bot_valid = valid_strip[by1:, sx0:sx1]
        if np.any(bot_valid):
            bg_chunks.append(strip_lab[by1:, sx0:sx1][bot_valid])
    bg_pixels = np.concatenate(bg_chunks, axis=0) if bg_chunks else np.empty((0, 3), dtype=np.float32)
    if len(bg_pixels) < 16:
        return 0.0
    bg_lab = np.median(bg_pixels, axis=0)

    box_valid = valid_strip[by0:by1, sx0:sx1]
    if not np.any(box_valid):
        return 0.0
    box_slice = strip_lab[by0:by1, sx0:sx1]
    in_dist_bg = np.linalg.norm(box_slice - bg_lab, axis=2)
    valid_vals = in_dist_bg[box_valid]
    if valid_vals.size < 8:
        return 0.0
    p95 = float(np.percentile(valid_vals, 95))
    if p95 < 18.0:
        return 0.0

    fg_thr = max(14.0, 0.45 * p95)
    in_fg = (in_dist_bg >= fg_thr) & box_valid
    if int(np.count_nonzero(in_fg)) < 8:
        return 0.0

    fg_pixels = box_slice[in_fg]
    fg_lab = np.median(fg_pixels, axis=0)
    fg_bg_d = float(np.linalg.norm(fg_lab - bg_lab))
    if fg_bg_d < 0.55 * float(np.median(in_dist_bg[in_fg])):
        brighter = fg_pixels[:, 0] >= bg_lab[0]
        if int(np.count_nonzero(brighter)) >= int(np.count_nonzero(~brighter)):
            fg_lab = np.median(fg_pixels[brighter], axis=0)
        else:
            fg_lab = np.median(fg_pixels[~brighter], axis=0)
        fg_bg_d = float(np.linalg.norm(fg_lab - bg_lab))
    if fg_bg_d < 18.0:
        return 0.0

    ys_f, xs_f = np.where(in_fg)
    ink_y0 = by0 + int(ys_f.min())
    ink_y1 = by0 + int(ys_f.max()) + 1
    ink_h = max(4.0, float(ink_y1 - ink_y0))
    edge_ink_x = float(sx0 + int(xs_f.min())) if side == 'left' else float(sx0 + int(xs_f.max()) + 1)

    max_reach = min(int(round(1.35 * ink_h)), bx0 if side == 'left' else strip_lab.shape[1] - bx1)
    if max_reach < 4:
        return 0.0
    inner_overlap = min(slice_w, max(6, int(round(0.35 * ink_h))))
    if side == 'left':
        zx0, zx1 = max(0, bx0 - max_reach), min(strip_lab.shape[1], bx0 + inner_overlap)
    else:
        zx0, zx1 = max(0, bx1 - inner_overlap), min(strip_lab.shape[1], bx1 + max_reach)
    zy0 = max(0, int(np.floor(ink_y0 - 0.15 * ink_h)))
    zy1 = min(strip_lab.shape[0], int(np.ceil(ink_y1 + 0.15 * ink_h)))
    if zx1 <= zx0 or zy1 <= zy0:
        return 0.0

    zone_lab = strip_lab[zy0:zy1, zx0:zx1]
    zone_valid = valid_strip[zy0:zy1, zx0:zx1]
    d_bg = np.linalg.norm(zone_lab - bg_lab, axis=2)
    d_fg = np.linalg.norm(zone_lab - fg_lab, axis=2)
    match = (
        zone_valid
        & (d_bg > max(14.0, 0.35 * fg_bg_d))
        & (d_fg < max(26.0, 0.38 * fg_bg_d))
    )
    num, labels, stats, _ = cv2.connectedComponentsWithStats(match.astype(np.uint8))
    if num <= 1:
        return 0.0

    min_area = max(4, int(round(0.003 * (ink_h ** 2))))
    min_dim = max(2.0, 0.075 * ink_h)
    max_comp_w = max(8.0, 0.85 * ink_h)
    max_comp_h = max(8.0, 1.25 * ink_h)
    band_y0 = ink_y0 - 0.06 * ink_h
    band_y1 = ink_y1 + 0.08 * ink_h

    candidates = []
    for cid in range(1, num):
        cx, cy, cw, ch, area = stats[cid]
        ax0, ax1 = float(cx + zx0), float(cx + cw + zx0)
        ay0, ay1 = float(cy + zy0), float(cy + ch + zy0)
        if side == 'left' and ax0 >= bx0:
            continue
        if side == 'right' and ax1 <= bx1:
            continue
        out_w = (min(ax1, float(bx0)) - ax0) if side == 'left' else (ax1 - max(ax0, float(bx1)))
        if ch > max_comp_h or out_w > max_comp_w or area < min_area or max(cw, ch) < min_dim:
            continue
        ov_y = max(0.0, min(ay1, band_y1) - max(ay0, band_y0))
        if ov_y < 0.75 * ch:
            continue
        out_mask = labels == cid
        comp_fg_d = d_fg[out_mask]
        comp_lab = zone_lab[out_mask]
        mean_fg_d = float(np.mean(comp_fg_d))
        p25_fg_d = float(np.percentile(comp_fg_d, 25))
        ab_d = float(np.linalg.norm(np.median(comp_lab[:, 1:], axis=0) - fg_lab[1:]))
        if (mean_fg_d > max(24.0, 0.28 * fg_bg_d)
                or p25_fg_d > max(16.0, 0.20 * fg_bg_d)
                or ab_d > max(15.0, 0.26 * fg_bg_d)):
            continue
        candidates.append((ax0, ax1))

    if not candidates:
        return 0.0

    max_step_gap = max(4.0, 0.45 * ink_h)
    max_total_reach = max(8.0, 1.35 * ink_h)
    pad = max(2.0, min(6.0, 0.04 * ink_h))
    if side == 'left':
        candidates.sort(key=lambda c: -c[1])
        cur_x = edge_ink_x
        best_x = float(bx0)
        for ax0, ax1 in candidates:
            gap = cur_x - ax1 if ax1 <= cur_x else 0.0
            if gap > max_step_gap or (edge_ink_x - ax0) > max_total_reach:
                break
            cur_x = min(cur_x, ax0)
            best_x = min(best_x, ax0)
        if best_x >= bx0 - 1.0:
            return 0.0
        target_x = max(0.0, best_x - pad)
        while target_x < best_x:
            col = min(strip_lab.shape[1] - 1, max(0, int(round(target_x))))
            if np.any(valid_strip[ink_y0:ink_y1, col]):
                break
            target_x += 1.0
        return max(0.0, float(bx0) - target_x)

    candidates.sort(key=lambda c: c[0])
    cur_x = edge_ink_x
    best_x = float(bx1)
    for ax0, ax1 in candidates:
        gap = ax0 - cur_x if ax0 >= cur_x else 0.0
        if gap > max_step_gap or (ax1 - edge_ink_x) > max_total_reach:
            break
        cur_x = max(cur_x, ax1)
        best_x = max(best_x, ax1)
    if best_x <= bx1 + 1.0:
        return 0.0
    target_x = min(float(strip_lab.shape[1]), best_x + pad)
    while target_x > best_x:
        col = min(strip_lab.shape[1] - 1, max(0, int(round(target_x)) - 1))
        if np.any(valid_strip[ink_y0:ink_y1, col]):
            break
        target_x -= 1.0
    return max(0.0, target_x - float(bx1))


def _extend_punctuation_quads(lines: list, image: np.ndarray) -> list:
    """گسترش افقی کادرهای متن برای دربرگرفتن علائم نگارشی جامانده مانند سه‌نقطه و گیومه."""
    if image is None or not isinstance(image, np.ndarray) or image.ndim < 2 or not lines:
        return lines
    import cv2

    img_h, img_w = image.shape[:2]
    if img_h < 8 or img_w < 8:
        return lines

    parsed = []
    for item in lines:
        try:
            pts = np.asarray(item[0], dtype=np.float32)
            parsed.append(pts if pts.shape == (4, 2) else None)
        except (TypeError, ValueError):
            parsed.append(None)

    updated = list(lines)
    for idx, item in enumerate(lines):
        pts = parsed[idx]
        if pts is None:
            continue
        p0, p1, p2, p3 = pts[0], pts[1], pts[2], pts[3]
        dx_vec = 0.5 * ((p1 - p0) + (p2 - p3))
        dy_vec = 0.5 * ((p3 - p0) + (p2 - p1))
        w_quad = float(np.linalg.norm(dx_vec))
        h_quad = float(np.linalg.norm(dy_vec))
        if w_quad < 4.0 or h_quad < 8.0 or w_quad < 0.45 * h_quad:
            continue

        u = dx_vec / w_quad
        v = dy_vec / h_quad
        search_pad = max(14, int(round(1.0 * h_quad)))
        vpad = max(4, min(12, int(round(0.2 * h_quad))))
        strip_w = int(round(w_quad)) + 2 * search_pad
        strip_h = int(round(h_quad)) + 2 * vpad

        ext_pts = np.array([
            p0 - u * search_pad - v * vpad,
            p1 + u * search_pad - v * vpad,
            p2 + u * search_pad + v * vpad,
            p3 - u * search_pad + v * vpad,
        ], dtype=np.float32)
        rx0 = max(0, int(np.floor(ext_pts[:, 0].min())) - 2)
        ry0 = max(0, int(np.floor(ext_pts[:, 1].min())) - 2)
        rx1 = min(img_w, int(np.ceil(ext_pts[:, 0].max())) + 2)
        ry1 = min(img_h, int(np.ceil(ext_pts[:, 1].max())) + 2)
        if rx1 <= rx0 or ry1 <= ry0:
            continue

        roi_raw = image[ry0:ry1, rx0:rx1]
        if roi_raw.ndim == 2:
            roi_bgr = cv2.cvtColor(roi_raw, cv2.COLOR_GRAY2BGR)
        elif roi_raw.shape[2] >= 3:
            roi_bgr = roi_raw[:, :, :3]
        else:
            continue

        valid_roi = np.full(roi_bgr.shape[:2], 255, dtype=np.uint8)
        for j, opts in enumerate(parsed):
            if j == idx or opts is None:
                continue
            if opts[:, 0].max() < rx0 or opts[:, 0].min() > rx1 or opts[:, 1].max() < ry0 or opts[:, 1].min() > ry1:
                continue
            shifted_poly = np.round(opts - np.array([rx0, ry0], dtype=np.float32)).astype(np.int32)
            cv2.fillPoly(valid_roi, [shifted_poly], 0)

        origin = np.array([rx0, ry0], dtype=np.float32)
        src_tri = np.array([ext_pts[0] - origin, ext_pts[1] - origin, ext_pts[3] - origin], dtype=np.float32)
        dst_tri = np.array([[0.0, 0.0], [float(strip_w), 0.0], [0.0, float(strip_h)]], dtype=np.float32)
        matrix = cv2.getAffineTransform(src_tri, dst_tri)
        strip_bgr = cv2.warpAffine(
            roi_bgr, matrix, (strip_w, strip_h),
            flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0),
        )
        valid_strip = cv2.warpAffine(
            valid_roi, matrix, (strip_w, strip_h),
            flags=cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT, borderValue=0,
        ) > 127
        strip_lab = cv2.cvtColor(strip_bgr, cv2.COLOR_BGR2Lab).astype(np.float32)

        bx0 = search_pad
        bx1 = search_pad + int(round(w_quad))
        by0 = vpad
        by1 = vpad + int(round(h_quad))
        ext_l = _punctuation_side_extension(strip_lab, valid_strip, bx0, bx1, by0, by1, 'left')
        ext_r = _punctuation_side_extension(strip_lab, valid_strip, bx0, bx1, by0, by1, 'right')

        # اگر کادر همسایه‌ای در سمت چپ یا راست نزدیک بود، اصلاً گسترش نده
        if ext_l > 0.0:
            for j, opts in enumerate(parsed):
                if j == idx or opts is None:
                    continue
                diff = opts - p0
                u_proj = np.dot(diff, u)
                v_proj = np.dot(diff, v)
                u_max = float(u_proj.max())
                v_min, v_max = float(v_proj.min()), float(v_proj.max())
                v_ov = min(h_quad, v_max) - max(0.0, v_min)
                if v_ov > -0.2 * h_quad and u_max <= w_quad * 0.5:
                    if (0.0 - u_max) < 16.0:
                        ext_l = 0.0
                        break

        if ext_r > 0.0:
            for j, opts in enumerate(parsed):
                if j == idx or opts is None:
                    continue
                diff = opts - p0
                u_proj = np.dot(diff, u)
                v_proj = np.dot(diff, v)
                u_min = float(u_proj.min())
                v_min, v_max = float(v_proj.min()), float(v_proj.max())
                v_ov = min(h_quad, v_max) - max(0.0, v_min)
                if v_ov > -0.2 * h_quad and u_min >= w_quad * 0.5:
                    if (u_min - w_quad) < 16.0:
                        ext_r = 0.0
                        break

        if ext_l <= 0.0 and ext_r <= 0.0:
            continue

        new_pts = pts.copy()
        if ext_l > 0.0:
            new_pts[0] = new_pts[0] - u * ext_l
            new_pts[3] = new_pts[3] - u * ext_l
        if ext_r > 0.0:
            new_pts[1] = new_pts[1] + u * ext_r
            new_pts[2] = new_pts[2] + u * ext_r
        new_pts[:, 0] = np.clip(new_pts[:, 0], 0.0, float(img_w))
        new_pts[:, 1] = np.clip(new_pts[:, 1], 0.0, float(img_h))
        updated[idx] = ([[float(x), float(y)] for x, y in new_pts], item[1], item[2])
    return updated


def _resolve_line_collisions(lines: list) -> list:
    """جداسازی قطعی خطوط هم‌پوشان در راستای عمودی:
    اگر دو خط در یک ستون متنی بر هم منطبق شوند یا هم‌پوشانی داشته باشند،
    مرز بین آنها در نقطهٔ میانی با فاصلهٔ ۱ پیکسل جدا می‌شود تا هم‌پوشانی به صفر برسد.
    پشتیبانی از هر دو فرمت چندتایی (quad, text, conf) و فرهنگ‌لغت {'quad': ..., ...}.
    """
    if not lines or len(lines) <= 1:
        return lines

    is_dict = isinstance(lines[0], dict)
    parsed = []
    for item in lines:
        try:
            q = item['quad'] if is_dict else item[0]
            pts = np.asarray(q, dtype=np.float32)
            parsed.append(pts if pts.shape == (4, 2) else None)
        except (TypeError, ValueError, KeyError, IndexError):
            parsed.append(None)

    valid_indices = [i for i, p in enumerate(parsed) if p is not None]
    if len(valid_indices) <= 1:
        return lines

    # مرتب‌سازی خطوط بر اساس میانگین مختصات عمودی (از بالا به پایین)
    sorted_indices = sorted(valid_indices, key=lambda i: float(np.mean(parsed[i][:, 1])))

    for idx_k in range(len(sorted_indices) - 1):
        i_up = sorted_indices[idx_k]
        i_low = sorted_indices[idx_k + 1]
        q_up = parsed[i_up]
        q_low = parsed[i_low]

        # بررسی اشتراک افقی: آیا در یک راستای ستونی هستند؟
        x_min_up, x_max_up = float(q_up[:, 0].min()), float(q_up[:, 0].max())
        x_min_low, x_max_low = float(q_low[:, 0].min()), float(q_low[:, 0].max())
        h_overlap = min(x_max_up, x_max_low) - max(x_min_up, x_min_low)
        if h_overlap > 0.05 * min(x_max_up - x_min_up, x_max_low - x_min_low):
            y_up_bot = max(float(q_up[2, 1]), float(q_up[3, 1]))
            y_low_top = min(float(q_low[0, 1]), float(q_low[1, 1]))
            if y_up_bot >= y_low_top:
                mid_y = (y_up_bot + y_low_top) / 2.0
                q_up[2, 1] = min(float(q_up[2, 1]), mid_y - 0.5)
                q_up[3, 1] = min(float(q_up[3, 1]), mid_y - 0.5)
                q_low[0, 1] = max(float(q_low[0, 1]), mid_y + 0.5)
                q_low[1, 1] = max(float(q_low[1, 1]), mid_y + 0.5)

    result = list(lines)
    for i in valid_indices:
        new_quad = [[float(x), float(y)] for x, y in parsed[i]]
        if is_dict:
            new_item = dict(lines[i])
            new_item['quad'] = new_quad
            result[i] = new_item
        else:
            result[i] = (new_quad, lines[i][1], lines[i][2])
    return result


def _merge_horizontal_lines(lines: list) -> list:
    """ادغام کادرهای متنی مجزا که روی یک خط افقی در یک راستا قرار دارند.

    گاهی مدل تشخیص، کلمات یک سطر (مثلاً «...IT» و «BETTER BE») را به دلیل فاصله
    بین کلمات یا فونت‌های متفاوت به دو یا چند کادر تفکیک می‌کند. این تابع کادرهایی
    را که تراز عمودی یکسان دارند و فاصلهٔ افقی‌شان معقول است، در جهت خواندن چپ به راست
    به یک کادر واحد ادغام می‌کند.
    """
    if not lines or len(lines) <= 1:
        return lines

    is_dict = isinstance(lines[0], dict)
    items = []
    for item in lines:
        try:
            q = item["quad"] if is_dict else item[0]
            txt = item["text"] if is_dict else item[1]
            conf = float(item["confidence"] if is_dict else item[2])
            pts = np.asarray(q, dtype=np.float32)
            if pts.shape == (4, 2):
                items.append({
                    "quad": [[float(x), float(y)] for x, y in q],
                    "pts": pts,
                    "text": str(txt),
                    "conf": conf,
                    "orig": item,
                })
            else:
                items.append(None)
        except Exception:
            items.append(None)

    valid_indices = [i for i, it in enumerate(items) if it is not None]
    if len(valid_indices) <= 1:
        return lines

    merged = True
    while merged:
        merged = False
        n = len(valid_indices)
        for i in range(n):
            idx1 = valid_indices[i]
            it1 = items[idx1]
            if it1 is None:
                continue
            for j in range(i + 1, n):
                idx2 = valid_indices[j]
                it2 = items[idx2]
                if it2 is None:
                    continue

                pts1 = it1["pts"]
                pts2 = it2["pts"]
                x1_min, x1_max = float(pts1[:, 0].min()), float(pts1[:, 0].max())
                y1_min, y1_max = float(pts1[:, 1].min()), float(pts1[:, 1].max())
                h1 = y1_max - y1_min
                w1 = x1_max - x1_min

                x2_min, x2_max = float(pts2[:, 0].min()), float(pts2[:, 0].max())
                y2_min, y2_max = float(pts2[:, 1].min()), float(pts2[:, 1].max())
                h2 = y2_max - y2_min
                w2 = x2_max - x2_min

                if x1_min <= x2_min:
                    left_it, right_it = it1, it2
                    right_idx = idx2
                    lx_min, lx_max, ly_min, ly_max, lh, lw = x1_min, x1_max, y1_min, y1_max, h1, w1
                    rx_min, rx_max, ry_min, ry_max, rh, rw = x2_min, x2_max, y2_min, y2_max, h2, w2
                else:
                    left_it, right_it = it2, it1
                    right_idx = idx1
                    lx_min, lx_max, ly_min, ly_max, lh, lw = x2_min, x2_max, y2_min, y2_max, h2, w2
                    rx_min, rx_max, ry_min, ry_max, rh, rw = x1_min, x1_max, y1_min, y1_max, h1, w1

                min_h = min(lh, rh)
                max_h = max(lh, rh)
                if min_h < 6.0 or min_h / max_h < 0.40:
                    continue

                v_overlap = min(ly_max, ry_max) - max(ly_min, ry_min)
                if v_overlap < 0.45 * min_h:
                    continue

                center_ly = (ly_min + ly_max) / 2.0
                center_ry = (ry_min + ry_max) / 2.0
                if abs(center_ly - center_ry) > 0.55 * max_h:
                    continue

                gap = rx_min - lx_max
                if gap < -0.35 * min(lw, rw) or gap > max(2.0 * min_h, 60.0):
                    continue

                blocked = False
                for k in valid_indices:
                    if k == idx1 or k == idx2 or items[k] is None:
                        continue
                    k_pts = items[k]["pts"]
                    kx_c = float(k_pts[:, 0].mean())
                    ky_c = float(k_pts[:, 1].mean())
                    if lx_max < kx_c < rx_min and min(ly_min, ry_min) - 5 <= ky_c <= max(ly_max, ry_max) + 5:
                        blocked = True
                        break
                if blocked:
                    continue

                new_q = _union_quad(left_it["quad"], right_it["quad"])
                new_text = f"{left_it['text'].strip()} {right_it['text'].strip()}".strip()
                new_conf = (left_it["conf"] * lw + right_it["conf"] * rw) / max(1.0, lw + rw)
                new_pts = np.asarray(new_q, dtype=np.float32)

                left_it["quad"] = new_q
                left_it["pts"] = new_pts
                left_it["text"] = new_text
                left_it["conf"] = new_conf
                items[right_idx] = None
                valid_indices.remove(right_idx)
                merged = True
                break
            if merged:
                break

    output = []
    for it in items:
        if it is None:
            continue
        if is_dict:
            orig = it.get("orig")
            item_dict = dict(orig) if isinstance(orig, dict) else {}
            item_dict["quad"] = it["quad"]
            item_dict["text"] = it["text"]
            item_dict["confidence"] = it["conf"]
            output.append(item_dict)
        else:
            output.append((it["quad"], it["text"], it["conf"]))
    return output


def _merge_stacked_page_lines(lines: list[dict], path) -> list[dict]:
    """خطوط عمودیِ تکه‌شده در مرز نوارها را یکی می‌کند و از نو می‌خواند.

    کادرهای هر نوار جدا پردازش می‌شوند؛ یک عنوان عمودی که روی مرز دو نوار بیفتد
    به دو کادر در دو نوار تقسیم می‌شود و دیگر نمی‌شود تکه‌هایش را مستقیم به هم
    چسباند. این‌جا کادرهای هم‌ستونی پیدا، ادغام و از تصویر کامل دوباره (با چرخش)
    خوانده می‌شوند.
    """
    if len(lines) <= 1:
        return lines

    def stack_box(line):
        quad = line.get("quad")
        if not isinstance(quad, list) or len(quad) != 4:
            return None
        xs = [float(p[0]) for p in quad]
        ys = [float(p[1]) for p in quad]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        if x1 - x0 <= 0 or y1 - y0 <= 0:
            return None
        return x0, x1, y0, y1

    boxes = [stack_box(line) for line in lines]
    merged_quads = []
    removed = set()
    for i, box in enumerate(boxes):
        if box is None or i in removed:
            continue
        x0, x1, y0, y1 = box
        w, h = x1 - x0, y1 - y0
        if w > 1.8 * h:
            continue
        for j in range(i + 1, len(boxes)):
            other = boxes[j]
            if other is None or j in removed:
                continue
            bx0, bx1, by0, by1 = other
            bw, bh = bx1 - bx0, by1 - by0
            if bw > 1.8 * bh:
                continue
            overlap = min(x1, bx1) - max(x0, bx0)
            if overlap < 0.7 * min(w, bw):
                continue
            gap = max(y0, by0) - min(y1, by1)
            if gap > max(4.0, 0.12 * min(h, bh)):
                continue
            nx0, nx1 = min(x0, bx0), max(x1, bx1)
            ny0, ny1 = min(y0, by0), max(y1, by1)
            if (ny1 - ny0) / max(1.0, nx1 - nx0) < 1.8:
                continue
            quad = [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]]
            upper, lower = (i, j) if y0 <= by0 else (j, i)
            text = f"{lines[upper].get('text', '').strip()} {lines[lower].get('text', '').strip()}".strip()
            lines[i] = {
                "quad": quad,
                "text": text,
                "confidence": max(float(lines[upper].get("confidence") or 0),
                                  float(lines[lower].get("confidence") or 0)),
            }
            boxes[i] = (nx0, nx1, ny0, ny1)
            x0, x1, y0, y1 = boxes[i]
            w, h = x1 - x0, y1 - y0
            removed.add(j)
            merged_quads.append(i)
    if not merged_quads:
        return lines

    result = [line for index, line in enumerate(lines) if index not in removed]
    merged_lines = [lines[i] for i in sorted(set(merged_quads))]
    try:
        image = _load_bgr(path)
        engine = _engine()
        quads = [line.get("quad") for line in result]
        for line in merged_lines:
            found = _read_line(engine, image, line["quad"], other_quads=quads)
            if found:
                line["text"], line["confidence"], rotation = found
                if rotation:
                    line["rotation"] = rotation
                elif "rotation" in line:
                    line.pop("rotation", None)
    except Exception:  # noqa: BLE001 - خواندن دوباره نباید صفحه را از کار بیندازد
        diagnostics.log_exception("ocr.vertical.merge.reread.failed")
    return result


def _merge_vertical_stacks(lines: list) -> list:
    """کادرهای هم‌ستونی که یک متن عمودی را تکه‌تکه کرده‌اند به یک کادر تبدیل می‌کند.

    مدل تشخیص گاهی یک عنوان/برچسب عمودی را به دو کادر با فاصلهٔ کم می‌شکند و
    بازخوانی هر تکه جدا می‌ماند («ZOMBIE» + «BIEKING LY.»). فقط کادرهای باریک
    (نه خط افقی)، هم‌تراز عمودی و با فاصلهٔ خیلی کم ادغام می‌شوند تا خطوط عادی
    گفت‌وگو که پشت سر هم می‌آیند قربانی نشوند.
    """
    if not lines or len(lines) <= 1:
        return lines

    def geometry(item):
        quad = item[0]
        pts = np.asarray(quad, dtype=np.float32)
        if pts.shape != (4, 2):
            return None
        x0, x1 = float(pts[:, 0].min()), float(pts[:, 0].max())
        y0, y1 = float(pts[:, 1].min()), float(pts[:, 1].max())
        return x0, x1, y0, y1

    items = []
    for index, item in enumerate(lines):
        box = geometry(item)
        items.append(None if box is None else {"index": index, "box": box, "item": item})

    merged = True
    while merged:
        merged = False
        alive = [it for it in items if it is not None]
        for i, first in enumerate(alive):
            for second in alive[i + 1:]:
                x0, x1, y0, y1 = first["box"]
                bx0, bx1, by0, by1 = second["box"]
                w, h = x1 - x0, y1 - y0
                bw, bh = bx1 - bx0, by1 - by0
                if w <= 0 or h <= 0 or bw <= 0 or bh <= 0:
                    continue
                if w > 1.8 * h or bw > 1.8 * bh:
                    continue                      # خطِ افقی، نه ستون عمودی
                overlap = min(x1, bx1) - max(x0, bx0)
                if overlap < 0.7 * min(w, bw):
                    continue                      # هم‌ستون نیستند
                gap = max(y0, by0) - min(y1, by1)
                if gap > max(4.0, 0.12 * min(h, bh)):
                    continue                      # فاصلهٔ خیلی کم لازم است
                nx0, nx1 = min(x0, bx0), max(x1, bx1)
                ny0, ny1 = min(y0, by0), max(y1, by1)
                if (ny1 - ny0) / max(1.0, nx1 - nx0) < 1.8:
                    continue                      # حاصل باید یک ستون باشد
                upper, lower = (first, second) if y0 <= by0 else (second, first)
                quad = [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]]
                text = f"{str(upper['item'][1]).strip()} {str(lower['item'][1]).strip()}".strip()
                confidence = max(float(upper['item'][2]), float(lower['item'][2]))
                first["box"] = (nx0, nx1, ny0, ny1)
                first["item"] = (quad, text, confidence)
                items[second["index"]] = None
                merged = True
                break
            if merged:
                break

    result = []
    for it in items:
        if it is None:
            continue
        result.append(it["item"])
    return result


def _read_vertical_region(engine, image, x0: float, x1: float, y0: float, y1: float):
    """متنِ عمودیِ یک ناحیهٔ گشوده را با خودِ تشخیص‌دهنده می‌خواند.

    بریدنِ دستیِ عرض کادر روی تصویرهای شلوغ جواب نمی‌دهد (هنرِ پس‌زمینه هم
    «جوهر» دارد). این‌جا ناحیهٔ گشوده به موتور داده می‌شود و بلندترین کادرِ
    عمودی‌اش برداشته می‌شود؛ همان کادر، هم متن را دارد هم هندسهٔ تنگِ خودش را.

    خروجی: (متن، اطمینان، کادرِ صفحه) یا ``None``.
    """
    ix0, ix1 = int(max(0, x0)), int(min(image.shape[1], x1))
    iy0, iy1 = int(max(0, y0)), int(min(image.shape[0], y1))
    if ix1 - ix0 < 24 or iy1 - iy0 < 24:
        return None
    try:
        raw, _ = engine(np.ascontiguousarray(image[iy0:iy1, ix0:ix1]))
    except Exception:  # noqa: BLE001 - یک ناحیهٔ خراب نباید بقیهٔ صفحه را از کار بیندازد
        return None
    best = None
    for item in raw or []:
        if not isinstance(item, (list, tuple)) or len(item) < 3:
            continue
        text = str(item[1]).strip()
        if not text:
            continue
        pts = np.asarray(item[0], dtype=np.float32)
        if pts.shape != (4, 2):
            continue
        width = float(pts[:, 0].max() - pts[:, 0].min())
        height = float(pts[:, 1].max() - pts[:, 1].min())
        if width <= 0 or height < VERTICAL_ASPECT * width:
            continue
        if best is None or len(text) > len(best[0]):
            quad = [[float(px) + ix0, float(py) + iy0] for px, py in pts]
            best = (text, float(item[2]), quad)
    return best


def _accept_vertical_reread(old_text: str, old_confidence: float, new_text: str,
                           new_confidence: float, old_height: float,
                           new_height: float) -> bool:
    """آیا خواندن دوبارهٔ یک کادر عمودی جای نتیجهٔ قبلی را می‌گیرد؟

    معیار فقط شمار نویسه‌ها نیست؛ ممکن است خواندن کامل‌تر یک نویسهٔ اشتباه را
    اصلاح کند و در عین حال یک نویسه کوتاه‌تر باشد («BIE» به‌جای «KING») ولی
    «۲» پایانی را که کادر قبلی جا انداخته بود بیاورد. پس رشد عمودی کادر با
    اطمینان بالا هم دلیل پذیرش است.
    """
    if not str(new_text).strip() or new_confidence < FLIP_CONFIDENCE:
        return False
    prefer = _prefer_reread((old_text, old_confidence), (new_text, new_confidence))
    grew = new_height > old_height + max(6.0, 0.02 * old_height)
    same_text = str(new_text).strip() == str(old_text).strip()
    return bool(prefer and (len(new_text) >= len(old_text)
                            or (grew and not same_text and new_confidence >= 0.9)))


def _reread_vertical_lines(lines: list[dict], path) -> list[dict]:
    """کادرهای عمودی را با کمی حاشیه از تصویر کامل دوباره می‌خواند.

    صفحه به نوارهای ثابت شکسته می‌شود؛ یک عنوان عمودی بلند می‌تواند چنان روی مرز
    نوار بیفتد که نویسهٔ آخرش (مثلاً «۲» در «LV. 2») هیچ‌وقت در یک نوار کامل نیفتد
    و اصلاً تشخیص داده نشود. با گشودن دو سرِ کادر در تصویر کامل، همان نویسه هم
    داخل برش می‌آید و متن کامل خوانده می‌شود.
    """
    if not lines:
        return lines
    try:
        image = _load_bgr(path)
    except Exception:  # noqa: BLE001 - نداشتن تصویر نباید نتیجهٔ فعلی را خراب کند
        return lines
    page_h = float(image.shape[0])
    engine = _engine()
    quads = [line.get("quad") for line in lines]

    def geometry(quad):
        if not isinstance(quad, list) or len(quad) != 4:
            return None
        try:
            pts = np.asarray(quad, dtype=np.float32)
        except (TypeError, ValueError):
            return None
        if pts.shape != (4, 2):
            return None
        return (float(pts[:, 0].min()), float(pts[:, 1].min()),
                float(pts[:, 0].max()), float(pts[:, 1].max()))

    boxes = [geometry(quad) for quad in quads]
    changed = 0
    for index, line in enumerate(lines):
        current = boxes[index]
        if current is None:
            continue
        x0, y0, x1, y1 = current
        width, height = x1 - x0, y1 - y0
        if width <= 0 or height < VERTICAL_ASPECT * width:
            continue
        # حاشیهٔ خواندن بزرگ‌تر از حاشیهٔ کادرِ ذخیره‌شده است: مدل برای جدا کردن
        # نویسهٔ آخر (مثل «۲») کمی فضای خالی بعد از آن لازم دارد، ولی کادرِ درج
        # نباید همان‌قدر بزرگ شود.
        read_pad = min(VERTICAL_READ_MAX_PAD, max(28.0, VERTICAL_READ_PAD * height))
        box_pad = min(VERTICAL_BOX_MAX_PAD, max(16.0, VERTICAL_BOX_PAD * height))
        ny0 = max(0.0, y0 - read_pad)
        ny1 = min(page_h, y1 + read_pad)
        by0 = max(0.0, y0 - box_pad)
        by1 = min(page_h, y1 + box_pad)
        if ny1 - ny0 <= height:
            continue
        blocked = False
        for other_index, other in enumerate(boxes):
            if other_index == index or other is None:
                continue
            ox0, oy0, ox1, oy1 = other
            overlap_x = min(x1, ox1) - max(x0, ox0)
            if overlap_x < 0.5 * min(width, ox1 - ox0):
                continue
            if oy0 < ny1 and oy1 > ny0:
                blocked = True
                break
        if blocked:
            continue
        best = _read_vertical_region(engine, image, x0, x1, ny0, ny1)
        if not best:
            continue
        text, confidence, exact = best
        # کادرِ تنگِ تشخیص‌دهنده فقط کمی حاشیه می‌گیرد تا نه «۲» بیرون بماند و
        # نه کادر درج بی‌دلیل بزرگ شود.
        exact_y0 = min(float(p[1]) for p in exact)
        exact_y1 = max(float(p[1]) for p in exact)
        ey0 = max(0.0, exact_y0 - box_pad)
        ey1 = min(page_h, exact_y1 + box_pad)
        quad = [[x0, ey0], [x1, ey0], [x1, ey1], [x0, ey1]]
        rotation = 90.0
        old_text = str(line.get("text") or "")
        old_confidence = float(line.get("confidence") or 0.0)
        if not _accept_vertical_reread(old_text, old_confidence, text, confidence,
                                       y1 - y0, exact_y1 - exact_y0):
            continue
        # کادرِ گشوده‌شده ذخیره می‌شود تا خودِ نویسهٔ خوانده‌شده هم داخل کادرِ
        # نمایش/درج بیفتد؛ برش‌های باریک‌تر فقط برای خواندن بودند.
        line["text"] = text
        line["confidence"] = confidence
        line["quad"] = quad
        if rotation:
            line["rotation"] = rotation
        elif "rotation" in line:
            line.pop("rotation", None)
        changed += 1
    if changed:
        diagnostics.log_event("ocr.vertical.pad.reread", changed=changed, lineCount=len(lines))
    return lines


def _read(image, on_progress=None) -> list:
    """خطوط یک نوار/صفحه: تشخیص و خواندنِ دسته‌ای، بعد بازخوانی خط‌به‌خط.

    خواندن دسته‌ای نگه داشته می‌شود چون هم متنِ جایگزین است (اگر بازخوانی شکست
    بخورد) و هم برای خط‌های ساده معمولاً همان نتیجهٔ درست را دارد؛ بازخوانی فقط
    وقتی جای آن را می‌گیرد که نتیجهٔ بهتری بدهد.
    """
    started = time.perf_counter()
    if not isinstance(image, np.ndarray):
        image = _load_bgr(image)
    if on_progress:
        on_progress(0.2, 'ocr_detect')
    engine = _engine()
    detect_started = time.perf_counter()
    try:
        raw, _ = engine(image)
    except Exception as exc:
        # مدل سنگین روی GPU ضعیف (DirectML/CUDA) با OOM می‌افتد؛ به‌جای شکستِ
        # کل کار، یک‌بار موتور را روی CPU بازسازی و همان نوار را دوباره می‌خوانیم.
        if not _is_gpu_oom(exc) or _gpu_disabled:
            raise
        diagnostics.log_exception(
            "ocr.gpu.oom_fallback", errorType=type(exc).__name__, error=str(exc)[:500],
        )
        _disable_gpu()
        engine = _engine()
        raw, _ = engine(image)
    lines = [item for item in (raw or []) if isinstance(item, (list, tuple)) and len(item) == 3]
    if lines:
        lines = _merge_horizontal_lines(lines)
        lines = _merge_vertical_stacks(lines)
        lines = _extend_punctuation_quads(lines, image)
        lines = _resolve_line_collisions(lines)
    diagnostics.log_event(
        "ocr.detect.done", width=int(image.shape[1]), height=int(image.shape[0]),
        detectedLines=len(lines), elapsedMs=round((time.perf_counter() - detect_started) * 1000, 1),
    )
    diagnostics.log_stage1(
        "OCR_DETECT_BOXES_DONE",
        f"مرحله ۲ از ۴: اسکن تصویر و کشف کادرهای متنی پایان یافت ({len(lines)} کادر پیدا شد)",
        detectedBoxes=len(lines),
        detectDurationMs=round((time.perf_counter() - detect_started) * 1000, 1),
    )
    if on_progress:
        on_progress(0.45, 'ocr_read')
    def reread_progress(frac, stage):
        if on_progress:
            on_progress(0.45 + 0.50 * frac, stage)
    result = _reread(lines, image, on_progress=reread_progress) if lines else []
    diagnostics.log_event(
        "ocr.read.done", width=int(image.shape[1]), height=int(image.shape[0]),
        detectedLines=len(lines), resultLines=len(result),
        elapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    return result


def _shift(raw, offset: int) -> list[dict]:
    """خطوط خامِ هر نوار را به دیکشنری با کادر مطلق صفحه تبدیل می‌کند.

    خط می‌تواند سه‌تایی (کادر، متن، اطمینان) یا چهارتایی با چرخش (۹۰ درجه برای
    متن عمودی) باشد؛ نبودِ چرخش یعنی صفر.
    """
    result = []
    for item in raw:
        quad, text, confidence = item[0], item[1], item[2]
        line = {
            'text': text,
            'confidence': float(confidence),
            'quad': [[float(x), float(y) + offset] for x, y in quad],
        }
        rotation = float(item[3]) if len(item) > 3 and item[3] else 0.0
        if rotation:
            line['rotation'] = rotation
        result.append(line)
    return result


def _box(line: dict) -> tuple[float, float, float, float]:
    xs = [point[0] for point in line['quad']]
    ys = [point[1] for point in line['quad']]
    return min(xs), min(ys), max(xs), max(ys)


def _same_line(first: dict, second: dict) -> bool:
    """آیا این دو نتیجه یک خط‌اند که در هم‌پوشانی دو نوار دوبار دیده شده است؟

    متن دو خواندن ممکن است کمی فرق کند (بریدن نوار فاصله و حروف را عوض می‌کند)،
    پس معیار اصلی هم‌پوشانی کادرهاست؛ خط‌های واقعیِ متفاوت هیچ‌وقت چنین روی هم نمی‌افتند.
    """
    ax0, ay0, ax1, ay1 = _box(first)
    bx0, by0, bx1, by1 = _box(second)
    inter = max(0.0, min(ax1, bx1) - max(ax0, bx0)) * max(0.0, min(ay1, by1) - max(ay0, by0))
    smaller = min((ax1 - ax0) * (ay1 - ay0), (bx1 - bx0) * (by1 - by0))
    # نسبت به کادر کوچک‌تر: خواندنِ ناقصِ یک خط (مثل «OEHIKUE») داخل خواندن کامل می‌افتد.
    if smaller > 0 and inter / smaller >= 0.6:
        return True

    # کادرهای شبح/برش‌خورده در لبهٔ بالایی یا پایینی حروف (مانند نوک حروف WHAT بالای TSK. WHAT):
    # متن یکی زیررشتهٔ اکید دیگری است، کادر کوچک‌تر ارتفاع باریکی دارد، در راستای افقی هم‌پوشانی کامل دارد و فاصلهٔ عمودی نزدیک به صفر است.
    t1 = (first.get("text") or "").strip().upper()
    t2 = (second.get("text") or "").strip().upper()
    if t1 and t2 and t1 != t2 and (t1 in t2 or t2 in t1):
        x_inter = max(0.0, min(ax1, bx1) - max(ax0, bx0))
        min_w = min(ax1 - ax0, bx1 - bx0)
        if min_w > 0 and x_inter / min_w >= 0.8:
            y_gap = max(ay0, by0) - min(ay1, by1)
            min_h = min(ay1 - ay0, by1 - by0)
            max_h = max(ay1 - ay0, by1 - by0)
            if y_gap <= 4.0 and min_h <= max_h * 0.65:
                return True

    return False


def _area(line: dict) -> float:
    x0, y0, x1, y1 = _box(line)
    return (x1 - x0) * (y1 - y0)


def _prefer(candidate: dict, current: dict) -> bool:
    """خواندن کامل‌تر (کادر بزرگ‌تر) برتر است؛ در اندازهٔ نزدیک، اطمینان بیشتر."""
    if _area(candidate) > _area(current) * 1.2:
        return True
    if _area(current) > _area(candidate) * 1.2:
        return False
    return float(candidate.get('confidence', 0)) > float(current.get('confidence', 0))


def _union_quad(q1: list, q2: list) -> list:
    """ترکیب دو کادر چهارنقطه‌ای به یک مستطیل محاطی یکپارچه."""
    pts = list(q1) + list(q2)
    xs = [float(p[0]) for p in pts]
    ys = [float(p[1]) for p in pts]
    return [[min(xs), min(ys)], [max(xs), min(ys)], [max(xs), max(ys)], [min(xs), max(ys)]]


def is_slanted_quad(quad: list, max_angle_deg: float = 8.0) -> bool:
    """محاسبهٔ زاویهٔ چرخش کادر نسبت به افق؛ آیا مایل و کج است؟"""
    if not quad or len(quad) < 4:
        return False
    try:
        pts = np.asarray(quad, dtype=np.float32)
        if pts.shape != (4, 2):
            return False
        dx1 = float(pts[1, 0] - pts[0, 0])
        dy1 = float(pts[1, 1] - pts[0, 1])
        len1 = math.hypot(dx1, dy1)

        dx2 = float(pts[3, 0] - pts[0, 0])
        dy2 = float(pts[3, 1] - pts[0, 1])
        len2 = math.hypot(dx2, dy2)

        if len1 >= len2:
            dx, dy = dx1, dy1
        else:
            dx, dy = dx2, dy2

        if abs(dx) < 1e-6 and abs(dy) < 1e-6:
            return False

        angle_rad = math.atan2(dy, dx)
        dev = abs(math.degrees(angle_rad)) % 180
        if dev > 90:
            dev = 180 - dev
        # کادر عمودی (نزدیک ۹۰ درجه) متن ۹۰ درجه است، نه افکت مایل؛ باید بماند.
        if dev >= 82:
            return False
        return dev > max_angle_deg
    except Exception:
        return False


def _dedupe(lines: list[dict]) -> list[dict]:
    kept: list[dict] = []
    for line in lines:
        matches = [idx for idx, other in enumerate(kept) if _same_line(line, other)]
        if not matches:
            kept.append(line)
            continue

        any_prefer = any(_prefer(line, kept[idx]) for idx in matches)
        if any_prefer:
            first_idx = matches[0]
            winner = dict(line)
            for idx in reversed(matches):
                loser = kept.pop(idx)
                winner['quad'] = _union_quad(winner['quad'], loser['quad'])
            kept.insert(first_idx, winner)
        else:
            pref_idx = next((idx for idx in matches if _prefer(kept[idx], line)), matches[0])
            kept[pref_idx]['quad'] = _union_quad(kept[pref_idx]['quad'], line['quad'])
    return kept


def _strips(height: int) -> int:
    """تعداد نوارهایی که صفحه به آن‌ها شکسته می‌شود (برای درصد پیشرفت)."""
    step = STRIP_HEIGHT - STRIP_OVERLAP
    return max(1, -(-(height - STRIP_HEIGHT) // step) + 1)


def recognize(path: Path, on_progress: ProgressReporter | None = None) -> list[dict]:
    """خطوط متن صفحه را با کادرهای مطلقِ صفحه برمی‌گرداند.

    اگر ``on_progress`` داده شود، پیشرفت (کسر ۰ تا ۱ و نام مرحله) گزارش می‌شود تا
    رابط کاربری نوار پیشرفت را پر کند؛ خطا در گزارش‌دهی هرگز OCR را متوقف نمی‌کند.
    """
    def report(fraction: float, stage: str, **kwargs) -> None:
        if on_progress is None:
            return
        try:
            try:
                on_progress(fraction, stage, **kwargs)
            except TypeError:
                on_progress(fraction, stage)
        except progress.OperationCancelled:
            raise
        except Exception:  # گزارش پیشرفت فقط تزئینی است
            pass

    # درصدها طوری تقسیم شده‌اند که ۹۹٪ فقط برای لحظهٔ ذخیره بماند: خواندن نوارها تا
    # ۹۴٪، یکی‌سازی خطوط ۹۷٪ و ذخیره ۹۹٪. قبلاً خواندن به ۹۹٪ می‌رسید و کاربر بقیهٔ
    # کار را پشتِ همان ۹۹٪ می‌دید.
    started = time.perf_counter()
    report(0.02, 'start')
    with Image.open(path) as source:
        width, height = source.size
        profile = hardware.current_profile(refresh=True)
        strip_height = STRIP_HEIGHT if profile['name'] != 'Low' else 384
        overlap = STRIP_OVERLAP if profile['name'] != 'Low' else min(STRIP_OVERLAP, strip_height // 4)
        total = max(1, -(-(height-strip_height)//(strip_height-overlap))+1) if height>strip_height+overlap else 1
        diagnostics.log_event(
            "ocr.page.start", width=width, height=height, strips=total,
            imageBytes=path.stat().st_size if isinstance(path, Path) and path.is_file() else None,
        )
        diagnostics.log_stage1(
            "PAGE_OCR_PLAN",
            f"مرحله ۱ از ۴: آماده‌سازی و تحلیل ابعاد تصویر ({width}x{height} - تعداد برش‌ها: {total})",
            imageWidth=width,
            imageHeight=height,
            totalStrips=total,
            stripHeight=strip_height,
            stripOverlap=overlap,
            profile=profile["name"],
        )
        import inspect
        try:
            _read_has_progress = 'on_progress' in inspect.signature(_read).parameters
        except (ValueError, TypeError):
            _read_has_progress = True

        if height <= strip_height + overlap:
            report(0.08, 'model')  # نخستین فراخوانی، مدل را در حافظه بار می‌کند
            def single_progress(frac, stage):
                report(min(0.92, 0.08 + 0.84 * frac), stage)
            if _read_has_progress:
                raw_read = _read(str(path), on_progress=single_progress)
            else:
                raw_read = _read(str(path))
            result = _shift(raw_read, 0)
            report(0.94, 'strips')
            report(0.97, 'merge')
            before_dedupe = len(result)
            result = _dedupe(result)
            result = _merge_horizontal_lines(result)
            result = _merge_stacked_page_lines(result, path)
            result = _reread_vertical_lines(result, path)
            result = _resolve_line_collisions(result)
            report(0.99, 'save')
            avg_conf = round(sum(l.get('confidence', 0.0) for l in result) / max(1, len(result)), 3)
            diagnostics.log_stage1(
                "OCR_PAGE_COMPLETE",
                f"مرحله ۴ از ۴: یکسان‌سازی خطوط هم‌پوشان و ذخیره نهایی ({len(result)} خط نهایی با میانگین دقت {avg_conf})",
                imageWidth=width,
                imageHeight=height,
                totalStrips=1,
                rawLinesBeforeDedupe=before_dedupe,
                finalLineCount=len(result),
                mergedDuplicates=before_dedupe - len(result),
                averageConfidence=avg_conf,
                totalElapsedMs=round((time.perf_counter() - started) * 1000, 1),
            )
            diagnostics.log_event(
                "ocr.page.done", width=width, height=height, strips=1, resultLines=len(result),
                elapsedMs=round((time.perf_counter() - started) * 1000, 1),
            )
            return result
        result: list[dict] = []
        top = 0
        index = 0
        initial_threads = profile['cpuThreads']
        while top < height:
            profile = hardware.current_profile(refresh=True)
            if profile['name']=='Low':
                strip_height = min(strip_height,384)
                overlap = min(STRIP_OVERLAP,strip_height//4)
                # Refresh thread limits on downgrade, not just the tile/strip geometry.
                hardware.configure_native_threads(profile)
                if profile['cpuThreads'] < initial_threads:
                    _engine.cache_clear()
                    initial_threads=profile['cpuThreads']
            bottom = min(height, top + strip_height)
            step = max(1, strip_height - overlap)
            remaining_strips = max(0, -(-(height - bottom) // step))
            current_total = index + 1 + remaining_strips
            total = max(total, current_total)
            strip_num = index + 1
            strip_base = 0.06 + 0.88 * (index / total)
            strip_next = 0.06 + 0.88 * (strip_num / total)
            if index == 0:
                report(0.06, 'model', stripIndex=1, totalStrips=total)
            with Image.open(path) as strip_source:
                # BGR برای موتور OCR (همان ترتیبی که از خواندن فایل می‌آید).
                rgb = np.array(strip_source.crop((0, top, width, bottom)).convert('RGB'))
                strip = np.ascontiguousarray(rgb[:, :, ::-1])
            strip_t0 = time.perf_counter()
            def strip_progress(frac, _substage=None):
                report(min(0.94, strip_base + (strip_next - strip_base) * frac), 'strips', stripIndex=strip_num, totalStrips=total)
            if _read_has_progress:
                raw_strip = _read(strip, on_progress=strip_progress)
            else:
                raw_strip = _read(strip)
            strip_lines = _shift(raw_strip, top)
            result.extend(strip_lines)
            index += 1
            strip_ms = (time.perf_counter() - strip_t0) * 1000
            diagnostics.log_stage1(
                "OCR_STRIP_COMPLETED",
                f"بخش {index} از {total}: اسکن و استخراج با موفقیت انجام شد ({len(strip_lines)} خط پیدا شد)",
                stripIndex=index,
                totalStrips=total,
                yRange=[top, bottom],
                stripHeight=bottom - top,
                linesFoundInStrip=len(strip_lines),
                stripDurationMs=round(strip_ms, 1),
            )
            report(strip_next, 'strips', stripIndex=index, totalStrips=total)
            if profile['pauseSeconds']: time.sleep(profile['pauseSeconds'])
            if bottom >= height:
                break
            top = bottom - overlap
    report(0.97, 'merge')
    before_dedupe = len(result)
    result = _dedupe(result)
    result = _merge_horizontal_lines(result)
    result = _merge_stacked_page_lines(result, path)
    result = _reread_vertical_lines(result, path)
    result = _resolve_line_collisions(result)
    report(0.99, 'save')
    avg_conf = round(sum(l.get('confidence', 0.0) for l in result) / max(1, len(result)), 3)
    diagnostics.log_stage1(
        "OCR_PAGE_COMPLETE",
        f"مرحله ۴ از ۴: یکسان‌سازی خطوط هم‌پوشان و ذخیره نهایی ({len(result)} خط نهایی با میانگین دقت {avg_conf})",
        imageWidth=width,
        imageHeight=height,
        totalStrips=total,
        rawLinesBeforeDedupe=before_dedupe,
        finalLineCount=len(result),
        mergedDuplicates=before_dedupe - len(result),
        averageConfidence=avg_conf,
        totalElapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    diagnostics.log_event(
        "ocr.page.done", width=width, height=height, strips=total,
        rawLines=before_dedupe, resultLines=len(result),
        elapsedMs=round((time.perf_counter() - started) * 1000, 1),
    )
    return result
