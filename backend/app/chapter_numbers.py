"""Shared chapter-number parsing for downloader, project sync and folder names.

Chapter numbers may be decimals ("Chapter 0.5") and may appear with Persian or
Arabic digits, so every caller uses this module instead of its own regex.
"""
from __future__ import annotations

import re

_PERSIAN_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")

# «chapter-0.5»، «Chapter 02»، «chapter_12,1»
_CHAPTER_NUMBER_RE = re.compile(r"chapter[-_ ]?(\d+(?:[.,]\d+)?)", re.I)
# پوشه‌هایی که فقط عدد دارند («05») یا نام فارسی («چپتر ۰.۵»)
_ANY_NUMBER_RE = re.compile(r"(\d+(?:[.,]\d+)?)")


def normalize_digits(text: str) -> str:
    """Persian/Arabic digits to ASCII so number parsing works on both."""
    return str(text or "").translate(_PERSIAN_DIGITS)


def parse_chapter_number(raw: str, fallback: float = 0) -> float | int:
    """Chapter number from a URL or folder name (decimals included).

    Prefers the number written after "chapter"; otherwise the first number in
    the text. Whole values come back as ``int`` so folder names stay unchanged.
    """
    text = normalize_digits(raw)
    match = _CHAPTER_NUMBER_RE.search(text) or _ANY_NUMBER_RE.search(text)
    if not match:
        return float(fallback)
    try:
        number = float(match.group(1).replace(",", "."))
    except ValueError:
        return float(fallback)
    return int(number) if number.is_integer() else number


def chapter_title(number: float | int) -> str:
    """Folder/title shared by mapping, download, manifest and project sync."""
    if isinstance(number, float) and number.is_integer():
        number = int(number)
    return f"Chapter {number}"
