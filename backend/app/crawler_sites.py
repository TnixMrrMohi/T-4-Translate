"""Editable per-site rules for the chapter downloader.

The UI shows this script, the user edits it (adds sites) and saves it back;
the downloader loads the saved copy on the next request, falling back to the
built-in generic extractors when no rule matches or the script is broken.
"""
from __future__ import annotations

import urllib.parse
from pathlib import Path
from typing import Any

DEFAULT_SCRIPT = r'''"""قواعد اختصاصی هر سایت برای دانلودر T-4 Translate.

هر سایت یک آیتم در SITE_RULES است. برای افزودن سایت جدید:
  1) یک تابع بنویسید که آدرس تصاویر چپتر را از HTML برگرداند.
  2) اگر لازم بود، تابع چپتر بعدی را هم اضافه کنید.
  3) یک آیتم تازه به SITE_RULES اضافه کنید.

تابع chapter_images(html, page_url):
    فهرست آدرس تصاویر را برگرداند، یا None تا دانلودر از قواعد عمومی خودش
    استفاده کند. (رشته‌های نسبی خودکار کامل می‌شوند.)

تابع next_chapter_url(html, page_url):
    آدرس چپتر بعدی را برگرداند، یا None.

"domains" دامنه‌هایی است که این قاعده برایشان اجرا می‌شود؛ دامنهٔ اصلی کافی است
و زیردامنه‌ها هم پوشش داده می‌شوند.
"""

import json
import re
import urllib.parse


def absolute_url(page_url, src):
    """نشانی نسبی را با توجه به صفحهٔ جاری کامل می‌کند."""
    src = (src or "").strip()
    parsed = urllib.parse.urlparse(page_url)
    if src.startswith("//"):
        return parsed.scheme + ":" + src
    if src.startswith("/"):
        return f"{parsed.scheme}://{parsed.netloc}{src}"
    if src.startswith("http"):
        return src
    return urllib.parse.urljoin(page_url, src)


def vortex_chapter_images(html, page_url):
    """VortexScans: تصاویر از storage.vortexscans.org."""
    pattern = r"""src=["'](https://storage\.vortexscans\.org/upload/series/[^"']+?\.(?:webp|jpg|jpeg|png))["']"""
    matches = re.findall(pattern, html, re.I)
    urls = [u for u in matches if "/featured/" not in u]
    return list(dict.fromkeys(urls)) or None


def vortex_next_chapter_url(html, page_url):
    """VortexScans: لینک «next» در ناوبری چپتر."""
    match = re.search(
        r"""<a[^>]+href=["']([^"']+)["'][^>]*>\s*(?:Next|Next\s+Chapter)\s*<""",
        html,
        re.I,
    )
    if match:
        return absolute_url(page_url, match.group(1))
    return None


SITE_RULES = [
    {
        "name": "VortexScans",
        "domains": ["vortexscans.org"],
        "chapter_images": vortex_chapter_images,
        "next_chapter_url": vortex_next_chapter_url,
    },
    # نمونهٔ قالب برای سایت تازه:
    # {
    #     "name": "MySite",
    #     "domains": ["mysite.com"],
    #     "chapter_images": my_chapter_images,
    #     "next_chapter_url": my_next_chapter_url,
    # },
]
'''


def _data_dir() -> Path:
    import os

    return Path(os.environ.get("T4_DATA_DIR") or (Path.home() / ".t4-translate"))


def script_path() -> Path:
    return _data_dir() / "crawler" / "downloader_sites.py"


def ensure_script() -> str:
    """Returns the saved script, writing the default one on first use."""
    path = script_path()
    if not path.is_file():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(DEFAULT_SCRIPT, encoding="utf-8")
    return path.read_text(encoding="utf-8")


def save_script(content: str) -> str:
    path = script_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)
    _cache["key"] = None
    return content


def reset_script() -> str:
    return save_script(DEFAULT_SCRIPT)


def validate_script(source: str) -> tuple[list[dict], str | None]:
    """Compiles and runs the script, returning its rules and an error (if any)."""
    try:
        code = compile(source, str(script_path()), "exec")
    except SyntaxError as exc:
        return [], f"خطای نگارشی در خط {exc.lineno}: {exc.msg}"

    namespace: dict[str, Any] = {
        "__name__": "t4_downloader_sites",
        "__file__": str(script_path()),
    }
    try:
        exec(code, namespace)
    except Exception as exc:  # noqa: BLE001 - user script, report any failure
        return [], f"خطا در اجرای اسکریپت: {type(exc).__name__}: {exc}"

    raw_rules = namespace.get("SITE_RULES")
    if not isinstance(raw_rules, (list, tuple)):
        return [], "اسکریپت باید یک فهرست SITE_RULES داشته باشد."

    rules: list[dict] = []
    for item in raw_rules:
        if not isinstance(item, dict):
            continue
        domains = item.get("domains") or []
        if isinstance(domains, str):
            domains = [domains]
        domains = [str(d).strip().lower() for d in domains if str(d).strip()]
        rules.append(
            {
                "name": str(item.get("name") or "بدون نام"),
                "domains": domains,
                "chapter_images": item.get("chapter_images"),
                "next_chapter_url": item.get("next_chapter_url"),
            }
        )
    if not rules:
        return [], "هیچ قاعدهٔ معتبری در SITE_RULES پیدا نشد."
    return rules, None


_cache: dict[str, Any] = {"key": None, "rules": [], "error": None}


def _current_rules() -> list[dict]:
    path = script_path()
    if not path.is_file():
        return []
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    if _cache["key"] == key:
        return _cache["rules"]
    rules, error = validate_script(path.read_text(encoding="utf-8"))
    _cache.update({"key": key, "rules": rules, "error": error})
    return rules


def find_rule(url: str) -> dict | None:
    """First site rule whose domain matches the URL, if any."""
    if not url:
        return None
    host = (urllib.parse.urlparse(url).netloc or "").lower().split(":")[0]
    for rule in _current_rules():
        for domain in rule.get("domains") or []:
            if host == domain or host.endswith("." + domain):
                return rule
    return None
