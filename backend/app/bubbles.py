"""تشخیص و دسته‌بندی بالن گفت‌وگو بر پایهٔ «لیست فونت‌های مخصوص تایپ».

ایدهٔ کار: داخل بالن تقریباً همیشه روشن است و با خط دور تیره از پس‌زمینه جدا می‌شود.
پس ناحیه‌های روشنی که به لبهٔ صفحه *وصل نیستند* داخل بالن هستند، هر خط OCR به
ناحیهٔ دربرگیرنده‌اش نسبت داده می‌شود و شکل همان ناحیه ویژگی‌های هندسی زیر را
می‌دهد:

* تعداد ضلع پس از ساده‌سازی کانتور (۴ = مستطیل، ۶ = شش‌ضلعی)
* تحدب (نسبت مساحت به چندضلعی محدب): دندانه‌های فریاد و هیولا آن را کم می‌کند
* عمق و تعداد فرورفتگی‌ها: دندانه‌های تیز و بلند در برابر لبه‌های کاسه‌ای ابر
* زبری محیط نسبت به نسخهٔ هموارشده: لرزش بالن ترس
* حباب‌های کوچک همراه: بالن تفکر حباب‌دار
* خطی که داخل هیچ ناحیهٔ محصور نیست: متن بیرون بالن (نریشن/زمزمه/سیستم/تکنیک)

دستهٔ «بیرون بالن» را شکل نمی‌تواند از هم جدا کند (توضیحی، زمزمه، سیستم و تکنیک
همه شکل بالن ندارند)؛ برای همین حدس با اطمینان پایین برگردانده می‌شود تا کاربر
در رابط انتخاب کند.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
Image.MAX_IMAGE_PIXELS = 250_000_000

# نام فونت‌ها همان نام‌های PDF است؛ حتی اگر فونت نصب نباشد نگه داشته می‌شود تا
# رابط بتواند «پیشنهاد» را نشان دهد و در مرحلهٔ بعد با فونت‌های موجود جایگزین شود.
BUBBLE_TYPES: dict[str, dict] = {
    "speech": {
        "tone": "گفت‌وگوی معمولی",
        "label": "صحبت عادی",
        "description": "بالن ساده و دایره‌ای با دنباله از یک گوشه؛ گفت‌وگوی معمول شخصیت‌ها.",
        "fonts": ["Koodak Bold", "Roya Bold"],
        "style": {"bold": True, "italic": False, "stroke": "none", "shadow": False},
    },
    "solar": {
        "tone": "تفکر درخشان و هیجانی",
        "label": "تفکر خورشیدی (درخشان)",
        "description": "بالن دندانه‌دار و درخشان برای تفکر؛ با استروک سیاه و سایه.",
        "fonts": ["Koodak Bold Italic", "Homa", "Mehr"],
        "style": {"bold": True, "italic": True, "stroke": "black", "shadow": True},
    },
    "thought_bubble": {
        "tone": "فکر کردن، بی‌صدا",
        "label": "تفکر معمولی (حباب‌دار)",
        "description": "بالن عادی که چند حباب کوچک پیش از آن آمده است.",
        "fonts": ["B Morvarid"],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
    "square": {
        "tone": "توضیح و شرح",
        "label": "بالن مستطیلی و مربعی",
        "description": "بالن با گوشه‌های تیز برای توضیح و شرح در مانهوا.",
        "fonts": ["Elham", "B Esfehan", "Farnaz", "Yekan"],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
    "hexagon": {
        "tone": "صدای رادیو، بلندگو یا تلفن",
        "label": "بالن شش‌ضلعی",
        "description": "صدا از رادیو، تلویزیون، بلندگو یا مکالمهٔ تلفنی.",
        "fonts": ["Farnaz"],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
    "shout": {
        "tone": "فریاد و عصبانیت",
        "label": "بالن فریاد",
        "description": "گوشه‌های تیز؛ فریاد شدید با فونت افسانه و فریاد ملایم‌تر با کوروش.",
        "fonts": ["Afsaneh", "Kourush"],
        "style": {"bold": True, "italic": False, "stroke": "none", "shadow": False},
    },
    "fear": {
        "tone": "ترس و لرزش",
        "label": "بالن ترس و لرزش",
        "description": "لبهٔ لرزان و ناهموار؛ ترس یا خجالت شخصیت.",
        "fonts": ["B Siavash", "B Moj", "Haleh", "Setareh", "Gam Azad"],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
    "monster": {
        "tone": "صدای هیولا، ترسناک",
        "label": "ترسناک یا حرف زدن هیولا",
        "description": "بالن بی‌قاعده و نامنظم برای صداهای هیولاگونه و ترسناک.",
        "fonts": ["A Kordi", "A Zangar", "Aref Graffiti"],
        "style": {"bold": True, "italic": False, "stroke": "none", "shadow": True},
    },
    "cloud": {
        "tone": "ناز و عشوه",
        "label": "بالن ابری (ناز و عشوه)",
        "description": "بالن کنگره‌ای مانند ابر؛ لحن ناز و عشوه یا صورت سرخ‌شده.",
        "fonts": ["Mj_Ramollah", "Mj_Parand"],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
    "outside": {
        "tone": "متن توضیحی، زمزمه یا سیستم",
        "label": "متن بیرون بالن",
        "description": "توضیحی، زمزمه، متن سیستم یا متن تکنیک — بالنی ندارد و روی تصویر یا فضای سفید می‌نشیند.",
        "fonts": ["Vazirmatn", "Beirut", "Farnaz", "Narm", "Liner", "Jadid", "Mehr", "Dast Nevis", "Kamran",
                  "Amin", "Esfehan", "Kaghaz", "Sina", "Yekan", "Dima Abdi", "Mj_Moshfegh"],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
        "variants": {
            "outside_narration": {"label": "توضیحی", "fonts": ["Vazirmatn", "Beirut", "Farnaz", "Narm", "Liner", "Jadid", "Mehr"]},
            "outside_whisper": {"label": "زمزمه", "fonts": ["Dast Nevis", "Mehr", "Kamran", "Mj_Parand"],
                                "style": {"stroke": "white", "shadow": True}},
            "system": {"label": "متن سیستم", "fonts": ["Vazirmatn", "Amin", "Esfehan", "Farnaz", "Beirut", "Liner", "Kaghaz", "Sina", "Yekan"]},
            "technique": {"label": "متن تکنیک", "fonts": ["Kaghaz", "Farnaz", "Dima Abdi", "Mj_Moshfegh", "Sina", "Afsaneh"]},
        },
    },
    "promo": {
        "tone": "متن تبلیغاتی (واترمارک/آدرس سایت)",
        "label": "متن تبلیغاتی",
        "description": "واترمارک، آدرس سایت، نام مترجم/اسکنر یا تبلیغ کانال؛ ترجمه نمی‌شود و حذف یا با moonb.ir جایگزین می‌شود.",
        "fonts": [],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
    "unknown": {
        "tone": "نامشخص",
        "label": "نامشخص",
        "description": "شکل ناحیه به یک دستهٔ مشخص نزدیک نشد؛ کاربر انتخاب می‌کند.",
        "fonts": [],
        "style": {"bold": False, "italic": False, "stroke": "none", "shadow": False},
    },
}

# رنگ‌های پیش‌نمایش؛ هر دسته یک رنگ تا بررسی چشمی ساده باشد.
KIND_COLORS = {
    "speech": (0, 220, 255),
    "solar": (255, 200, 0),
    "thought_bubble": (120, 200, 255),
    "square": (0, 220, 120),
    "hexagon": (170, 120, 255),
    "shout": (255, 90, 90),
    "fear": (255, 140, 0),
    "monster": (200, 0, 120),
    "cloud": (255, 160, 220),
    "outside": (150, 150, 150),
    "promo": (255, 195, 90),
    "unknown": (120, 120, 120),
}

# نشانه‌های متن تبلیغاتی: آدرس سایت، آی‌دی شبکه‌های اجتماعی، نام اسکنر/مترجم و
# دعوت به کانال. الگوها محافظه‌کارانه‌اند تا دیالوگ عادی به‌اشتباه تبلیغ شمرده نشود.
PROMO_PATTERNS = (
    r"https?://", r"www\.",
    # دامنه‌ها و آدرس‌های اینترنتی (با پسوندهای رایج و غلط‌های املایی OCR و فاصله‌های احتمالی دور نقطه)
    r"\b[a-z0-9_-]+(?:\s*\.\s*[a-z0-9_-]+)*\s*\.\s*(com|net|org|ofg|orn|orq|0rg|c0m|con|corn|ir|me|xyz|tv|co|io|info|site|online|link|top|vip|cc|to|is|in|club|gg|live|shop|app|dev|ru|us)\b",
    # پسوند وبِ چسبیده به نام، وقتی OCR نقطه را از دست داده (مثل vortexscancom).
    # پسوند تنها (مثلاً «TOP» در دیالوگ) تبلیغ شمرده نمی‌شود.
    r"\b[a-z0-9_-]{3,}(com|net|org|ofg|orn|orq|0rg|c0m|xyz|site|online|top|vip|cc|club|gg|live|shop|app)\b",
    r"\bt\.me/", r"\bdiscord\.gg/", r"@[a-z0-9_]{4,}\b",
    r"\bwater\s*marks?\b", r"واترمارک",
    r"instagram", r"telegram", r"facebook", r"twitter", r"patreon", r"ko-?fi",
    r"translated by", r"translation (by|group)", r"scanlat", r"scans? by", r"scan team",
    r"\b[a-z0-9_-]*(scans?|scanlat|comics?|webtoon|manga)\b",
    r"\b(asura|flame|reaper|vortex|luminous|zero|night|realm|void|astra|dragon|cosmic|alpha|surya|reset)\s*scans?\b",
    r"\b(vortex|vortexscan|vortexscans|asurascans?|reaperscans?|flamescans?)\b",
    r"\b(mangadex|mangahub|bato|1stkiss|topmanhua|zinmanga|kunmanga)\b",
    r"read (more|online|at)", r"follow us", r"join (us|our)", r"subscribe",
    r"free webtoon", r"raw provider", r"proofreader", r"\b[vy]iclabor\b",
    r"تبلیغ", r"کانال", r"تلگرام", r"اینستاگرام", r"تخفیف", r"خرید", r"فروش",
    r"مترجم", r"اسکن", r"دانلود",
)
PROMO_RE = re.compile("|".join(PROMO_PATTERNS), re.IGNORECASE)
# در حالت «جایگزینی»، متن تبلیغاتی با همین رشته عوض می‌شود.
PROMO_REPLACEMENT = "moonb.ir"


def is_promotional(text: str) -> bool:
    """آیا این متن، تبلیغ/واترمارک است (نه دیالوگ داستان)؟"""
    clean = " ".join(str(text or "").split())
    if len(clean) < 2:
        return False
    return bool(PROMO_RE.search(clean))


MIN_AREA_RATIO = 0.00015       # ناحیه‌های کوچک‌تر از این نسبت، نویز شمرده می‌شوند
COMPANION_MAX_RATIO = 0.06     # حباب همراه کوچک‌تر از این نسبت از بالن اصلی است
BRIGHT_THRESHOLD = 185         # آستانهٔ روشنایی داخل بالن
BUBBLE_MAX_PIXELS = 150_000_000
BUBBLE_CHUNK_TRIGGER_PIXELS = 12_000_000
BUBBLE_CHUNK_TRIGGER_HEIGHT = 3600
BUBBLE_CLUSTER_PAD = 450
BUBBLE_MAX_SPAN = 2800
BUBBLE_BAND_MARGIN = 600


class BubbleError(Exception):
    pass


def _contour_features(mask, area_total: float, bright_ratio: float = 1.0) -> dict:
    """ویژگی‌های هندسی یک ناحیهٔ محصور (ماسک دودویی همان ناحیه)."""
    import cv2
    import numpy as np

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        raise BubbleError("ناحیهٔ بالن پیدا نشد.")
    contour = max(contours, key=cv2.contourArea)
    area = float(cv2.contourArea(contour))
    perimeter = float(cv2.arcLength(contour, True))
    if area <= 1 or perimeter <= 0:
        raise BubbleError("ناحیهٔ بالن معتبر نیست.")

    hull = cv2.convexHull(contour)
    hull_area = float(cv2.contourArea(hull))
    solidity = area / hull_area if hull_area > 0 else 0.0
    circularity = 4 * math.pi * area / (perimeter ** 2)
    approx = cv2.approxPolyDP(contour, 0.02 * perimeter, True)
    x, y, w, h = cv2.boundingRect(contour)
    extent = area / float(max(1, w * h))

    # «راستیِ» لبه: میانگین فاصلهٔ نقاط کانتور از چندضلعی ساده‌شده.
    # برای مستطیل/شش‌ضلعی تقریباً صفر است و برای بیضی محسوس.
    samples = contour[::max(1, len(contour) // 400)]
    distances = [abs(cv2.pointPolygonTest(approx, (float(point[0][0]), float(point[0][1])), True))
                 for point in samples]
    deviation = (sum(distances) / len(distances)) / max(1.0, math.sqrt(area)) if distances else 0.0

    # فرورفتگی‌های کانتور: عمق نسبی به اندازهٔ بالن سنجیده می‌شود.
    scale = max(1.0, math.sqrt(area))
    deep, mid, max_depth = 0, 0, 0.0
    hull_indices = cv2.convexHull(contour, returnPoints=False)
    if hull_indices is not None and len(hull_indices) >= 3:
        try:
            defects = cv2.convexityDefects(contour, hull_indices)
        except Exception:  # کانتور معیوب (کمتر از سه نقطه) در OpenCV
            defects = None
        if defects is not None:
            # OpenCV 4 آرایهٔ (N,1,4) می‌دهد و OpenCV 5 آرایهٔ (N,4)؛ هر دو پشتیبانی می‌شوند.
            rows = defects.reshape(-1, 4) if getattr(defects, "ndim", 0) != 2 else defects
            for item in rows:
                depth = float(item[3]) / 256.0 / scale
                max_depth = max(max_depth, depth)
                if depth > 0.06:
                    deep += 1
                elif depth > 0.012:
                    mid += 1

    # زبری: محیط اصلی تقسیم بر محیط نسخهٔ هموار؛ لبهٔ لرزان این نسبت را بالا می‌برد.
    sigma = max(1.0, scale * 0.02)
    smooth = cv2.GaussianBlur(mask.astype(np.float32), (0, 0), sigmaX=sigma)
    smooth_bin = (smooth > 0.5).astype(np.uint8)
    smooth_contours, _ = cv2.findContours(smooth_bin, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    smooth_perimeter = cv2.arcLength(max(smooth_contours, key=cv2.contourArea), True) if smooth_contours else 0.0
    roughness = perimeter / smooth_perimeter if smooth_perimeter > 0 else 1.0

    return {
        "area": round(area, 1),
        "areaRatio": round(area / area_total, 6) if area_total else 0.0,
        "bbox": [int(x), int(y), int(w), int(h)],
        "vertices": int(len(approx)),
        "solidity": round(solidity, 4),
        "circularity": round(circularity, 4),
        "extent": round(extent, 4),
        "deviation": round(deviation, 4),
        "brightRatio": round(bright_ratio, 3),
        "deepDefects": deep,
        "midDefects": mid,
        "maxDefectDepth": round(max_depth, 4),
        "roughness": round(roughness, 4),
        "contour": contour,
        "hasCompanion": False,
    }


def _classify(features: dict) -> tuple[str, float, str]:
    """دستهٔ بالن از روی ویژگی‌های هندسی؛ خروجی: (نوع، اطمینان، دلیل)."""
    vertices = features["vertices"]
    deviation = features["deviation"]
    solidity = features["solidity"]
    circularity = features["circularity"]
    extent = features["extent"]
    deep = features["deepDefects"]
    mid = features["midDefects"]
    roughness = features["roughness"]

    if features["hasCompanion"]:
        return "thought_bubble", 0.72, "حباب کوچک همراه پیدا شد."

    # دندانه‌های زیاد و ریز = تفکر خورشیدی؛ دندانه‌های کم و بزرگ = فریاد.
    if solidity < 0.86 and deep >= 4:
        # کانتورهای پیچ‌درپیچ با محیط بسیار بزرگ نسبت به مساحت (circularity < 0.08)
        # متعلق به پس‌زمینهٔ ساختمان‌ها، شاخه‌ها یا ترک‌ها هستند، نه بالن فریاد.
        if circularity >= 0.08:
            if deep >= 14 and solidity >= 0.78:
                return "solar", 0.62, "دندانه‌های ریز و یکنواخت دور بالن."
            return "shout", 0.66, "برآمدگی‌های تیز و عمیق روی لبه."

    if roughness >= 1.12 and circularity >= 0.35 and solidity >= 0.86:
        return "fear", 0.58, "لبهٔ لرزان نسبت به نسخهٔ هموار."

    if mid >= 6 and solidity >= 0.90:
        return "cloud", 0.60, "لبهٔ کاسه‌ای/کنگره‌ای مانند ابر."

    # شش‌ضلعی و مربع لبهٔ راست دارند؛ بیضی با همین تعداد ضلع، لبهٔ خمیده دارد.
    if 5 <= vertices <= 8 and solidity >= 0.90 and deviation <= 0.012 and extent <= 0.88:
        return "hexagon", 0.64, f"چندضلعی {vertices} ضلعی با لبه‌های راست."

    if 4 <= vertices <= 5 and solidity >= 0.90 and extent >= 0.86 and deviation <= 0.02:
        return "square", 0.70, "چهار ضلع با گوشه‌های تیز."

    if solidity < 0.80:
        if circularity < 0.08:
            return "outside", 0.40, "کانتور پیچ‌درپیچ پس‌زمینه."
        return "monster", 0.50, "شکل بی‌قاعده و نامنظم."

    if circularity >= 0.55 or (vertices <= 10 and solidity >= 0.90):
        return "speech", 0.68, "ناحیهٔ بیضی‌شکل و یکدست."

    if solidity >= 0.80 and 5 <= vertices <= 14:
        return "speech", 0.52, "ناحیهٔ گرد با لبهٔ دست‌کشیده."

    return "unknown", 0.30, "ویژگی هندسی به دستهٔ مشخصی نخورد."


def _fill_holes(blob):
    """سوراخ‌های داخل ناحیه (حروف تیره) را پر می‌کند."""
    import cv2
    import numpy as np

    height, width = blob.shape[:2]
    inverse = (blob == 0).astype(np.uint8)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(inverse, connectivity=4)
    holes = np.zeros_like(inverse)
    for index in range(1, count):
        x, y, w, h, _area = stats[index]
        if x <= 0 or y <= 0 or x + w >= width or y + h >= height:
            continue  # به لبهٔ پنجره چسبیده؛ سوراخ نیست
        holes[labels == index] = 1
    return ((blob == 1) | (holes == 1)).astype(np.uint8)


def _crop_blob(blob, origin: tuple[int, int]):
    """ماسک را به کادر خودش می‌برد تا مقایسهٔ هم‌پوشانی سبک بماند."""
    import numpy as np

    rows = np.flatnonzero(blob.any(axis=1))
    columns = np.flatnonzero(blob.any(axis=0))
    if not len(rows) or not len(columns):
        return None, origin
    top, bottom = int(rows[0]), int(rows[-1]) + 1
    left, right = int(columns[0]), int(columns[-1]) + 1
    return blob[top:bottom, left:right], (origin[0] + left, origin[1] + top)


def _grow_from(seed, bright, page_height: int, page_width: int):
    """ناحیهٔ روشنِ پیرامون یک نقطه را پر می‌کند و می‌گوید آیا محصور است.

    پنجرهٔ جست‌وجو **نامتقارن** بزرگ می‌شود: فقط سمتی که ناحیه به آن چسبیده تا لبهٔ
    صفحه باز می‌شود. پنجرهٔ متقارنِ قبلی وقتی متن در سمت راست بالنِ پهن بود، لبهٔ چپ
    ناحیه را می‌برید و آن را تا آخر «محصور نشده» می‌دید؛ نتیجه این بود که خطوط یک
    بالن «بیرون بالن» شمرده می‌شدند و ترجمه‌شان روی لبهٔ بالن می‌افتاد.

    محصور بودن فقط با چسبیدن به لبهٔ *صفحه* سنجیده می‌شود، نه لبهٔ پنجره: ناحیه‌ای
    که به پس‌زمینه راه دارد به لبهٔ صفحه می‌رسد، ولی ناحیهٔ محصور هرگز.
    """
    import cv2
    import numpy as np

    seed_x, seed_y = seed
    left = right = up = down = 48
    while True:
        x0 = max(0, seed_x - left)
        x1 = min(page_width, seed_x + right + 1)
        y0 = max(0, seed_y - up)
        y1 = min(page_height, seed_y + down + 1)
        window = bright[y0:y1, x0:x1]
        if window[seed_y - y0, seed_x - x0] == 0:
            return None, (x0, y0), False
        mask = np.zeros((window.shape[0] + 2, window.shape[1] + 2), np.uint8)
        cv2.floodFill(window.copy(), mask, (seed_x - x0, seed_y - y0), 1,
                      flags=4 | (1 << 8) | cv2.FLOODFILL_MASK_ONLY)
        blob = mask[1:-1, 1:-1]
        touch_left = bool(blob[:, 0].any())
        touch_right = bool(blob[:, -1].any())
        touch_up = bool(blob[0, :].any())
        touch_down = bool(blob[-1, :].any())
        reaches_page = ((touch_left and x0 == 0) or (touch_right and x1 == page_width)
                        or (touch_up and y0 == 0) or (touch_down and y1 == page_height))
        if reaches_page or not (touch_left or touch_right or touch_up or touch_down):
            cropped, origin = _crop_blob(_fill_holes(blob), (x0, y0))
            return cropped, origin, not reaches_page
        if touch_left:
            left = seed_x
        if touch_right:
            right = page_width - seed_x
        if touch_up:
            up = seed_y
        if touch_down:
            down = page_height - seed_y


def _line_bbox(quad, width: int, height: int):
    try:
        points = [[float(p[0]), float(p[1])] for p in quad if len(p) == 2]
        if len(points) != 4 or not all(math.isfinite(v) for point in points for v in point):
            return None
    except (TypeError, ValueError):
        return None
    xs = [max(0, min(width - 1, point[0])) for point in points]
    ys = [max(0, min(height - 1, point[1])) for point in points]
    return [int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))]


def _seed_point(bright, bbox, padding: int = 8):
    """پیکسل روشنی در فضای خالیِ کنار متن، نه یک لکهٔ ریزِ تصادفی.

    قبلاً نزدیک‌ترین پیکسل روشن به مرکز کادر انتخاب می‌شد؛ اگر مرکز روی تیرگیِ حرف
    می‌افتاد، آن پیکسل ممکن بود یک نقطهٔ نوری چندپیکسلی داخل حرف باشد و رشد ناحیه
    همان لکهٔ ۱۶ پیکسلی شود؛ آن‌گاه خط «بیرون بالن» شمرده می‌شد. اینجا با تبدیل فاصله
    پیکسلی انتخاب می‌شود که در دلِ یک ناحیهٔ روشنِ به‌قدر کافی بزرگ است و در عین حال
    به مرکز متن نزدیک است.
    """
    import cv2
    import numpy as np

    height, width = bright.shape[:2]
    x0 = max(0, bbox[0] - padding)
    y0 = max(0, bbox[1] - padding)
    x1 = min(width, bbox[2] + padding + 1)
    y1 = min(height, bbox[3] + padding + 1)
    window = bright[y0:y1, x0:x1]
    if not window.any():
        return None
    distance = cv2.distanceTransform(window, cv2.DIST_L2, 5)
    far = float(distance.max())
    if far <= 0:
        return None
    ys, xs = np.nonzero(distance >= max(1.5, far * 0.6))
    if not len(xs):
        return None
    center_x = (bbox[2] - bbox[0]) / 2
    center_y = (bbox[3] - bbox[1]) / 2
    index = int(np.argmin((xs - center_x) ** 2 + (ys - center_y) ** 2))
    return int(xs[index] + x0), int(ys[index] + y0)


def _has_companions(gray, bright, bubble: dict, height: int, width: int, forbidden: list) -> bool:
    """آیا ناحیه‌های روشن کوچک و محصوری کنار این بالن هست (حباب‌های تفکر)؟"""
    import cv2
    import numpy as np

    bx, by, bw, bh = bubble["bbox"]
    area = float(bubble["features"].get("area", bw * bh))
    pad = max(24, int(0.5 * max(bw, bh)))
    x0, y0 = max(0, bx - pad), max(0, by - pad)
    x1, y1 = min(width, bx + bw + pad), min(height, by + bh + pad)
    light = gray[y0:y1, x0:x1]
    window = bright[y0:y1, x0:x1].copy()
    window[0, :] = window[-1, :] = window[:, 0] = window[:, -1] = 1
    mask = np.zeros((window.shape[0] + 2, window.shape[1] + 2), np.uint8)
    cv2.floodFill(window, mask, (0, 0), 2)
    enclosed = (window != 2).astype(np.uint8)
    count, labels, stats, _centroids = cv2.connectedComponentsWithStats(enclosed, connectivity=8)
    window_height, window_width = enclosed.shape[:2]
    companions = 0
    for index in range(1, count):
        x, y, w, h, region_area = stats[index]
        if region_area < 24 or region_area > area * COMPANION_MAX_RATIO:
            continue
        # ناحیه‌ای که به لبهٔ پنجره می‌خورد بریده شده است، نه حباب کامل.
        if x <= 3 or y <= 3 or x + w >= window_width - 3 or y + h >= window_height - 3:
            continue
        if max(w, h) > 0.3 * min(bw, bh) or max(w, h) < 6:
            continue
        box = (x + x0, y + y0, x + x0 + w, y + y0 + h)
        if any(not (box[2] <= area_box[0] or box[0] >= area_box[2]
                    or box[3] <= area_box[1] or box[1] >= area_box[3]) for area_box in forbidden):
            continue  # داخل متن یا بالن دیگر است، نه حباب تفکر
        if min(w, h) / max(w, h) < 0.6:
            continue  # حباب تفکر تقریباً گرد است
        if region_area / float(w * h) < 0.45:
            continue
        # حباب تفکر روشن است؛ حروف تیرهٔ داخل بالن‌های همسایه «حباب» نیستند.
        region = labels == index
        if int(region.sum()) and light[region].mean() < 110:
            continue
        # خودِ بالن (یا بخشی از آن) نباید حباب همراه شمرده شود.
        overlaps = not (x + x0 >= bx + bw or x + x0 + w <= bx or y + y0 >= by + bh or y + y0 + h <= by)
        if overlaps:
            continue
        companions += 1
    # بالن تفکر معمولاً ۲ تا ۳ حباب کوچک دارد؛ یکی احتمالاً لکه یا نور است.
    return companions >= 2


def _split_bubbles(mask, line_boxes: dict, origin: tuple[int, int] = (0, 0)):
    """بالن‌های چسبیده را از هم جدا می‌کند.

    اگر دو بالن هم را لمس کنند، ناحیهٔ روشن یکپارچه می‌شود و متن هر دو در یک بلوک
    می‌افتد. اینجا از تبدیل فاصله استفاده می‌شود: هر لوب یک قلهٔ فاصله دارد، پس با
    بریدن قله‌ها و رشد دادنشان، ناحیه به لوب‌های جدا شکسته می‌شود. فقط وقتی جدا
    می‌کنیم که دست‌کم دو لوب هرکدام حداقل یک خط OCR داشته باشند؛ وگرنه یک بالن است.

    `mask` محلی است؛ `line_boxes` مختصات صفحه است و با `origin` به محلی تبدیل می‌شود.
    (بدون این تبدیل، کادر هر خط در جای غلطی از ماسک خوانده می‌شد و هیچ لوبی خط
    نمی‌گرفت؛ نتیجه: دو بالنِ چسبیده هرگز جدا نمی‌شدند.)
    """
    import cv2
    import numpy as np

    numbers = [number for number, box in line_boxes.items() if box is not None]
    if len(numbers) < 2 or not mask.any():
        return [(mask, numbers)]

    distance = cv2.distanceTransform(mask, cv2.DIST_L2, 5)
    peak = float(distance.max())
    if peak <= 1.0:
        return [(mask, numbers)]

    best_parts = [(mask, numbers)]

    # بررسی نسبت‌های مختلف برای یافتن بهترین تفکیک لوب‌ها بر اساس قله‌های فاصله
    for ratio in (0.75, 0.70, 0.65, 0.60, 0.55, 0.50, 0.45, 0.40, 0.35):
        seeds = (distance >= peak * ratio).astype(np.uint8)
        count, seed_labels, stats, _ = cv2.connectedComponentsWithStats(seeds, connectivity=8)
        kept = [index for index in range(1, count)
                if stats[index][4] >= mask.sum() * 0.015]
        if len(kept) < 2:
            continue
        labels = np.zeros(mask.shape, np.int32)
        for new_index, old_index in enumerate(kept, 1):
            labels[seed_labels == old_index] = new_index
        refined = labels.copy()
        cv2.watershed(np.dstack([distance] * 3).astype(np.uint8), refined)
        grown = np.where(mask > 0, refined, 0)

        counts = {value: int((grown == value).sum()) for value in np.unique(grown) if value > 0}
        lobes = []
        for value, area in counts.items():
            if area < mask.sum() * 0.05:
                continue
            part = (grown == value).astype(np.uint8)
            lobes.append((value, part))

        if len(lobes) < 2:
            continue

        # اختصاص هر خط به لوبی که بیشترین هم‌پوشانی را با آن دارد
        line_assigned: dict[int, int] = {}
        for number in numbers:
            box = line_boxes.get(number)
            if not box:
                continue
            top, bottom, left, right = box
            local_top = int(max(0, top - origin[1]))
            local_left = int(max(0, left - origin[0]))
            local_bottom = int(min(mask.shape[0], bottom - origin[1] + 1))
            local_right = int(min(mask.shape[1], right - origin[0] + 1))

            best_val = None
            best_ratio = 0.0
            for val, part in lobes:
                window = part[local_top:local_bottom, local_left:local_right]
                if window.size:
                    ratio_val = float(window.sum()) / float(window.size)
                    if ratio_val > best_ratio:
                        best_ratio = ratio_val
                        best_val = val
            if best_val is not None and best_ratio >= 0.2:
                line_assigned[number] = best_val

        candidate_parts = []
        for val, part in lobes:
            part_numbers = [num for num, assigned_val in line_assigned.items() if assigned_val == val]
            if part_numbers:
                candidate_parts.append((part, part_numbers))

        # اگر خطی به هیچ لوبی نرسید، به نزدیک‌ترین لوب ملحق می‌شود تا متنی حذف نشود
        unassigned = [num for num in numbers if num not in line_assigned]
        if unassigned and candidate_parts:
            for num in unassigned:
                box = line_boxes.get(num)
                if not box:
                    continue
                line_cy = (box[0] + box[1]) / 2.0 - origin[1]
                line_cx = (box[2] + box[3]) / 2.0 - origin[0]
                best_part_idx = 0
                best_dist = float("inf")
                for idx, (part, _) in enumerate(candidate_parts):
                    py, px = np.nonzero(part)
                    if len(px):
                        part_cx = float(np.mean(px))
                        part_cy = float(np.mean(py))
                        dist = (line_cx - part_cx) ** 2 + (line_cy - part_cy) ** 2
                        if dist < best_dist:
                            best_dist = dist
                            best_part_idx = idx
                candidate_parts[best_part_idx][1].append(num)

        if len(candidate_parts) > len(best_parts):
            best_parts = candidate_parts
            if len(best_parts) >= len(numbers):
                break

    # لایهٔ دوم: اگر در یک لوب خطوطی با فاصلهٔ عمودی یا هندسی زیاد وجود داشت، تفکیک خوشه‌ای
    final_parts = []
    for part_mask, part_lines in best_parts:
        if len(part_lines) < 2:
            final_parts.append((part_mask, part_lines))
            continue
        ordered = sorted(part_lines, key=lambda n: (line_boxes[n][0], line_boxes[n][2]))
        clusters = [[ordered[0]]]
        for n in ordered[1:]:
            prev_n = clusters[-1][-1]
            b_prev = line_boxes[prev_n]
            b_cur = line_boxes[n]
            h_prev = max(1.0, b_prev[1] - b_prev[0])
            h_cur = max(1.0, b_cur[1] - b_cur[0])
            v_gap = max(0.0, b_cur[0] - b_prev[1])
            h_overlap = min(b_prev[3], b_cur[3]) - max(b_prev[2], b_cur[2])
            # فاصلهٔ عمودی نامتعارف یا فاصلهٔ محسوس بدون هم‌پوشانی افقی
            if v_gap > max(80.0, 2.5 * min(h_prev, h_cur)) or (v_gap > 45.0 and h_overlap < -30):
                clusters.append([n])
            else:
                clusters[-1].append(n)
        if len(clusters) == 1:
            final_parts.append((part_mask, part_lines))
        else:
            for c in clusters:
                c_top = min(line_boxes[num][0] for num in c) - origin[1]
                c_bottom = max(line_boxes[num][1] for num in c) - origin[1]
                pad = 40
                y_start = max(0, int(c_top - pad))
                y_end = min(part_mask.shape[0], int(c_bottom + pad))
                sub_mask = np.zeros_like(part_mask)
                sub_mask[y_start:y_end, :] = part_mask[y_start:y_end, :]
                if not sub_mask.any():
                    sub_mask = part_mask
                final_parts.append((sub_mask, c))

    return final_parts


def _analyze_crop(gray, lines: list, image_source, np, cv2) -> tuple[list[dict], list[int]]:
    """تحلیل بالن‌ها روی یک ناحیهٔ (تک‌صفحه یا یک نوار برش‌خورده از وب‌تون)."""
    height, width = gray.shape[:2]
    total = float(height * width)
    bright = (gray >= BRIGHT_THRESHOLD).astype(np.uint8)

    found = []          # (شمارهٔ خط، ماسک، مبدأ پنجره)
    outside_lines = []
    for number, line in enumerate(lines, 1):
        quad = line.get("quad") if isinstance(line, dict) else None
        bbox = _line_bbox(quad, width, height)
        if bbox is None:
            outside_lines.append(number)
            continue
        seed = _seed_point(bright, bbox)
        if seed is None:
            outside_lines.append(number)
            continue
        blob, origin, enclosed = _grow_from(seed, bright, height, width)
        area = int(blob.sum()) if blob is not None else 0
        if not enclosed or area < total * MIN_AREA_RATIO or area > total * 0.35:
            outside_lines.append(number)
            continue
        found.append({"line": number, "mask": blob, "origin": origin})

    # ناحیه‌های هم‌پوشان = یک بالن.
    parent = list(range(len(found)))

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    for first in range(len(found)):
        ax, ay = found[first]["origin"]
        ah, aw = found[first]["mask"].shape[:2]
        for second in range(first + 1, len(found)):
            bx2, by2 = found[second]["origin"]
            bh, bw = found[second]["mask"].shape[:2]
            if ax + aw <= bx2 or bx2 + bw <= ax or ay + ah <= by2 or by2 + bh <= ay:
                continue
            x0 = max(ax, bx2)
            y0 = max(ay, by2)
            x1 = min(ax + aw, bx2 + bw)
            y1 = min(ay + ah, by2 + bh)
            left = found[first]["mask"][y0 - ay:y1 - ay, x0 - ax:x1 - ax]
            right = found[second]["mask"][y0 - by2:y1 - by2, x0 - bx2:x1 - bx2]
            shared = int((left & right).sum())
            smaller = min(int(left.sum()), int(right.sum()))
            if smaller and shared / smaller >= 0.5:
                # بالن‌های به هم چسبیده (دارای ناحیهٔ روشن یکپارچه با گردنه/کمر باریک)
                # در یک والد ادغام می‌شوند تا در مرحلهٔ _split_bubbles بر اساس تبدیل فاصله
                # و خطوط هر لوب، کادرهای جداگانه و تمیز دریافت کنند.
                parent[find(second)] = find(first)

    groups: dict[int, list[int]] = {}
    for index in range(len(found)):
        groups.setdefault(find(index), []).append(index)

    bubbles = []
    for members in groups.values():
        masks = []
        for member in members:
            item = found[member]
            masks.append((item["origin"], item["mask"]))
        x0 = min(origin[0] for origin, _ in masks)
        y0 = min(origin[1] for origin, _ in masks)
        x1 = max(origin[0] + mask.shape[1] for origin, mask in masks)
        y1 = max(origin[1] + mask.shape[0] for origin, mask in masks)
        union = np.zeros((y1 - y0, x1 - x0), np.uint8)
        for origin, mask in masks:
            union[origin[1] - y0:origin[1] - y0 + mask.shape[0],
                  origin[0] - x0:origin[0] - x0 + mask.shape[1]] |= mask
        line_boxes = {found[member]["line"]: _line_box(lines[found[member]["line"] - 1])
                      for member in members}
        for part_mask, part_lines in _split_bubbles(union, line_boxes, (x0, y0)):
            try:
                features = _contour_features(part_mask, total)
            except BubbleError:
                continue
            features["bbox"] = [features["bbox"][0] + x0, features["bbox"][1] + y0,
                                features["bbox"][2], features["bbox"][3]]
            bx, by, bw, bh = features["bbox"]
            region_box = (bx, by, bx + bw, by + bh)
            coverages = [
                _line_coverage(region_box, _line_box(lines[number - 1]))
                for number in part_lines
                if 0 < number <= len(lines)
            ]
            if not coverages or min(coverages) < MIN_LINE_COVERAGE:
                # حروف لاتینِ دورخط‌دار می‌توانند فضای روشنِ بسته بسازند؛ ناحیهٔ
                # داخل یک حرف فقط تکه‌ای از کادر OCR است و نباید بالن/فریاد شود.
                outside_lines.extend(part_lines)
                continue
            kind, confidence, reason = _classify(features)
            bubbles.append({
                "id": len(bubbles) + 1,
                "kind": kind,
                "confidence": round(confidence, 2),
                "reason": reason,
                "bbox": features["bbox"],
                "lines": sorted(part_lines),
                "features": {key: value for key, value in features.items() if key != "contour"},
            })

    # حباب‌های کوچک بی‌متن نزدیک یک بالن = نشانهٔ تفکر حباب‌دار.
    line_boxes_all = [box for box in (_line_box(line) for line in lines if isinstance(line, dict)) if box]
    line_bounds = [(left - 2, top - 2, right + 2, bottom + 2) for top, bottom, left, right in line_boxes_all]
    for bubble in bubbles:
        if bubble["kind"] not in {"speech", "unknown"}:
            continue
        others = [item["bbox"] for item in bubbles if item is not bubble and item.get("bbox")]
        forbidden = line_bounds + [(bx, by, bx + bw, by + bh) for bx, by, bw, bh in others]
        if _has_companions(gray, bright, bubble, height, width, forbidden):
            bubble["features"]["hasCompanion"] = True
            bubble["kind"] = "thought_bubble"
            bubble["confidence"] = max(bubble["confidence"], 0.72)
            bubble["reason"] = "حباب کوچک بی‌متن در کنار بالن دیده شد."

    for bubble in bubbles:
        meta = BUBBLE_TYPES.get(bubble["kind"], BUBBLE_TYPES["unknown"])
        bubble["kindLabel"] = meta["label"]
        bubble["description"] = meta["description"]
        bubble["fonts"] = meta["fonts"]
        bubble["style"] = meta["style"]

    bubbles.sort(key=lambda item: (item["bbox"][1], item["bbox"][0]))
    for index, bubble in enumerate(bubbles, 1):
        bubble["id"] = index

    # خط‌هایی که با رشد ناحیهٔ روشن در حباب نیفتادند، اگر مدل تشخیص حباب نصب باشد
    # با ماسک خودِ مدل جای‌گذاری می‌شوند (بالن‌های تیره، رنگی و پرنقش).
    outside_lines = _detector_place(lines, bubbles, outside_lines, image_source, np, cv2)
    return bubbles, outside_lines


def _cluster_line_bands(items: list[tuple[int, list[int]]]) -> list[tuple[int, int, list[int]]]:
    """خطوط OCR معتبر را بر اساس هم‌جواری عمودی در خوشه‌های جدا گروه‌بندی می‌کند."""
    if not items:
        return []
    ordered = sorted(items, key=lambda entry: (entry[1][1], entry[1][3]))
    clusters: list[tuple[int, int, list[int]]] = []
    cur_y0, cur_y1, cur_nums = ordered[0][1][1], ordered[0][1][3], [ordered[0][0]]
    for number, bbox in ordered[1:]:
        y0, y1 = bbox[1], bbox[3]
        gap = y0 - cur_y1
        proposed_y0 = min(cur_y0, y0)
        proposed_y1 = max(cur_y1, y1)
        if gap <= BUBBLE_CLUSTER_PAD and (proposed_y1 - proposed_y0 <= BUBBLE_MAX_SPAN or gap < 120):
            cur_y0, cur_y1 = proposed_y0, proposed_y1
            cur_nums.append(number)
        else:
            clusters.append((cur_y0, cur_y1, cur_nums))
            cur_y0, cur_y1, cur_nums = y0, y1, [number]
    clusters.append((cur_y0, cur_y1, cur_nums))
    return clusters


def analyze(path: Path, lines: list) -> dict:
    """بالن هر خط OCR را پیدا و دسته‌بندی می‌کند.

    برای هر خط، ناحیهٔ روشنِ پیرامونش رشد داده می‌شود؛ اگر این ناحیه در پنجرهٔ
    جست‌وجو محصور بماند یعنی داخل بالن است و اگر تا سقف رشد به پس‌زمینه برسد یعنی
    متن بیرون بالن است. ناحیه‌های هم‌پوشان یک بالن شمرده می‌شوند.
    برای تصاویر بلند یا بزرگ وب‌تون (تا ۱۲۰ میلیون پیکسل)، صفحه در نوارهای عمودی
    مجزا بدون بارگذاری کل تصویر در حافظه تحلیل و با هم ترکیب می‌شود.
    """
    try:
        import cv2
        import numpy as np
    except (ImportError, OSError) as exc:
        raise BubbleError("ابزار پردازش تصویر برای تشخیص بالن نصب نشده است.") from exc

    try:
        with Image.open(path) as source:
            if source.width * source.height > BUBBLE_MAX_PIXELS:
                raise BubbleError("تصویر برای تشخیص بالن بیش از حد بزرگ است.")
            if source.getexif().get(274, 1) != 1:
                raise BubbleError("تصاویر دارای چرخش EXIF در تشخیص بالن پشتیبانی نمی‌شوند.")
            width, height = source.size
            if width * height <= BUBBLE_CHUNK_TRIGGER_PIXELS and height <= BUBBLE_CHUNK_TRIGGER_HEIGHT:
                gray = np.array(source.convert("L"))
                bubbles, outside_lines = _analyze_crop(gray, lines, path, np, cv2)
            else:
                bubbles = []
                outside_lines = []
                valid_items: list[tuple[int, list[int]]] = []
                for number, line in enumerate(lines, 1):
                    quad = line.get("quad") if isinstance(line, dict) else None
                    bbox = _line_bbox(quad, width, height)
                    if bbox is None:
                        outside_lines.append(number)
                    else:
                        valid_items.append((number, bbox))
                for band_y0, band_y1, orig_numbers in _cluster_line_bands(valid_items):
                    cy0 = max(0, band_y0 - BUBBLE_BAND_MARGIN)
                    cy1 = min(height, band_y1 + BUBBLE_BAND_MARGIN)
                    with source.crop((0, cy0, width, cy1)) as gray_crop:
                        gray_band = np.array(gray_crop.convert("L"))
                    local_lines = []
                    for orig_num in orig_numbers:
                        src_line = lines[orig_num - 1]
                        shifted_quad = [[float(p[0]), float(p[1]) - cy0] for p in src_line["quad"]]
                        local_lines.append({**src_line, "quad": shifted_quad})

                    def load_rgb_band(y0: int = cy0, y1: int = cy1):
                        with source.crop((0, y0, width, y1)) as rgb_crop:
                            return np.array(rgb_crop.convert("RGB"))

                    band_bubbles, band_outside = _analyze_crop(
                        gray_band, local_lines, load_rgb_band, np, cv2,
                    )
                    for bubble in band_bubbles:
                        bx, by, bw, bh = bubble["bbox"]
                        bubble["bbox"] = [bx, by + cy0, bw, bh]
                        bubble["lines"] = sorted(orig_numbers[idx - 1] for idx in bubble["lines"])
                        bubbles.append(bubble)
                    outside_lines.extend(orig_numbers[idx - 1] for idx in band_outside)

                bubbles.sort(key=lambda item: (item["bbox"][1], item["bbox"][0]))
                for index, bubble in enumerate(bubbles, 1):
                    bubble["id"] = index
    except BubbleError:
        raise
    except (OSError, ValueError) as exc:
        raise BubbleError("خواندن تصویر منبع ناموفق بود.") from exc

    if outside_lines:
        meta = BUBBLE_TYPES["outside"]
        bubbles.append({
            "id": len(bubbles) + 1,
            "kind": "outside",
            "kindLabel": meta["label"],
            "description": meta["description"],
            "confidence": 0.35,
            "reason": "این خطوط داخل ناحیهٔ محصوری نیستند؛ بالن ندارد یا به پس‌زمینه راه دارد.",
            "bbox": [],
            "lines": sorted(outside_lines),
            "fonts": meta["fonts"],
            "style": meta["style"],
            "variants": [{"id": key, "label": value["label"], "fonts": value["fonts"]}
                         for key, value in meta["variants"].items()],
            "features": {},
        })

    document = {"jobId": None, "provider": "region-growth-experimental", "bubbles": bubbles}
    document["revision"] = hashlib.sha256(
        json.dumps(bubbles, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8")
    ).hexdigest()
    return document


def _detector_place(lines: list, bubbles: list, outside_lines: list, path: Path,
                    np, cv2) -> list:
    """خط‌های بیرون‌مانده را با ماسک حبابِ مدل به حباب خودشان برمی‌گرداند.

    فقط خط‌هایی جابه‌جا می‌شوند که مرکزشان داخل یک ناحیهٔ حبابِ خودِ مدل باشد؛ بقیه
    مثل قبل «بیرون حباب» می‌مانند. اگر مدل نصب نباشد هیچ تغییری رخ نمی‌دهد.
    """
    if not outside_lines:
        return outside_lines
    try:
        from . import textdet

        if not textdet.available():
            return outside_lines
        if callable(path):
            array = path()
        elif isinstance(path, np.ndarray):
            array = path
        else:
            with Image.open(path) as source:
                array = np.array(source.convert("RGB"))
        found = textdet.masks(array)
    except Exception:  # noqa: BLE001 - مدل نباید تشخیص حباب را بشکند
        return outside_lines
    bubble_mask = (found or {}).get("bubble")
    if bubble_mask is None or not bool(np.asarray(bubble_mask).any()):
        return outside_lines
    height, width = bubble_mask.shape[:2]
    total = float(height * width)
    _, labels, stats, _ = cv2.connectedComponentsWithStats(
        np.asarray(bubble_mask, dtype=np.uint8), 8)
    grouped: dict[int, list[int]] = {}
    remaining: list[int] = []
    for number in outside_lines:
        box = _line_box(lines[number - 1]) if 0 < number <= len(lines) else None
        if box is None:
            remaining.append(number)
            continue
        top, bottom, left, right = box
        cx = max(0, min(width - 1, int((left + right) / 2)))
        cy = max(0, min(height - 1, int((top + bottom) / 2)))
        label = int(labels[cy, cx])
        if label == 0:
            # مرکز خط ممکن است روی خودِ حرف بیفتد؛ همان کادر را می‌گردیم.
            patch = labels[max(0, int(top)):max(1, int(bottom)),
                           max(0, int(left)):max(1, int(right))]
            values = patch[patch > 0]
            if values.size == 0:
                remaining.append(number)
                continue
            label = int(np.bincount(values).argmax())
        area = int(stats[label, cv2.CC_STAT_AREA])
        if area < total * 0.0002 or area > total * 0.6:
            remaining.append(number)   # لکهٔ ریز یا کل صفحه، نه حباب
            continue
        region_box = (int(stats[label, cv2.CC_STAT_LEFT]),
                      int(stats[label, cv2.CC_STAT_TOP]),
                      int(stats[label, cv2.CC_STAT_LEFT] + stats[label, cv2.CC_STAT_WIDTH]),
                      int(stats[label, cv2.CC_STAT_TOP] + stats[label, cv2.CC_STAT_HEIGHT]))
        if _line_coverage(region_box, box) < MIN_LINE_COVERAGE:
            remaining.append(number)   # ماسکِ داخل یک حرفِ دورخط‌دار، نه بالن
            continue
        grouped.setdefault(label, []).append(number)
    for label, numbers in grouped.items():
        x = int(stats[label, cv2.CC_STAT_LEFT])
        y = int(stats[label, cv2.CC_STAT_TOP])
        w = int(stats[label, cv2.CC_STAT_WIDTH])
        h = int(stats[label, cv2.CC_STAT_HEIGHT])
        meta = BUBBLE_TYPES["speech"]
        bubbles.append({
            "id": 0,
            "kind": "speech",
            "kindLabel": meta["label"],
            "description": meta["description"],
            "confidence": 0.66,
            "reason": "حباب با مدل تشخیص حباب پیدا شد (بالن تیره/رنگی/پرنقش).",
            "bbox": [x, y, w, h],
            "lines": sorted(numbers),
            "fonts": meta["fonts"],
            "style": meta["style"],
            "features": {"detector": "comic-text-detector"},
        })
    return remaining


def _label_font(size: int):
    from app import rendering

    try:
        return ImageFont.truetype(str(rendering.font_path()), size)
    except Exception:
        return ImageFont.load_default()


def overlay(path: Path, document: dict, max_side: int = 1800) -> Image.Image:
    """پیش‌نمایشی که کانتور و دستهٔ هر بالن را روی تصویر منبع می‌کشد."""
    from app import rendering

    try:
        with Image.open(path) as source:
            image = source.convert("RGB")
    except (OSError, ValueError) as exc:
        raise BubbleError("خواندن تصویر منبع ناموفق بود.") from exc

    scale = min(1.0, max_side / max(image.size))
    if scale != 1.0:
        image = image.resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))),
                             Image.LANCZOS)
    draw = ImageDraw.Draw(image)
    line_width = max(2, round(min(image.size) / 320))
    font = _label_font(max(14, min(34, round(min(image.size) / 26))))
    for bubble in document.get("bubbles", []):
        if not bubble.get("bbox"):
            continue
        x, y, w, h = [value * scale for value in bubble["bbox"]]
        color = KIND_COLORS.get(bubble["kind"], KIND_COLORS["unknown"])
        draw.rectangle([x, y, x + w, y + h], outline=color, width=line_width)
        label = f'{bubble["id"]}: {bubble["kindLabel"]} {round(bubble["confidence"] * 100)}%'
        try:
            text = rendering.shape_text(label)
        except Exception:
            text = label
        box = draw.textbbox((0, 0), text, font=font)
        pad = max(3, line_width)
        width_needed = box[2] - box[0] + pad * 2
        top = max(0, y - (box[3] - box[1]) - pad * 2)
        draw.rectangle([x, top, min(image.width, x + width_needed), top + (box[3] - box[1]) + pad * 2],
                       fill=(10, 14, 18))
        draw.text((x + pad - box[0], top + pad - box[1]), text, fill=color, font=font)
    return image


# ---------------------------------------------------------------- بلوک‌ها
AREA_SLACK = 2.0        # تحمل چند پیکسلی وقتی کادر شکل باید کادر متن را در بر بگیرد
AREA_MAX_WIDTH_RATIO = 8.0    # کادر شکل نباید بی‌اندازه پهن‌تر از کادر متن باشد
# متن OCR کم‌وضوح می‌تواند فقط چند پیکسل ارتفاع داشته باشد؛ محدودیت‌های قبلی
# (۱۰ برابر ارتفاع و ۴۰ برابر مساحت) بالن واقعی را حذف می‌کردند و قلم را ریز می‌کردند.
# این حدها هنوز کادرهای بسیار بزرگ/اشتباه را رد می‌کنند، اما بالن با متن کوچک را می‌پذیرند.
AREA_MAX_HEIGHT_RATIO = 36.0
AREA_MAX_RATIO = 100.0
# ناحیهٔ درونِ حروفِ کمیکِ دورخط‌دار گاهی بسته می‌شود و شبیه یک بالن کوچک دیده می‌شود.
# یک بالن واقعی باید بیشترِ کادر خط OCR را در بر بگیرد؛ در غیر این صورت خط، بیرون بالن است.
MIN_LINE_COVERAGE = 0.65
OUTSIDE_GROUP_GAP = 1.8  # فاصلهٔ عمودی مجاز (برابر ارتفاع خط) برای یک بلوک بیرون بالن
OUTSIDE_GROUP_MAX_GAP = 220  # سقف مطلق فاصله؛ از گرفتن نیمهٔ صفحه در یک بلوک جلوگیری می‌کند


def _line_box(line) -> tuple[float, float, float, float] | None:
    """کادر یک خط OCR به شکل (بالا، پایین، چپ، راست) یا None اگر معتبر نباشد."""
    quad = line.get("quad") if isinstance(line, dict) else None
    try:
        points = [[float(point[0]), float(point[1])] for point in quad]
    except (TypeError, ValueError):
        return None
    if len(points) != 4 or not all(math.isfinite(value) for point in points for value in point):
        return None
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return min(ys), max(ys), min(xs), max(xs)


def _line_coverage(region_box, line_box) -> float:
    """سهمی از کادر OCR خط که داخل ناحیهٔ تشخیص‌داده‌شده قرار گرفته است.

    `region_box` به شکل (چپ، بالا، راست، پایین) و `line_box` خروجی `_line_box`
    یعنی (بالا، پایین، چپ، راست) است. بالن باید متن را در بر بگیرد؛ تکه‌ای از
    فضای سفیدِ داخل یک حرف معمولاً فقط چند درصد خط را پوشش می‌دهد.
    """
    if line_box is None:
        return 0.0
    top, bottom, left, right = line_box
    area = max(0.0, right - left) * max(0.0, bottom - top)
    if area <= 0:
        return 0.0
    region_left, region_top, region_right, region_bottom = region_box
    width = max(0.0, min(right, region_right) - max(left, region_left))
    height = max(0.0, min(bottom, region_bottom) - max(top, region_top))
    return width * height / area


def _cluster(numbers: list[int], by_number: dict) -> list[list[int]]:
    """خطوط بیرون بالن را به بلوک‌های نزدیک به هم می‌شکند (هر افکت جدا)."""
    ordered = sorted(numbers, key=lambda number: (
        (_line_box(by_number[number]) or (0, 0, 0, 0))[0],
        (_line_box(by_number[number]) or (0, 0, 0, 0))[2]))
    clusters: list[list[int]] = []
    for number in ordered:
        box = _line_box(by_number[number])
        target = None
        best_gap = float("inf")
        if box is not None:
            for cluster in clusters:
                previous = _line_box(by_number[cluster[-1]])
                if previous is None:
                    continue
                if _is_pure_sfx_line(number, by_number) != _is_pure_sfx_line(cluster[-1], by_number):
                    continue
                height = max(1.0, previous[1] - previous[0], box[1] - box[0])
                gap = box[0] - previous[1]
                overlap = min(box[3], previous[3]) - max(box[2], previous[2])
                # Nearby vertical lines in the SAME column can form a paragraph.
                # Same-row or distant columns must never become a page-wide box.
                narrower = max(1.0, min(box[3] - box[2], previous[3] - previous[2]))
                if (box[0] >= previous[0] + height * 0.35
                        and gap <= height * OUTSIDE_GROUP_GAP
                        and abs(gap) <= OUTSIDE_GROUP_MAX_GAP
                        and overlap / narrower >= 0.25
                        and abs(gap) < best_gap):
                    target, best_gap = cluster, abs(gap)
        if target is None:
            clusters.append([number])
        else:
            target.append(number)
    return clusters


def _block(numbers: list[int], by_number: dict, kind: str, bbox: list, fill: float = 1.0) -> dict:
    """یک بلوک ترجمه؛ کادر خروجی همیشه به شکل [چپ، بالا، راست، پایین] است.

    کادر تشخیص بالن [x, y, w, h] است و کادر خطوط [چپ، بالا، راست، پایین]؛ اگر این
    دو مستقیم با هم ترکیب شوند، عرض/ارتفاع متن غلط می‌شود و ترجمه جای خودش نمی‌نشیند.

    `bbox` جای *متن* است (برای ترتیب و مرجع)، و `area` کل فضای *شکلِ* بالن داخل
    همان کادر. اندازهٔ قلم بر اساس `area` انتخاب می‌شود؛ وگرنه قلم به ارتفاع
    متن اصلی (که معمولاً یک یا دو خط نازک است) محدود می‌شد و ناگهان خیلی ریز
    درمی‌آمد.
    """
    meta = BUBBLE_TYPES.get(kind, BUBBLE_TYPES["unknown"])

    def _rotation_of(number: int) -> float:
        line = by_number.get(number)
        try:
            return float(line.get("rotation") or 0) if isinstance(line, dict) else 0.0
        except (TypeError, ValueError):
            return 0.0

    # متن عمودی (۹۰ درجه): اگر بیشتر خطوطِ بلوک چرخیده‌اند، کل بلوک چرخیده است؛
    # ترتیب خواندنش هم از بالا به پایین است، نه چپ به راست.
    turned = [value for value in (_rotation_of(number) for number in numbers) if abs(value) >= 45]
    rotation = turned[0] if turned and len(turned) * 2 >= len(numbers) else 0.0
    if rotation:
        ordered = sorted(numbers, key=lambda number: (
            (_line_box(by_number[number]) or (0, 0, 0, 0))[1],
            (_line_box(by_number[number]) or (0, 0, 0, 0))[0]))
    else:
        ordered = sorted(numbers, key=lambda number: (
            (_line_box(by_number[number]) or (0, 0, 0, 0))[0],
            (_line_box(by_number[number]) or (0, 0, 0, 0))[2]))
    boxes = [box for box in (_line_box(by_number[number]) for number in ordered) if box]
    box = []
    shape_box = []
    if len(bbox) == 4 and all(isinstance(value, (int, float)) for value in bbox):
        left, top, width, height = [float(value) for value in bbox]
        box = [left, top, left + width, top + height]
        shape_box = list(box)
    if boxes:
        union = [min(b[2] for b in boxes), min(b[0] for b in boxes),
                 max(b[3] for b in boxes), max(b[1] for b in boxes)]
        if not box:
            box = union
        else:
            # کادر شکلِ تشخیص‌داده‌شده گاهی حاشیهٔ اضافه یا برش دارد؛ کادر متن باید
            # در محدودهٔ خطوط خودِ متن بماند تا ترجمه جای اصلی‌اش بنشیند.
            box = [max(box[0], union[0]), max(box[1], union[1]),
                   min(box[2], union[2]), min(box[3], union[3])]
            if box[2] - box[0] < 24 or box[3] - box[1] < 24:
                box = union
    box = [round(value) for value in box]
    # فضای شکلِ بالن برای اندازهٔ قلم؛ اگر کادر متن را در بر نگیرد یا بی‌اندازه
    # بزرگ‌تر باشد (تشخیص نادرست)، نادیده گرفته می‌شود.
    area = None
    if box and len(shape_box) == 4:
        shape_width = shape_box[2] - shape_box[0]
        shape_height = shape_box[3] - shape_box[1]
        text_width = max(1.0, box[2] - box[0])
        text_height = max(1.0, box[3] - box[1])
        text_area = text_width * text_height
        contains_text = (shape_box[0] <= box[0] + AREA_SLACK and shape_box[1] <= box[1] + AREA_SLACK
                         and shape_box[2] >= box[2] - AREA_SLACK and shape_box[3] >= box[3] - AREA_SLACK)
        if (shape_width > 8 and shape_height > 8 and contains_text
                and shape_width / text_width <= AREA_MAX_WIDTH_RATIO
                and shape_height / text_height <= AREA_MAX_HEIGHT_RATIO
                and (shape_width * shape_height) / text_area <= AREA_MAX_RATIO):
            area = [round(value) for value in shape_box]
    text = " ".join(str(by_number[number].get("text", "")).strip() for number in ordered).strip()
    block = {
        "lines": ordered,
        "text": text,
        "kind": kind,
        "kindLabel": meta["label"],
        "tone": meta.get("tone", ""),
        "fonts": meta["fonts"],
        "bbox": box,
        # کادر شکل (بالن) برای اندازهٔ قلم؛ None یعنی فقط کادر متن در دست است.
        "area": area,
        # نسبت مساحت شکل به کادرش؛ برای شکل‌های دندانه‌دار متن باید جمع‌تر بنشیند.
        "fill": fill,
    }
    if rotation:
        # چرخش متن اصلی؛ متن فارسی هم باید همان‌طور (عمودی) درج شود.
        block["rotation"] = rotation
    return block


def blocks(document: dict, lines: list) -> list[dict]:
    """هر بالن را یک بلوک متنی می‌کند؛ متن خطوط همان بالن با هم می‌آید.

    ترجمه و رندر بر پایهٔ همین بلوک‌ها انجام می‌شود تا هر بالن یک متن فارسی بگیرد،
    نه یک ترجمه برای هر خط. اگر تشخیص بالن انجام نشده باشد یا خطی در هیچ بالنی
    نباشد، همان خط یک بلوک مستقل می‌شود.
    """
    by_number = {}
    for index, line in enumerate(lines, 1):
        if isinstance(line, dict) and not is_cjk_art_line(line):
            by_number[index] = line
    result: list[dict] = []
    seen: set[int] = set()

    def emit(numbers: list[int], kind: str, bbox: list, fill: float = 1.0) -> None:
        """ناحیهٔ پیداشده را به بلوک ترجمه تبدیل می‌کند و خطوط تبلیغاتی را جدا می‌گذارد.

        متن و واترمارک گاهی آن‌قدر نزدیک‌اند که OCR هر دو را در یک ناحیه می‌آورد؛
        اگر یک خط تبلیغاتی داخل بلوک دیالوگ بیفتد، کل بلوک «تبلیغاتی» شمرده می‌شد
        و دیالوگ ترجمه نمی‌شد. پس خطوط تبلیغاتی بلوک مستقل خودشان را می‌گیرند.
        """
        story: list[int] = []
        promo: list[int] = []
        for number in numbers:
            target = promo if is_promotional(by_number[number].get("text", "")) else story
            target.append(number)
        # خطوط دیالوگِ چسبیده به خط تبلیغاتی (فاصلهٔ عمودی نزدیک صفر و هم‌عرض) ادامهٔ
        # همان نوشتهٔ واترمارک‌اند؛ مثل «YOU CAN READ THE CHAPTER ON:» بالای آدرس سایت.
        promo_boxes = {number: _line_box(by_number[number]) for number in promo}
        absorbed = True
        while absorbed and story:
            absorbed = False
            for number in list(story):
                box = _line_box(by_number[number])
                if box is None:
                    continue
                for promo_box in promo_boxes.values():
                    if promo_box is None:
                        continue
                    gap = max(box[0] - promo_box[1], promo_box[0] - box[1])
                    overlap = min(box[3], promo_box[3]) - max(box[2], promo_box[2])
                    narrower = max(1.0, min(box[3] - box[2], promo_box[3] - promo_box[2]))
                    if gap <= 3 and overlap / narrower >= 0.6:
                        story.remove(number)
                        promo.append(number)
                        promo_boxes[number] = box
                        absorbed = True
                        break
                if absorbed:
                    break
        # واترمارک سدّ بلوک است: خطوط داستانی بالای آن و پایین آن هرگز در یک
        # بلوک جمع نمی‌شوند و خطوط واترمارک همیشه کادر تنگ خودشان را دارند.
        segments: list[list[int]] = []
        if story:
            promo_boxes = [box for box in (_line_box(by_number[n]) for n in promo) if box]
            ordered_story = sorted(story, key=lambda n: (
                (_line_box(by_number.get(n)) or (0, 0, 0, 0))[0],
                (_line_box(by_number.get(n)) or (0, 0, 0, 0))[2],
            ))
            current_segment: list[int] = []
            for number in ordered_story:
                line_box = _line_box(by_number.get(number))
                if current_segment and line_box is not None:
                    previous = _line_box(by_number.get(current_segment[-1]))
                    if previous is not None:
                        for promo_box in promo_boxes:
                            top, bottom, left, right = promo_box
                            if previous[1] - 2 <= top and bottom <= line_box[0] + 2:
                                if min(previous[3], right, line_box[3]) - max(previous[2], left, line_box[2]) > 0:
                                    segments.append(current_segment)
                                    current_segment = []
                                    break
                current_segment.append(number)
            if current_segment:
                segments.append(current_segment)
        for segment in segments:
            result.append(_block(segment, by_number, kind, bbox if len(segments) == 1 else [], fill))
        if promo:
            result.append(_block(promo, by_number, "promo", []))

    for bubble in (document or {}).get("bubbles", []):
        numbers = [number for number in bubble.get("lines", []) if number in by_number]
        numbers = [number for number in numbers if number not in seen]
        if not numbers:
            continue
        seen.update(numbers)
        if bubble.get("kind") == "outside":
            for cluster in _cluster(numbers, by_number):
                for group in _partition_sfx_groups(cluster, by_number):
                    emit(group, "outside", [])
        else:
            features = bubble.get("features") or {}
            for sfx_group in _partition_sfx_groups(numbers, by_number):
                subgroups = _partition_bubble_lines(sfx_group, by_number)
                is_multi = len(subgroups) > 1
                for group in subgroups:
                    group_bbox = [] if is_multi else (bubble.get("bbox") or [])
                    emit(group, bubble.get("kind", "unknown"), group_bbox,
                         float(features.get("solidity") or 1.0))
    for number in sorted(set(by_number) - seen):
        emit([number], "unknown", [])

    def order(item: dict):
        box = item["bbox"]
        if len(box) == 4:
            return (box[1], box[0])
        first = _line_box(by_number[item["lines"][0]]) if item["lines"] else None
        return (first[0], first[2]) if first else (0.0, 0.0)

    result.sort(key=order)
    for index, item in enumerate(result, 1):
        item["number"] = index
    return result


# ---------------------------------------------------------------- متن بی‌معنی (نه کلمه)
# OCR روی هنر/افکت صوتی چیزهایی مثل «Q»، «兰存»، «SSMASN» یا «%» می‌خواند. این‌ها کلمه
# نیستند و ترجمه‌شان فقط متن خراب روی تصویر می‌گذارد؛ پس از فهرست ترجمه کنار گذاشته می‌شوند
# و دست‌نخورده روی تصویر می‌مانند.
_SHORT_OK = {
    "I", "A", "NO", "OK", "OH", "AH", "UH", "UM", "EH", "HA", "HI", "HE", "HM", "HU", "SO", "GO", "MY", "ME",
    "WE", "IT", "IF", "IN", "IS", "AS", "AT", "BE", "BY", "DO", "UP", "US", "OR", "ON", "OF", "TO", "OW",
}
_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]")
_LATIN = re.compile(r"[A-Za-z]")
_ODD = re.compile(r"[<>{}|\^`_=+*#@\[\]]")


def is_junk_text(text: str, confidence: float | None = None) -> bool:
    """آیا این متن کلمهٔ واقعی نیست و نباید ترجمه/پاک‌سازی شود؟"""
    value = (text or "").strip()
    if not value:
        return True
    if is_promotional(value):
        return False
    letters = _LATIN.findall(value)
    # خط/هانگول/کانا بدون متن لاتین: نوشتهٔ داخل هنر، نه دیالوگ.
    if _CJK.search(value) and len(letters) < 3:
        return True
    # فقط عدد و نشانه («%»، «20»، «?!»، «...»): چیزی برای ترجمه نیست.
    if not letters:
        return True
    words = re.findall(r"[A-Za-z]+", value)
    if len(letters) < 3 and "".join(words).upper() not in _SHORT_OK:
        return True
    # نویز نشانه‌ای («SAW>»، «.i)»).
    if len(_ODD.findall(value)) >= 1 and len(letters) <= 6:
        return True
    if confidence is not None:
        # اگر کلمه در لیست کلمات رایج دیالوگ، واکه‌های گفتگو (مثل Ugh/Ah/Oh) یا صداواژه‌ها باشد
        # یا جزو کلمات کوتاه مجاز باشد، با اطمینان پایین فیلتر نمی‌شود
        val_lower = value.lower()
        words_lower = [w.lower() for w in words]
        is_recognized = (
            val_lower in BUBBLE_DIALOGUE_VOCALIZATIONS
            or val_lower in COMMON_DIALOGUE_WORDS
            or val_lower in SFX_WORDS
            or any(w in BUBBLE_DIALOGUE_VOCALIZATIONS or w in COMMON_DIALOGUE_WORDS or w in SFX_WORDS for w in words_lower)
            or "".join(words).upper() in _SHORT_OK
        )
        if not is_recognized:
            # اطمینان پایین روی متن کوتاه یعنی تقریباً حتماً خواندنِ اشتباهِ هنر است.
            if confidence < 0.62 and len(letters) <= 8:
                return True
            if len(words) == 1 and len(letters) <= 10 and confidence < 0.8:
                return True
    return False


# ------------------------------------------------ صداواژه‌ها و افکت‌های صوتی (SFX)
# کلماتی مثل slurp, gulp (قورت دادن/هورت کشیدن)، cough, sneeze (سرفه/عطسه)، haha (خنده)،
# sigh, gasp (نفس/آه) و افکت‌های صوتی ضربه/محیطی که نباید به عنوان متن گفتگو ترجمه شوند
# و باید دست‌نخورده روی نقاشی باقی بمانند.
SFX_WORDS = {
    # خوردن، نوشیدن و قورت دادن
    "slurp", "slurf", "slurr", "gulp", "gulr", "gulf", "glup", "glub", "sip", "munch",
    "crunch", "chew", "chomp", "nom", "burp", "glug", "gurgle", "swallow", "slosh",
    # سرفه، عطسه، گلو و نفس
    "cough", "koff", "coff", "ahem", "sneeze", "achoo", "atchoo", "sniff", "snort", "hic", "hiccup",
    "gasp", "pant", "wheeze", "phew", "whew", "sigh", "yawn", "huff", "puff", "gargle",
    "snore", "purr", "growl", "grr", "grrr", "shh", "shhh", "squeal", "roar", "howl", "snarl", "whine",
    # خنده و پوزخند
    "haha", "hahaha", "hehe", "hehehe", "kuku", "kukuku", "fufu", "fufufu",
    "chuckle", "giggle", "snicker", "pfft", "pff", "bwahaha", "wahaha", "muahaha", "cackle",
    # حرکات بدنی و واکنش‌های حسی کمیک
    "shiver", "tremble", "twitch", "flinch", "shudder", "blink", "stare", "glare",
    "peek", "nod", "nodd", "nodding", "noo", "nooo", "noooo", "ooo", "oooo", "shrug", "smirk", "sob", "whimper", "groan", "grunt", "tsk", "tch",
    "gah", "ack", "gahh", "urgh", "argh", "ugh", "eek", "kya", "eep", "gawd",
    "trudge", "trudgetrudge", "plod", "clomp", "stomp",
    "stagger", "stager", "suiagcer", "swagger", "slagger", "totter", "wobble", "sway", "jolt",
    # لغزش، سر خوردن و کشیده شدن
    "srk", "srrk", "srrrk", "srks", "srrks", "skrr", "skrk", "ssrk",
    "shf", "shff", "shfff", "shhff", "shhhf",
    # حرکت سریع دست، پرتاب و پرش
    "fwip", "fwipp", "fwwip", "thwip", "thwipp", "fwp", "fip", "whuff", "whuf", "flump",
    # جهت و نگاه
    "lookup", "look-up",
    # ضربه، برخورد و صداهای محیطی
    "boom", "bang", "crash", "thud", "smack", "slam", "clatter", "chter", "chatter", "uter", "ulter", "rustle", "rumble",
    "click", "clack", "clink", "tap", "taptap", "tak", "taktak", "thak", "drip", "splash", "sizzle", "whoosh",
    "swish", "swoosh", "fwoosh", "zap", "buzz", "crackle", "squeak", "creak", "screech", "shriek", "snap",
    "rattle", "thump", "bump", "bonk", "wham", "plop", "ding", "dong", "vroom", "stagger", "dash", "woosh",
    "clank", "clankclank", "clunk", "clunkclunk", "clackclack", "clickclack", "tick", "tock", "ticktock",
    "thwack", "whack", "slap", "pat", "patpat", "plink", "plonk", "chug", "chugchug",
}

# کلمات رایج انگلیسی در دیالوگ‌ها و داستان‌ها که هرگز نباید خطای املایی صداواژه شمرده شوند
COMMON_DIALOGUE_WORDS = {
    # کلمات پرسشی و ربطی
    "what", "when", "where", "which", "while", "whose", "why", "how", "that", "this", "then", "them", "they",
    # ضمایر و صفات اشاره/شخصی
    "i", "me", "my", "mine", "you", "your", "yours", "he", "him", "his", "she", "her", "hers", "it", "its",
    "we", "us", "our", "ours", "they", "them", "their", "theirs", "there", "these", "those",
    "each", "every", "some", "such", "much", "many", "more", "most",
    "other", "another", "thing", "things", "someone", "something", "anyone", "anything", "everyone", "everything",
    "nothing", "myself", "yourself", "himself", "herself", "itself", "ourselves", "themselves",
    # افعال کمکی و ربطی
    "am", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had",
    "do", "does", "did", "done", "can", "could", "will", "would", "shall", "should", "may", "might", "must",
    # افعال و کلمات پرکاربرد دیالوگ
    "wait", "want", "went", "well", "with", "without", "within", "here", "hear", "heard",
    "help", "head", "hand", "hands", "hold", "take", "make", "know", "knew", "look", "like", "love", "live", "life",
    "dead", "kill", "stop", "step", "stay", "stand", "shut", "open", "door", "room", "back", "away", "down", "over",
    "under", "again", "never", "always", "maybe", "please", "sorry", "thank", "thanks", "hello", "good", "great",
    "fine", "come", "came", "call", "told", "tell", "talk", "said", "say", "seem", "meet", "move", "seen", "send",
    "sent", "true", "real", "sure", "right", "wrong", "left", "find", "found", "feel", "felt", "give", "gave",
    "keep", "kept", "lost", "lose", "need", "pass", "read", "work", "word", "words", "world", "girl", "lady",
    "lord", "king", "queen", "prince", "sir", "guy", "guys", "man", "men", "woman", "women", "boy", "kid", "kids",
    "child", "children", "friend", "friends", "enemy", "enemies", "mind", "soul", "body", "heart", "blood", "eyes",
    "face", "voice", "sound", "just", "even", "also", "very", "really", "already", "still", "ever", "only", "own",
    "both", "either", "neither", "because", "although", "though", "since", "until", "before", "after", "between",
    "among", "through", "during", "about", "above", "below", "along", "across", "behind", "beyond", "inside",
    "outside", "around", "damn", "shit", "fuck", "bitch", "bastard", "shot", "wall", "walk",
}


def _is_one_edit_from_sfx(w: str) -> bool:
    """آیا کلمه با خطای ۱ حرفی OCR به یکی از صداواژه‌ها می‌رسد؟ (مثل gulr -> gulp)"""
    if len(w) < 4:
        return False
    if w in COMMON_DIALOGUE_WORDS:
        return False
    for sfx in SFX_WORDS:
        if abs(len(w) - len(sfx)) > 1:
            continue
        if len(w) == len(sfx):
            diffs = sum(c1 != c2 for c1, c2 in zip(w, sfx))
            if diffs <= 1:
                return True
        elif len(w) == len(sfx) + 1:
            for i in range(len(w)):
                if w[:i] + w[i + 1:] == sfx:
                    return True
        elif len(w) + 1 == len(sfx):
            for i in range(len(sfx)):
                if sfx[:i] + sfx[i + 1:] == w:
                    return True
    return False


PERSIAN_SFX_WORDS = {
    "خرخر", "خر خر", "خر‌خر", "تاک", "تلق", "تلق تلق", "تلق‌تلق",
    "سویاگر", "تق", "تق تق", "تق‌تق", "هیس", "شترق", "گرومب",
    "بوم", "فیش", "پوف", "هوم", "اوخ", "تیک", "تاک تاک",
}

ACTION_SFX_PHRASES = {
    "look up", "look-up", "lookup",
    "look down", "look-down",
    "turn around", "turn back",
    "step back", "step up",
    "nod nod",
}

# تابلوها، برچسب‌های ساختمانی، علائم محیطی و نوشته‌های معماری بیرون از حباب
SIGNAGE_WORDS = {
    "police", "section", "exit", "entry", "entrance", "emergency",
    "caution", "warning", "danger", "stop", "hospital", "hotel",
    "motel", "cafe", "coffee", "restaurant", "store", "shop", "mart",
    "supermarket", "bank", "station", "subway", "metro", "elevator",
    "escalator", "restroom", "toilet", "wc", "office", "dept", "department",
    "zone", "gate", "terminal", "floor", "lobby", "block", "sector",
    "corridor", "hall", "plaza", "center", "centre", "avenue", "street",
    "row", "labor", "labour", "corp", "co", "ltd", "inc", "tower", "lane", "road",
    "dr", "drive", "blvd", "way", "inn", "bar", "pub", "brand", "label",
    "market", "bldg", "building", "level", "apt", "apartment", "city",
    "company", "club", "pharmacy", "clinic", "cinema", "theatre", "theater",
    "post", "room", "suite", "unit",
    "flame", "endure", "endures", "billboard", "neon", "sign", "ad", "ads",
}


def is_environmental_sign(text: str, kind: str, item: dict | None = None) -> bool:
    """تابلوها و نشانه‌های محیطی روی دیوار/ساختمان (مثل POLICE یا SECTION B یا VIC LABOR) که خارج حباب دیالوگ‌اند.

    تنها متن‌های کوچک و کوتاه تابلو شمرده می‌شوند. کپشن‌های بزرگ داستانی (مثل
    «HUMANITY'S TOP PROFESSIONALS..») نباید فقط به‌خاطر وجود کلمه‌ای مثل STOP
    حذف شوند؛ اندازهٔ بلوک در همین تابع بررسی می‌شود.
    """
    if is_promotional(text):
        return False
    if kind not in ("outside", "unknown", "square"):
        return False
    raw = (text or "").strip()
    if any(c in raw for c in ("?", "!")):
        return False
    # OCR گاهی «'S» را به کلمهٔ بعد می‌چسباند («HUMANITY'STOP») و بدین ترتیب
    # کلمهٔ STOP جعلی می‌سازد؛ پیش از توکن‌بندی جدا می‌شود.
    normalized = re.sub(r"['’]s(?=[A-Za-z])", "'s ", raw, flags=re.IGNORECASE)
    words = re.findall(r"[A-Za-z]+", normalized)
    if not words:
        return False
    # دروازهٔ اندازه: متن بزرگ/بلند کپشن یا دیالوگ است، نه تابلوی محیطی.
    if item:
        bbox = item.get("bbox") or []
        if len(bbox) == 4:
            try:
                box_width = abs(float(bbox[2]) - float(bbox[0]))
                box_height = abs(float(bbox[3]) - float(bbox[1]))
            except (TypeError, ValueError):
                box_width = box_height = 0.0
            if box_height > 96 or box_width > 420:
                return False
    # کلمات تک مثل POLICE یا SECTION یا ROW
    if len(words) == 1 and words[0].lower() in SIGNAGE_WORDS:
        return True
    # عبارات کوتاه حداکثر ۳ کلمه‌ای که دارای کلمه تابلو/محیطی هستند (مثل SECTION B یا POLICE STATION یا VIC LABOR)
    if len(words) <= 3:
        lowers = [w.lower() for w in words]
        if any(w in SIGNAGE_WORDS for w in lowers):
            if not any(w in COMMON_DIALOGUE_WORDS and w not in SIGNAGE_WORDS for w in lowers):
                return True
    return False


def is_cjk_art_line(line: dict) -> bool:
    """خطِ نقاشی/عنوان چینی-کره‌ای-ژاپنی که ترجمه نمی‌شود.

    این خطوط اگر در گروه‌بندی بمانند، کادر بلوک را تا بالای صفحه کش می‌دهند و
    متن انگلیسی روی آن‌ها هم گم می‌شود؛ پیش از ساخت بلوک کنار گذاشته می‌شوند.
    """
    if not isinstance(line, dict):
        return False
    text = str(line.get("text") or "").strip()
    if not text or is_promotional(text):
        return False
    return bool(_CJK.search(text)) and len(_LATIN.findall(text)) < 3


def is_distant_background_text(item: dict, lines: list) -> bool:
    """متن‌های بسیار ریز، دوردست، برچسب‌ها و تابلوهای ساختمانی در پس‌زمینه که خارج از هرگونه حباب گفتگو قرار دارند."""
    text = (item.get("text") or "").strip()
    if not text or is_promotional(text):
        return False
    kind = item.get("kind", "unknown")
    # دیالوگ‌های درون حباب یا بلوک‌های نامشخص هرگز به عنوان تابلو/پس‌زمینه دوردست حذف نمی‌شوند
    if kind != "outside":
        return False
    if any(c in text for c in ("?", "!")):
        return False
    words = re.findall(r"[A-Za-z]+", text)
    if not words:
        return False
    lowers = [w.lower() for w in words]
    if any(w in COMMON_DIALOGUE_WORDS for w in lowers):
        return False
    if any(w.upper() in _SHORT_OK for w in words):
        return False
    has_signage = any(w in SIGNAGE_WORDS for w in lowers)
    if "..." in text and not has_signage:
        return False
    bbox = item.get("bbox") or []
    if len(bbox) == 4:
        w = max(0, bbox[2] - bbox[0])
        h = max(0, bbox[3] - bbox[1])
        # اگر کلمات تابلو یا برچسب ساختمانی در متن باشد و متن کوتاه باشد (<= 4 کلمه)
        if has_signage and len(words) <= 4:
            if h <= 65 and w <= 380:
                return True
    return False


def is_sfx_text(text: str) -> bool:
    """آیا این متن یک صداواژه، افکت صوتی یا صدای بدنی (SFX) است؟"""
    raw = (text or "").strip()
    if not raw:
        return False
    phrase_clean = re.sub(r"[\s*!.,\-_/]+", " ", raw.lower()).strip()
    if phrase_clean in ACTION_SFX_PHRASES:
        return True
    parts = phrase_clean.split()
    if len(parts) >= 2 and len(parts) % 2 == 0:
        half = len(parts) // 2
        if parts[:half] == parts[half:] and " ".join(parts[:half]) in ACTION_SFX_PHRASES:
            return True

    # صفرهای پی‌درپی کمیک مثل NOO 000 یا 000 که نمایانگر حباب صدا یا کشیدگی صدا هستند
    cleaned_sfx = re.sub(r"\b0+\b", lambda m: "o" * len(m.group(0)), raw)
    words = re.findall(r"[A-Za-z]+", cleaned_sfx)
    if not words:
        persian_clean = re.sub(r"[\s*!.,،؛؟?\-_/]+", " ", raw).strip()
        if persian_clean in PERSIAN_SFX_WORDS:
            return True
        return False

    for word in words:
        w = word.lower()
        if w in COMMON_DIALOGUE_WORDS:
            return False
        if w in SFX_WORDS:
            continue
        # حذف تکرار کشیدهٔ حروف: sluuuurp -> slurp, haaaaha -> haha
        collapsed = re.sub(r"(.)\1+", r"\1", w)
        if collapsed in COMMON_DIALOGUE_WORDS:
            return False
        if collapsed in SFX_WORDS:
            continue
        # تکرار الگوهای خنده: hahahaha, hehehe, kukuku
        if re.fullmatch(r"(ha|he|ku|fu|ah|oh)+", w) and len(w) >= 4:
            continue
        # خطاهای املایی OCR روی کلمات افکت صوتی (مثل gulr به‌جای gulp)
        if _is_one_edit_from_sfx(w) or _is_one_edit_from_sfx(collapsed):
            continue
        return False
    return True


def _is_pure_sfx_line(number: int, by_number: dict) -> bool:
    line = by_number.get(number)
    if not isinstance(line, dict):
        return False
    text = line.get("text", "")
    if not is_sfx_text(text):
        return False
    # خنده‌های بیانی شخصیت‌ها (مثل Haha!) جزو دیالوگ هستند، نه افکت صوتی محض
    return not bool(re.fullmatch(r"[\s*]*(ha|he|ku|fu|ah|oh)+[\s*!.]*", text, re.I))


def _partition_sfx_groups(numbers: list[int], by_number: dict) -> list[list[int]]:
    """خطوط افکت صوتی (SFX) را از خطوط عادی جدا می‌کند تا هرگز در یک متن به هم نچسبند."""
    if len(numbers) <= 1:
        return [numbers] if numbers else []
    sfx_flags = [_is_pure_sfx_line(n, by_number) for n in numbers]
    if all(sfx_flags) or not any(sfx_flags):
        return [numbers]
    groups: list[list[int]] = []
    current: list[int] = []
    current_is_sfx: bool | None = None
    for n in numbers:
        is_sfx = _is_pure_sfx_line(n, by_number)
        if current_is_sfx is None or is_sfx == current_is_sfx:
            current.append(n)
            current_is_sfx = is_sfx
        else:
            if current:
                groups.append(current)
            current = [n]
            current_is_sfx = is_sfx
    if current:
        groups.append(current)
    return groups


def _partition_bubble_lines(numbers: list[int], by_number: dict) -> list[list[int]]:
    """خطوط درون یک بالن بزرگ یا حباب‌های چندبخشی به هم چسبیده را به بخش‌های مجزا می‌شکند.

    گاهی دو یا چند حباب به هم چسبیده‌اند یا یک حباب چندبخشی (چند لاله/لوب) است.
    در این حالت فاصلهٔ عمودی خط پایانی بخش اول تا خط اول بخش دوم خیلی بیشتر از
    فاصله‌سطر عادیِ داخل یک دیالوگ است (معمولاً ۱٫۳۵ تا ۲ برابر ارتفاع خط).
    اگر این‌ها یک بلوک شوند، متن به هم می‌ریزد و از حباب بیرون می‌زند (اسلاید ۲).
    با تفکیک این خطوط، هر بخش کادر متنی و ترجمهٔ تمیز و مستقل خود را می‌گیرد.
    """
    if len(numbers) <= 1:
        return [numbers] if numbers else []
    ordered = sorted(numbers, key=lambda n: (
        (_line_box(by_number.get(n)) or (0, 0, 0, 0))[0],
        (_line_box(by_number.get(n)) or (0, 0, 0, 0))[2],
    ))
    subgroups: list[list[int]] = []
    current_group: list[int] = [ordered[0]]
    for i in range(len(ordered) - 1):
        curr_num = ordered[i]
        next_num = ordered[i + 1]
        b1 = _line_box(by_number.get(curr_num))
        b2 = _line_box(by_number.get(next_num))
        if b1 is None or b2 is None:
            current_group.append(next_num)
            continue
        h1 = max(1.0, b1[1] - b1[0])
        h2 = max(1.0, b2[1] - b2[0])
        h_ref = (h1 + h2) / 2.0
        gap_y = b2[0] - b1[1]
        overlap_x = min(b1[3], b2[3]) - max(b1[2], b2[2])
        min_w = max(1.0, min(b1[3] - b1[2], b2[3] - b2[2]))

        is_split = False
        # ۱. فاصلهٔ عمودی زیاد بین آخرین خط بخش قبل و اولین خط بخش بعد
        if gap_y >= max(20.0, 1.35 * h_ref):
            is_split = True
        # ۲. جابه‌جایی افقی کامل ستون‌ها به همراه جدایی عمودی
        elif overlap_x <= 0 and gap_y >= 0.4 * h_ref:
            is_split = True
        # ۳. همپوشانی افقی ناچیز همراه با فاصلهٔ عمودی در حد یک خط
        elif (overlap_x / min_w) < 0.2 and gap_y >= 1.0 * h_ref:
            is_split = True

        if is_split:
            subgroups.append(current_group)
            current_group = [next_num]
        else:
            current_group.append(next_num)
    if current_group:
        subgroups.append(current_group)
    return subgroups


# اصوات، ناله‌ها، واکنش‌های بیانی و تک‌واژه‌های درون حباب که دیالوگ کاراکتر محسوب می‌شوند
BUBBLE_DIALOGUE_VOCALIZATIONS = {
    "urgh", "argh", "ugh", "uggh", "ugghh", "ack", "gah", "gahh", "tsk", "tch", "phew", "whew",
    "gasp", "sigh", "eek", "kya", "eep", "groan", "grunt", "ouch", "ah", "ahh", "oh",
    "ohh", "eh", "ehh", "huh", "hm", "hmm", "hmmm", "huff", "puff", "pfft", "gawd",
    "whoa", "woah", "damn", "dang", "ha", "haha", "hehe", "kuku", "fufu",
}


def drop_junk_blocks(block_list: list, lines: list, filter_sfx: bool = True) -> list:
    """بلوک‌هایی که همهٔ خطوطشان بی‌معنی‌اند کنار گذاشته می‌شوند (شماره‌گذاری بعداً دوباره ساخته می‌شود)."""
    kept = []
    for item in block_list:
        text = item.get("text", "")
        # متن تبلیغاتی، واترمارک یا آدرس سایت (حتی با فونت ریز یا در حاشیهٔ تصویر) باید حفظ شود
        # تا در بخش «مدیریت واترمارک» با moonb.ir جایگزین یا طبق تنظیم کاربر حذف شود.
        if is_promotional(text):
            kept.append(item)
            continue
        scores = []
        for number in item.get("lines") or []:
            if 1 <= number <= len(lines):
                value = lines[number - 1].get("confidence")
                if isinstance(value, (int, float)):
                    scores.append(float(value))
        confidence = sum(scores) / len(scores) if scores else None
        text = item.get("text", "")
        if is_junk_text(text, confidence):
            continue
        kind = item.get("kind", "unknown")
        # تابلوها و علائم محیطی بیرون حباب (مثل POLICE، SECTION B، VIC LABOR) نباید وارد دیالوگ شوند
        if is_environmental_sign(text, kind, item):
            continue
        # نوشته‌های بسیار ریز و دوردست در پس‌زمینه بیرون حباب فیلتر می‌شوند
        if is_distant_background_text(item, lines):
            continue
        # صداواژه‌ها و افکت‌های صوتی:
        # اگر filter_sfx غیرفعال باشد، تمام افکت‌های صوتی برای مدیریت توسط کاربر در لیست باقی می‌مانند.
        if filter_sfx and is_sfx_text(text):
            words = set(re.findall(r"[a-z]+", text.lower()))
            is_vocalization = bool((words and words.issubset(BUBBLE_DIALOGUE_VOCALIZATIONS)) or
                                   re.fullmatch(r"[\s*]*(ha|he|ku|fu|ah|oh|eh|hm)+[\s*!.]*", text, re.I))
            if kind not in ("outside", "unknown") and is_vocalization:
                kept.append(item)
                continue
            if kind in ("outside", "unknown", "shout", "square"):
                continue
            if not re.fullmatch(r"[\s*]*(ha|he|ku|fu|ah|oh)+[\s*!.]*", text, re.I):
                continue
        kept.append(item)
    return kept
