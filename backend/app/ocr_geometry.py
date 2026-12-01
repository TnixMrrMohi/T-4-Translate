"""هندسهٔ دستی کادرهای آبی (هر خط OCR) روی پیش‌نمایش تشخیص.

کاربر کادر یک خط را جابه‌جا یا از هر لبه بزرگ/کوچک می‌کند تا متنی که بد تشخیص
داده شده در جای درست پاک و جای‌گذاری شود. این کادرها در فایلی جدا از
``ocr.json`` نگه داشته می‌شوند: گروه‌بندی بالن‌ها، کش ``bubbles.json``،
``ocr_revision`` و شماره‌گذاری بلوک‌ها همه بر هندسهٔ خودکار تکیه دارند و نباید
عوض شوند؛ وگرنه ترجمهٔ موجود کهنه می‌شود یا متن‌ها جای اشتباه می‌نشینند.
کادر دستی فقط جایی اعمال می‌شود که هندسه مصرف می‌شود: ماسک پاک‌سازی و رسم
پیش‌نمایش.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path

FILE_NAME = "ocr-overrides.json"
MIN_SIDE = 8
MAX_LINES = 4000


def path_for(workspace: Path) -> Path:
    return workspace / FILE_NAME


def sanitize(value, width: int, height: int) -> list[int] | None:
    """کادر مطلق [چپ، بالا، راست، پایین] را در محدودهٔ صفحه نگه می‌دارد."""
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        return None
    try:
        left, top, right, bottom = [int(round(float(item))) for item in value]
    except (TypeError, ValueError):
        return None
    left, right = sorted((left, right))
    top, bottom = sorted((top, bottom))
    if right - left < MIN_SIDE or bottom - top < MIN_SIDE:
        return None
    left, top = max(0, left), max(0, top)
    if width:
        max_x = max(MIN_SIDE, int(width) - 1)
        left = min(max_x - MIN_SIDE, left)
        right = min(max_x, right)
    if height:
        max_y = max(MIN_SIDE, int(height) - 1)
        top = min(max_y - MIN_SIDE, top)
        bottom = min(max_y, bottom)
    right = max(left + MIN_SIDE, right)
    bottom = max(top + MIN_SIDE, bottom)
    return [left, top, right, bottom]


def read(workspace: Path, width: int = 0, height: int = 0) -> dict[int, list[int]]:
    try:
        raw = json.loads(path_for(workspace).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}
    boxes = raw.get("lines") if isinstance(raw, dict) else None
    if not isinstance(boxes, dict):
        return {}
    result: dict[int, list[int]] = {}
    for key, value in boxes.items():
        try:
            number = int(key)
        except (TypeError, ValueError):
            continue
        box = sanitize(value, width, height)
        if box is not None and number > 0:
            result[number] = box
    return result


def write(workspace: Path, boxes: dict[int, list[int]]) -> dict[int, list[int]]:
    cleaned: dict[str, list[int]] = {}
    for number, value in list(boxes.items())[:MAX_LINES]:
        box = sanitize(value, 0, 0)
        if box is not None and int(number) > 0:
            cleaned[str(int(number))] = box
    target = path_for(workspace)
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text(json.dumps({"version": 1, "lines": cleaned}, ensure_ascii=False, indent=1),
                   encoding="utf-8")
    tmp.replace(target)
    return {int(key): value for key, value in cleaned.items()}


def digest(workspace: Path) -> str:
    """اثر انگشت کوتاه کادرهای دستی؛ برای کهنه‌شدن تصویر پاک‌شده."""
    try:
        raw = path_for(workspace).read_bytes()
    except OSError:
        return ""
    return hashlib.sha256(raw).hexdigest()[:12] if raw else ""


def _points(quad) -> list[tuple[float, float]] | None:
    try:
        points = [(float(point[0]), float(point[1])) for point in quad]
    except (TypeError, ValueError, IndexError):
        return None
    if len(points) != 4 or not all(math.isfinite(value) for point in points for value in point):
        return None
    return points


def line_box(line) -> list[int] | None:
    """کادر گردشدهٔ یک خط به شکل [چپ، بالا، راست، پایین]."""
    points = _points(line.get("quad")) if isinstance(line, dict) else None
    if points is None:
        return None
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return [int(round(min(xs))), int(round(min(ys))), int(round(max(xs))), int(round(max(ys)))]


def _remap(quad, box: list[int]) -> list[list[float]]:
    """چهارضلعیِ خط را داخل کادر جدید می‌نشاند؛ چرخش و شکل خط حفظ می‌شود.

    نسبت هر گوشه به کادر قبلی خط نگه داشته می‌شود، پس خطِ کج/۹۰ درجه بعد از
    جابه‌جایی هم همان شکل را دارد و فقط جایش عوض می‌شود.
    """
    left, top, right, bottom = box
    points = _points(quad)
    if points is None:
        return [[left, top], [right, top], [right, bottom], [left, bottom]]
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    span_x = max(1e-6, x1 - x0)
    span_y = max(1e-6, y1 - y0)
    return [[round(left + (x - x0) / span_x * (right - left), 2),
             round(top + (y - y0) / span_y * (bottom - top), 2)] for x, y in points]


def apply(lines: list, boxes: dict[int, list[int]]) -> list:
    """کپی خطوط با چهارضلعیِ بازنویسی‌شده؛ لیست و خطوط ورودی دست نمی‌خورند."""
    if not boxes:
        return list(lines)
    result = list(lines)
    for number, box in boxes.items():
        index = int(number) - 1
        if index < 0 or index >= len(result):
            continue
        line = result[index]
        if not isinstance(line, dict):
            continue
        result[index] = {**line, "quad": _remap(line.get("quad"), box)}
    return result


def block_boxes(lines: list, blocks: list, boxes: dict[int, list[int]]) -> dict[int, list[int]]:
    """کادر هر بلوک پس از جابه‌جایی خطوطش: اجتماع کادر مؤثر خطوط همان بلوک."""
    result: dict[int, list[int]] = {}
    for item in blocks:
        numbers = []
        for value in item.get("lines") or []:
            try:
                numbers.append(int(value))
            except (TypeError, ValueError):
                continue
        if not any(number in boxes for number in numbers):
            continue
        rects = []
        for number in numbers:
            box = boxes.get(number)
            if box is None and 0 < number <= len(lines):
                box = line_box(lines[number - 1])
            if box:
                rects.append(box)
        if not rects:
            continue
        result[int(item.get("number") or 0)] = [
            min(rect[0] for rect in rects), min(rect[1] for rect in rects),
            max(rect[2] for rect in rects), max(rect[3] for rect in rects),
        ]
    return result


def with_block_boxes(block_list: list, lines: list, boxes: dict[int, list[int]]) -> list:
    """کپی بلوک‌هایی که خط دستی دارند، با کادر به‌روزشده؛ بقیه دست‌نخورده."""
    computed = block_boxes(lines, block_list, boxes)
    if not computed:
        return block_list
    result = []
    for item in block_list:
        number = int(item.get("number") or 0)
        if number in computed:
            result.append({**item, "bbox": computed[number]})
        else:
            result.append(item)
    return result
