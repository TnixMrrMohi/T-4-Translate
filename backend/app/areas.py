"""کادرهای دستیِ ناحیهٔ پاک‌سازی برای هر بلوک (بالن).

کاربر روی پیش‌نمایش، کادر قرمز/سبز هر ناحیه را جابه‌جا یا از هر لبه کوچک/بزرگ
می‌کند. این کادرها فقط ناحیهٔ پاک‌سازی را عوض می‌کنند و چیدمان متن فارسی را
دست نمی‌زنند. فایل در پوشهٔ خود job ذخیره می‌شود تا پاک‌سازی کامل بعدی هم همان
کادر را به کار ببرد.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

FILE_NAME = "area-overrides.json"
MIN_SIDE = 8
MAX_BOXES = 9999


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
    boxes = raw.get("boxes") if isinstance(raw, dict) else None
    if not isinstance(boxes, dict):
        return {}
    result: dict[int, list[int]] = {}
    for key, value in boxes.items():
        try:
            number = int(key)
        except (TypeError, ValueError):
            continue
        box = sanitize(value, width, height)
        if box is not None:
            result[number] = box
    return result


def write(workspace: Path, boxes: dict[int, list[int]]) -> dict[int, list[int]]:
    cleaned: dict[str, list[int]] = {}
    for number, value in list(boxes.items())[:MAX_BOXES]:
        box = sanitize(value, 0, 0)
        if box is not None and len(box) == 4:
            cleaned[str(int(number))] = box
    target = path_for(workspace)
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text(json.dumps({"boxes": cleaned}, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(target)
    return {int(key): value for key, value in cleaned.items()}


def digest(workspace: Path) -> str:
    """اثر انگشت کوتاه کادرهای دستی؛ برای کهنه‌شدن تصویر پاک‌شده."""
    try:
        raw = path_for(workspace).read_bytes()
    except OSError:
        return ""
    return hashlib.sha256(raw).hexdigest()[:12] if raw else ""


def effective_blocks(block_list: list, boxes: dict[int, list[int]]) -> list:
    """کپی بلوک‌ها با کادر مؤثر؛ برای پیش‌نمایش و فهرست نواحی."""
    result = []
    for item in block_list:
        number = int(item.get("number") or 0)
        if number in boxes:
            box = boxes[number]
            result.append({**item, "area": box, "bbox": box})
        else:
            result.append(item)
    return result


def rects_for(block_list: list, boxes: dict[int, list[int]],
              only: set[int] | None = None) -> list[dict]:
    """مستطیل‌های پاک‌سازی برای بلوک‌هایی که کادر دستی دارند."""
    result = []
    for item in block_list:
        number = int(item.get("number") or 0)
        box = boxes.get(number)
        if box is None or (only is not None and number not in only):
            continue
        result.append({
            "number": number,
            "box": box,
            "lines": list(item.get("lines") or []),
            "repeat": item.get("kind") == "outside",
        })
    return result
