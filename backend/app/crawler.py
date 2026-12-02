"""Manga and Webtoon crawler / downloader module.
Downloads chapters, builds per-project manifest.json, and arranges folders as:
<project_root>/
  manifest.json
  en/
    Chapter 01/
    Chapter 02/
  fa/
    Chapter 01/
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional
import urllib.parse
import urllib.request

from app.chapter_numbers import chapter_title, parse_chapter_number

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


from app.projects import sanitize_filename


MAX_HTML_BYTES = 5 * 1024 * 1024
MAX_IMAGE_BYTES = 20 * 1024 * 1024


def validate_public_http_url(url: str) -> str:
    """Ensure URL uses http/https and does not target localhost or private/link-local IPs."""
    parsed = urllib.parse.urlparse(str(url or "").strip())
    if parsed.scheme.lower() not in ("http", "https"):
        raise ValueError("فقط آدرس‌های http و https مجاز هستند.")
    host = (parsed.hostname or "").strip().lower()
    if not host or host in ("localhost", "::1") or host.endswith(".localhost"):
        raise ValueError("دسترسی به آدرس‌های محلی یا خصوصی مجاز نیست.")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ValueError("دسترسی به آدرس‌های محلی یا خصوصی مجاز نیست.")
    except ValueError as exc:
        if "مجاز نیست" in str(exc):
            raise
    return url


def _read_limited(resp: Any, max_bytes: int, label: str) -> bytes:
    """Read response in chunks and abort if it exceeds max_bytes."""
    chunks: List[bytes] = []
    total = 0
    while True:
        chunk = resp.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError(f"حجم {label} از سقف مجاز ({max_bytes // (1024 * 1024)} مگابایت) بیشتر است.")
        chunks.append(chunk)
    return b"".join(chunks)


def is_valid_image_bytes(data: bytes) -> bool:
    """Verify JPEG, PNG, or WebP magic bytes."""
    if len(data) < 4:
        return False
    if data.startswith(b"\xff\xd8"):
        return True
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return True
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return True
    return False


def fetch_html(url: str, timeout: int = 15, max_bytes: int = MAX_HTML_BYTES) -> str:
    """Fetch web page HTML content with SSRF and size limits."""
    validate_public_http_url(url)
    req = urllib.request.Request(url, headers=DEFAULT_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return _read_limited(resp, max_bytes, "صفحه").decode("utf-8", errors="ignore")


def _site_rule(page_url: str) -> Optional[dict]:
    """Site rule from the user-editable downloader script, if one matches."""
    try:
        from app.crawler_sites import find_rule

        return find_rule(page_url)
    except Exception:
        return None


def extract_chapter_images(html: str, page_url: str) -> List[str]:
    """Generic image extractor prioritizing manga/webtoon chapter content."""
    # 0. User-editable per-site rule (from the downloader script modal).
    rule = _site_rule(page_url)
    if rule:
        handler = rule.get("chapter_images")
        if callable(handler):
            try:
                found_urls = handler(html, page_url)
                if found_urls:
                    urls = [str(u).strip() for u in found_urls if str(u).strip().startswith("http")]
                    if urls:
                        return urls
            except Exception:
                pass

    # 0b. ts_reader pattern (popular on WordPress manga themes like en-thunderscans, asura, reaper, etc.)
    ts_match = re.search(r'ts_reader\.run\((\{.*?\})\);', html, re.S)
    if ts_match:
        try:
            reader_data = json.loads(ts_match.group(1))
            sources = reader_data.get("sources", [])
            for src_group in sources:
                imgs = src_group.get("images", [])
                if imgs and isinstance(imgs, list):
                    return [str(u).strip() for u in imgs if u and str(u).startswith("http")]
        except Exception:
            pass

    # 1. VortexScans pattern
    vortex_pattern = r'src=["\'](https://storage\.vortexscans\.org/upload/series/[^"\']+?\.(?:webp|jpg|jpeg|png))["\']'
    v_matches = re.findall(vortex_pattern, html, re.I)
    if v_matches:
        # Filter out featured banners if any
        chapter_imgs = [u for u in v_matches if "/featured/" not in u]
        if chapter_imgs:
            return list(dict.fromkeys(chapter_imgs))

    # 2. General manga readers: find images inside reader containers
    # Common containers: div#readerarea, div.reading-content, div.chapter-image, div#chapter-images
    reader_containers = re.findall(
        r'<div[^>]*(?:id|class)=["\'][^"\']*(?:readerarea|reading-content|chapter-image|reading-content|page-break)[^"\']*["\'][^>]*>(.*?)</div>',
        html,
        re.I | re.S,
    )
    search_html = " ".join(reader_containers) if reader_containers else html

    # Look for data-src, data-lazy-src, or src
    img_patterns = [
        r'data-src=["\']([^"\']+\.(?:webp|jpg|jpeg|png|avif)(?:\?[^"\']*)?)["\']',
        r'data-lazy-src=["\']([^"\']+\.(?:webp|jpg|jpeg|png|avif)(?:\?[^"\']*)?)["\']',
        r'src=["\']([^"\']+\.(?:webp|jpg|jpeg|png|avif)(?:\?[^"\']*)?)["\']',
    ]

    found: List[str] = []
    base_parsed = urllib.parse.urlparse(page_url)

    for pat in img_patterns:
        matches = re.findall(pat, search_html, re.I)
        for src in matches:
            src = src.strip()
            # Ignore icons, logos, avatars, ads
            if any(skip in src.lower() for skip in ["avatar", "logo", "banner", "icon", "theme", "ad.", "emoji", "loader"]):
                continue
            if src.startswith("//"):
                src = base_parsed.scheme + ":" + src
            elif src.startswith("/"):
                src = f"{base_parsed.scheme}://{base_parsed.netloc}{src}"
            elif not src.startswith("http"):
                src = urllib.parse.urljoin(page_url, src)

            if src not in found:
                found.append(src)
        if len(found) >= 5:
            # We found a plausible chapter image set
            break

    return found


def extract_next_chapter_url(html: str, current_url: str) -> Optional[str]:
    """Finds next chapter URL from HTML navigation."""
    # 0. User-editable per-site rule (from the downloader script modal).
    rule = _site_rule(current_url)
    if rule:
        handler = rule.get("next_chapter_url")
        if callable(handler):
            try:
                next_from_rule = handler(html, current_url)
                if next_from_rule and str(next_from_rule).startswith("http"):
                    return str(next_from_rule).strip()
            except Exception:
                pass

    # 0b. Check ts_reader json first
    ts_match = re.search(r'ts_reader\.run\((\{.*?\})\);', html, re.S)
    if ts_match:
        try:
            reader_data = json.loads(ts_match.group(1))
            next_u = reader_data.get("nextUrl")
            if next_u and str(next_u).strip() and str(next_u).startswith("http"):
                return str(next_u).strip()
        except Exception:
            pass

    base_parsed = urllib.parse.urlparse(current_url)
    base_url = f"{base_parsed.scheme}://{base_parsed.netloc}"

    # 1. Next button href
    patterns = [
        r'href=["\']([^"\']+)["\'][^>]*>\s*(?:Next|بعدی|Next\s+Chapter|Ch\.\s*Next)',
        r'<a[^>]*href=["\']([^"\']+)["\'][^>]*class=["\'][^"\']*next[^"\']*["\']',
        r'<a[^>]*class=["\'][^"\']*next[^"\']*["\'][^>]*href=["\']([^"\']+)["\']',
    ]
    for pat in patterns:
        m = re.search(pat, html, re.I)
        if m:
            href = m.group(1).strip()
            if href.startswith("//"):
                return base_parsed.scheme + ":" + href
            if href.startswith("/"):
                return base_url + href
            if href.startswith("http"):
                return href
            return urllib.parse.urljoin(current_url, href)

    return None


def extract_chapter_title(html: str, chapter_idx: int) -> str:
    """Extracts chapter title or fallback."""
    return chapter_title(chapter_idx)


class MangaCrawler:
    def __init__(self, project_path: Path):
        self.project_path = Path(project_path)
        self.en_dir = self.project_path / "en"
        self.fa_dir = self.project_path / "fa"
        self.manifest_path = self.project_path / "manifest.json"
        self.logs_dir = self.project_path / "logs" / "crawler"

        self.en_dir.mkdir(parents=True, exist_ok=True)
        self.fa_dir.mkdir(parents=True, exist_ok=True)
        self.logs_dir.mkdir(parents=True, exist_ok=True)

    def log(self, message: str, level: str = "INFO") -> None:
        """Appends log entry to the project crawler log file."""
        try:
            today_str = datetime.now().strftime("%Y-%m-%d")
            log_file = self.logs_dir / f"crawler-{today_str}.log"
            timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            with open(log_file, "a", encoding="utf-8") as f:
                f.write(f"[{timestamp}] [{level.upper()}] {message}\n")
        except Exception:
            pass

    def load_manifest(self) -> dict:
        if self.manifest_path.is_file():
            try:
                return json.loads(self.manifest_path.read_text(encoding="utf-8"))
            except Exception:
                pass
        return {
            "seriesName": self.project_path.name,
            "seriesUrl": "",
            "lastUpdate": "",
            "chapters": [],
        }

    def save_manifest(self, data: dict) -> None:
        data["lastUpdate"] = datetime.now(timezone.utc).isoformat()
        tmp = self.manifest_path.with_name("manifest.json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.manifest_path)

    def build_map(
        self,
        start_url: str,
        series_name: str,
        max_chapters: int = 500,
        on_progress: Optional[Callable[[dict], None]] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> dict:
        manifest = self.load_manifest()
        manifest["seriesName"] = series_name or self.project_path.name
        manifest["seriesUrl"] = start_url

        existing_chapters = manifest.get("chapters", [])
        existing_urls = {ch.get("url") for ch in existing_chapters if ch.get("url")}

        current_url = start_url
        chapter_idx = len(existing_chapters)
        discovered = list(existing_chapters)
        newly_mapped = 0

        # max_chapters limits newly fetched pages, so a single-chapter map still
        # fetches the start URL even when the manifest already has chapters.
        while current_url and newly_mapped < max_chapters:
            if cancel_check and cancel_check():
                break

            chapter_idx += 1
            newly_mapped += 1
            if on_progress:
                on_progress({
                    "stage": "mapping",
                    "chapterIndex": chapter_idx,
                    "url": current_url,
                    "discoveredCount": len(discovered),
                })

            try:
                html = fetch_html(current_url)
            except Exception as exc:
                if on_progress:
                    on_progress({
                        "stage": "error",
                        "message": f"خطا در خواندن {current_url}: {str(exc)}",
                    })
                break

            title = extract_chapter_title(html, chapter_idx)
            images = extract_chapter_images(html, current_url)

            # Chapter number from the URL (supports Chapter 0, 0.5, 12.1, …)
            extracted_num = parse_chapter_number(current_url, chapter_idx)

            # Standard clean title: "Chapter X"
            clean_title = chapter_title(extracted_num)

            # Check if chapter already in discovered list
            ch_item = next((c for c in discovered if c.get("url") == current_url), None)
            if not ch_item:
                ch_item = {
                    "number": extracted_num,
                    "title": clean_title,
                    "url": current_url,
                    "imageUrls": images,
                }
                discovered.append(ch_item)
            else:
                ch_item["number"] = extracted_num
                ch_item["title"] = clean_title
                ch_item["imageUrls"] = images

            manifest["chapters"] = discovered
            self.save_manifest(manifest)

            next_url = extract_next_chapter_url(html, current_url)
            if next_url and next_url not in existing_urls and next_url != current_url:
                existing_urls.add(next_url)
                current_url = next_url
                time.sleep(0.3)
            else:
                break

        manifest["chapters"] = discovered
        self.save_manifest(manifest)
        return manifest

    def download_chapters(
        self,
        mode: str = "missing",
        range_from: int = 1,
        range_to: int = 1,
        on_progress: Optional[Callable[[dict], None]] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> dict:
        manifest = self.load_manifest()
        all_chapters = manifest.get("chapters", [])

        if mode == "all":
            selected = all_chapters
        elif mode == "range":
            selected = [
                ch for ch in all_chapters
                if float(range_from) <= float(ch.get("number", 0)) <= float(range_to)
            ]
        else:  # 'missing' (default)
            selected = []
            for ch in all_chapters:
                ch_num = ch.get("number", 1)
                title = chapter_title(ch_num)
                ch_folder = self.en_dir / title
                imgs = ch.get("imageUrls", [])
                is_missing = False
                if not ch_folder.is_dir():
                    is_missing = True
                else:
                    for u in imgs:
                        fname = Path(urllib.parse.urlparse(u).path).name or "img.webp"
                        if not (ch_folder / fname).is_file():
                            is_missing = True
                            break
                if is_missing:
                    selected.append(ch)

        total_chapters = len(selected)
        total_downloaded = 0
        total_skipped = 0
        total_errors = 0

        for ch_idx, chapter in enumerate(selected, 1):
            if cancel_check and cancel_check():
                break

            ch_num = chapter.get("number", ch_idx)
            ch_title = chapter_title(ch_num)
            ch_folder = self.en_dir / ch_title
            ch_folder.mkdir(parents=True, exist_ok=True)
            if chapter.get("url"):
                try:
                    (ch_folder / ".source_url.txt").write_text(
                        str(chapter["url"]).strip(), encoding="utf-8"
                    )
                except OSError:
                    pass

            # Ensure matching fa folder exists too
            (self.fa_dir / ch_title).mkdir(parents=True, exist_ok=True)

            images = chapter.get("imageUrls", [])
            for img_idx, img_url in enumerate(images, 1):
                if cancel_check and cancel_check():
                    break

                raw_name = Path(urllib.parse.urlparse(img_url).path).name
                if not raw_name or "." not in raw_name:
                    raw_name = f"page_{img_idx:04d}.webp"
                dest = ch_folder / raw_name

                if dest.is_file() and dest.stat().st_size > 0:
                    total_skipped += 1
                    if on_progress:
                        on_progress({
                            "stage": "downloading",
                            "chapterTitle": ch_title,
                            "chapterCurrent": ch_idx,
                            "chapterTotal": total_chapters,
                            "imageCurrent": img_idx,
                            "imageTotal": len(images),
                            "skipped": True,
                            "filename": raw_name,
                        })
                    continue

                if on_progress:
                    on_progress({
                        "stage": "downloading",
                        "chapterTitle": ch_title,
                        "chapterCurrent": ch_idx,
                        "chapterTotal": total_chapters,
                        "imageCurrent": img_idx,
                        "imageTotal": len(images),
                        "skipped": False,
                        "filename": raw_name,
                    })

                try:
                    validate_public_http_url(img_url)
                    headers = dict(DEFAULT_HEADERS)
                    # Add Referer for manga CDN protections (e.g. wp-content or cdn)
                    parsed_u = urllib.parse.urlparse(chapter.get("url") or img_url)
                    headers["Referer"] = f"{parsed_u.scheme}://{parsed_u.netloc}/"
                    req = urllib.request.Request(img_url, headers=headers)
                    with urllib.request.urlopen(req, timeout=20) as resp:
                        content = _read_limited(resp, MAX_IMAGE_BYTES, "تصویر")
                    if not is_valid_image_bytes(content):
                        raise ValueError("فایل دریافت‌شده تصویر معتبر نیست (فرمت ناشناخته).")
                    dest.write_bytes(content)
                    total_downloaded += 1
                    self.log(f"تصویر دانلود شد: {ch_title} / {raw_name} ({len(content)} بایت)")
                except Exception as exc:
                    total_errors += 1
                    err_msg = f"خطا در دانلود {ch_title} / {raw_name} از {img_url}: {str(exc)}"
                    self.log(err_msg, level="ERROR")
                    if on_progress:
                        on_progress({
                            "stage": "error",
                            "message": f"خطا در دانلود {raw_name}: {str(exc)}",
                        })

                time.sleep(0.15)

        return {
            "downloaded": total_downloaded,
            "skipped": total_skipped,
            "errors": total_errors,
            "totalChapters": total_chapters,
            "enPath": str(self.en_dir),
            "faPath": str(self.fa_dir),
        }
