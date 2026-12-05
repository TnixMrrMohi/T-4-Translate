import json
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.chapter_numbers import parse_chapter_number


def natural_sort_key(s: str) -> List[Any]:
    """Clustering digits and letters for human natural sorting (e.g. 1, 2, 10)."""
    return [int(text) if text.isdigit() else text.lower() for text in re.split(r'(\d+)', s)]


IMAGE_EXTENSIONS = {'.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff'}

_WIN_RESERVED_NAMES = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})


def sanitize_filename(name: str, default: str = "Untitled", max_len: int = 60) -> str:
    """Sanitize a file or directory name safely for Windows & Unicode (including Persian)."""
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(name or ""))
    cleaned = cleaned.strip(" .\t\r\n")
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].strip(" .\t\r\n")
    if not cleaned:
        return default
    stem = cleaned.split(".", 1)[0].upper()
    if stem in _WIN_RESERVED_NAMES:
        cleaned = f"_{cleaned}"
    return cleaned


_MANIFEST_LOCK = threading.RLock()


class ProjectManager:
    def __init__(self, data_dir: Optional[Path] = None):
        if data_dir is None:
            raw_dir = os.environ.get("T4_DATA_DIR")
            self.data_dir = Path(raw_dir) if raw_dir else Path.home() / ".t4-translate"
        else:
            self.data_dir = Path(data_dir)
        self.projects_dir = self.data_dir / "projects"
        self.projects_dir.mkdir(parents=True, exist_ok=True)
        self.manhwa_dir = self.data_dir / "manhwa"
        self.manhwa_dir.mkdir(parents=True, exist_ok=True)
        self._manifest_lock = _MANIFEST_LOCK

    def _find_manhwa_dir_by_project_id(self, project_id: str) -> Optional[Path]:
        """Finds the manhwa root directory containing this project_id in .t4/project.json."""
        if not self.manhwa_dir.exists():
            return None
        for m_dir in self.manhwa_dir.iterdir():
            if m_dir.is_dir():
                pj_file = m_dir / ".t4" / "project.json"
                if pj_file.exists():
                    try:
                        with open(pj_file, "r", encoding="utf-8") as f:
                            data = json.load(f)
                        if data.get("id") == project_id:
                            return m_dir
                    except Exception:
                        pass
        return None

    def _get_project_dir(self, project_id: str) -> Path:
        # First check if there is an in-tree .t4 project in manhwa/
        m_dir = self._find_manhwa_dir_by_project_id(project_id)
        if m_dir:
            return m_dir / ".t4"
        # Check if project_id directly points to a legacy projects_dir
        legacy = self.projects_dir / project_id
        if legacy.exists() and (legacy / "project.json").exists():
            return legacy
        return self.projects_dir / project_id

    def get_storage_path(self, project_name: str) -> Path:
        """Returns the canonical root directory on disk for this project's manhwa assets: manhwa/<safe_name>/"""
        safe = sanitize_filename(project_name, default="Untitled")
        p = self.manhwa_dir / safe
        p.mkdir(parents=True, exist_ok=True)
        (p / "en").mkdir(parents=True, exist_ok=True)
        (p / "fa").mkdir(parents=True, exist_ok=True)
        (p / ".t4").mkdir(parents=True, exist_ok=True)
        return p

    def _get_manifest_path(self, project_id: str) -> Path:
        return self._get_project_dir(project_id) / "project.json"

    def _get_chapters_dir(self, project_id: str) -> Path:
        return self._get_project_dir(project_id) / "chapters"

    def _get_chapter_path(self, project_id: str, chapter_id: str) -> Path:
        return self._get_chapters_dir(project_id) / f"{chapter_id}.json"

    def _sort_chapters(self, chapters: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """چپترها را صعودی بر اساس شماره و سپس نام طبیعی مرتب می‌کند تا چپتر ۰ همیشه اول باشد."""
        def key(ch: Dict[str, Any]):
            num = ch.get("chapterNumber")
            num = num if isinstance(num, int) else 10**9
            return (num, natural_sort_key(str(ch.get("name") or "")))
        return sorted(chapters, key=key)

    def _atomic_write_json(self, path: Path, data: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_name(f"{path.stem}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
        with self._manifest_lock:
            try:
                with open(tmp_path, "w", encoding="utf-8") as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                for attempt in range(6):
                    try:
                        os.replace(tmp_path, path)
                        break
                    except PermissionError:
                        if attempt == 5:
                            raise
                        time.sleep(0.02 * (attempt + 1))
            finally:
                if tmp_path.exists():
                    try:
                        tmp_path.unlink()
                    except OSError:
                        pass

    def _compute_dir_size_mb(self, path: Path) -> float:
        if not path.exists():
            return 0.0
        total_bytes = 0
        try:
            for entry in path.rglob("*"):
                if entry.is_file():
                    total_bytes += entry.stat().st_size
        except Exception:
            pass
        return round(total_bytes / (1024 * 1024), 2)

    def _migrate_legacy_project_if_needed(self, manifest: dict) -> dict:
        """ارتقای خودکار پروژه‌های قدیمی تک‌فصل به ساختار چندچپتری بدون از دست رفتن هیچ داده‌ای."""
        project_id = manifest.get("id", "")
        # اگر کلید chapters تعریف شده باشد (چه خالی و چه پر)، یعنی پروژه از ابتدا چندچپتری است
        if "chapters" in manifest and isinstance(manifest["chapters"], list):
            return manifest

        chapters_dir = self._get_chapters_dir(project_id)
        chapters_dir.mkdir(parents=True, exist_ok=True)

        now_iso = datetime.now(timezone.utc).isoformat()
        ch_id = manifest.get("activeChapterId") or "chap_01"
        ch_path = self._get_chapter_path(project_id, ch_id)

        pages = manifest.get("pages", [])
        done_count = sum(1 for p in pages if p.get("state") == "done")

        if not ch_path.exists():
            ch_data = {
                "id": ch_id,
                "projectId": project_id,
                "chapterNumber": 1,
                "name": "چپتر ۱",
                "createdAt": manifest.get("createdAt", now_iso),
                "updatedAt": manifest.get("updatedAt", now_iso),
                "step": manifest.get("step", 1),
                "sourceMode": manifest.get("sourceMode", "internal"),
                "sourcePath": manifest.get("sourcePath"),
                "pages": pages,
                "outFiles": manifest.get("outFiles", []),
                "translated": manifest.get("translated", ""),
                "settings": manifest.get("settings", {
                    "promoAction": "replace",
                    "filterSlanted": False,
                    "quality": 90,
                }),
            }
            self._atomic_write_json(ch_path, ch_data)

        ch_summary = {
            "id": ch_id,
            "chapterNumber": 1,
            "name": "چپتر ۱",
            "createdAt": manifest.get("createdAt", now_iso),
            "updatedAt": manifest.get("updatedAt", now_iso),
            "step": manifest.get("step", 1),
            "totalPages": len(pages),
            "donePages": done_count,
            "sourceMode": manifest.get("sourceMode", "internal"),
            "sourcePath": manifest.get("sourcePath"),
        }

        manifest["chapters"] = [ch_summary]
        manifest["activeChapterId"] = ch_id
        self._atomic_write_json(self._get_manifest_path(project_id), manifest)
        return manifest

    def sync_project_folders(self, project_id: str, project_name: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        همگام‌سازی پوشه‌های en و fa با دیسک:
        برای هر پوشه‌ای در en/، مطمئن می‌شود پوشه معادل در fa/ ساخته شده و در لیست چپترها قرار دارد.
        """
        manifest_path = self._get_manifest_path(project_id)
        current_manifest: dict = {}
        if manifest_path.exists():
            try:
                with open(manifest_path, "r", encoding="utf-8") as f:
                    current_manifest = json.load(f)
            except Exception:
                current_manifest = {}

        name = project_name or current_manifest.get("name") or project_id
        storage_root = self._find_manhwa_dir_by_project_id(project_id) or self.get_storage_path(name)
        en_root = storage_root / "en"
        fa_root = storage_root / "fa"

        existing_chapters = current_manifest.get("chapters", [])
        existing_by_path = {
            Path(c["sourcePath"]).resolve(): c
            for c in existing_chapters
            if c.get("sourcePath")
        }
        existing_by_name = {c.get("name"): c for c in existing_chapters if c.get("name")}

        now_iso = datetime.now(timezone.utc).isoformat()
        updated_chapters: List[Dict[str, Any]] = list(existing_chapters)

        # Scrape subdirectories in en/
        if en_root.exists() and en_root.is_dir():
            subdirs = [d for d in en_root.iterdir() if d.is_dir()]
            subdirs.sort(key=lambda x: natural_sort_key(x.name))

            IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"}
            for ch_folder in subdirs:
                # Ensure mirror folder in fa/ exists
                mirror_fa = fa_root / ch_folder.name
                mirror_fa.mkdir(parents=True, exist_ok=True)

                # Count EN and FA images
                en_count = sum(1 for f in ch_folder.iterdir() if f.is_file() and f.suffix.lower() in IMG_EXTS)
                fa_count = sum(1 for f in mirror_fa.iterdir() if f.is_file() and f.suffix.lower() in IMG_EXTS)

                resolved_en = ch_folder.resolve()
                ch_item = existing_by_path.get(resolved_en) or existing_by_name.get(ch_folder.name)

                # Extract chapter number if present (decimals like "Chapter 0.5" included)
                extracted_num = parse_chapter_number(ch_folder.name, len(updated_chapters) + 1)

                source_url = ""
                src_url_file = ch_folder / ".source_url.txt"
                if src_url_file.is_file():
                    try:
                        source_url = src_url_file.read_text(encoding="utf-8").strip()
                    except OSError:
                        pass

                if not ch_item:
                    ch_id = f"chap_{uuid.uuid4().hex[:8]}"
                    ch_summary = {
                        "id": ch_id,
                        "chapterNumber": extracted_num,
                        "name": ch_folder.name,
                        "createdAt": now_iso,
                        "updatedAt": now_iso,
                        "step": 1,
                        "totalPages": en_count,
                        "donePages": fa_count,
                        "enCount": en_count,
                        "faCount": fa_count,
                        "sourceMode": "folder",
                        "sourcePath": str(resolved_en),
                        **({"sourceUrl": source_url} if source_url else {}),
                    }
                    # Create chapter json file
                    ch_data = {
                        "id": ch_id,
                        "projectId": project_id,
                        "chapterNumber": extracted_num,
                        "name": ch_folder.name,
                        "createdAt": now_iso,
                        "updatedAt": now_iso,
                        "step": 1,
                        "sourceMode": "folder",
                        "sourcePath": str(resolved_en),
                        **({"sourceUrl": source_url} if source_url else {}),
                        "pages": [],
                        "outFiles": [],
                        "translated": "",
                        "settings": {
                            "promoAction": "replace",
                            "filterSlanted": False,
                            "quality": 90,
                        },
                    }
                    self._atomic_write_json(self._get_chapter_path(project_id, ch_id), ch_data)
                    updated_chapters.append(ch_summary)
                    existing_by_path[resolved_en] = ch_summary
                    existing_by_name[ch_folder.name] = ch_summary
                else:
                    # Update counts and sourcePath
                    ch_item["enCount"] = en_count
                    ch_item["faCount"] = fa_count
                    if en_count > 0 and ch_item.get("totalPages", 0) == 0:
                        ch_item["totalPages"] = en_count
                    if fa_count > 0 and ch_item.get("donePages", 0) == 0:
                        ch_item["donePages"] = fa_count
                    ch_item["sourcePath"] = str(resolved_en)
                    ch_item["sourceMode"] = "folder"
                    ch_item["chapterNumber"] = extracted_num
                    if source_url:
                        ch_item["sourceUrl"] = source_url
                    ch_path = self._get_chapter_path(project_id, ch_item["id"])
                    if ch_path.exists():
                        try:
                            with open(ch_path, "r", encoding="utf-8") as f:
                                raw_ch = json.load(f)
                            raw_ch["sourcePath"] = str(resolved_en)
                            raw_ch["sourceMode"] = "folder"
                            raw_ch["chapterNumber"] = extracted_num
                            ch_pages = raw_ch.get("pages") or []
                            ch_step = int(raw_ch.get("step") or 1)
                            all_done = bool(ch_pages) and all(p.get("state") == "done" for p in ch_pages)
                            ch_item["hasExtracted"] = len(ch_pages) > 0
                            ch_item["hasTranslated"] = bool(str(raw_ch.get("translated") or "").strip())
                            ch_item["cleanDone"] = bool(raw_ch.get("cleanDone")) or (ch_step >= 3 and all_done)
                            ch_item["cleanReviewed"] = bool(raw_ch.get("cleanReviewed"))
                            ch_item["renderDone"] = bool(raw_ch.get("renderDone")) or (ch_step >= 4 and all_done)
                            ch_item["zipDone"] = bool(raw_ch.get("zipDone"))
                            ch_item["markedDone"] = bool(raw_ch.get("markedDone"))
                            self._atomic_write_json(ch_path, raw_ch)
                        except Exception:
                            pass

        # حذف چپترهای خیالی: چپتری که هیچ تصویری ندارد و مسیرش خودِ پوشهٔ en است
        # (نه یک زیرپوشهٔ چپتر) هرگز واقعاً وجود نداشته و نباید در لیست بماند.
        en_root_resolved = en_root.resolve() if en_root.exists() else None

        def _is_phantom(c: Dict[str, Any]) -> bool:
            if c.get("totalPages") or c.get("donePages") or c.get("enCount") or c.get("faCount"):
                return False
            if c.get("outFiles") or c.get("translated"):
                return False
            src = c.get("sourcePath")
            if not src or en_root_resolved is None:
                return False
            try:
                if Path(src).resolve() != en_root_resolved:
                    return False
            except Exception:
                return False
            # اگر خود فایل چپتر داده‌ای داشته باشد، واقعی است و پاک نمی‌شود
            ch_path = self._get_chapter_path(project_id, c.get("id", ""))
            if ch_path.exists():
                try:
                    raw_ch = json.loads(ch_path.read_text(encoding="utf-8"))
                except Exception:
                    return False
                if raw_ch.get("pages") or raw_ch.get("outFiles") or raw_ch.get("translated"):
                    return False
            return True

        phantoms = [c for c in updated_chapters if _is_phantom(c)]
        if phantoms:
            phantom_ids = {c.get("id") for c in phantoms}
            for c in phantoms:
                try:
                    self._get_chapter_path(project_id, c["id"]).unlink(missing_ok=True)
                except Exception:
                    pass
            updated_chapters = [c for c in updated_chapters if c.get("id") not in phantom_ids]
            if current_manifest.get("activeChapterId") in phantom_ids:
                current_manifest["activeChapterId"] = updated_chapters[0]["id"] if updated_chapters else None

        updated_chapters = self._sort_chapters(updated_chapters)

        if manifest_path.exists():
            current_manifest["chapters"] = updated_chapters
            current_manifest["storagePath"] = str(storage_root)
            current_manifest["enPath"] = str(en_root)
            current_manifest["faPath"] = str(fa_root)
            if not current_manifest.get("activeChapterId") and updated_chapters:
                current_manifest["activeChapterId"] = updated_chapters[0]["id"]
            if not updated_chapters:
                current_manifest.pop("chapterName", None)
                current_manifest.pop("chapterNumber", None)
            current_manifest["updatedAt"] = now_iso
            self._atomic_write_json(manifest_path, current_manifest)

        return updated_chapters

    def list_projects(self) -> List[Dict[str, Any]]:
        results = []
        seen_ids = set()

        # 1. Scan manhwa root directories for in-tree .t4 projects
        if self.manhwa_dir.exists():
            for m_dir in self.manhwa_dir.iterdir():
                if m_dir.is_dir():
                    manifest_file = m_dir / ".t4" / "project.json"
                    if manifest_file.exists():
                        try:
                            with open(manifest_file, "r", encoding="utf-8") as f:
                                manifest_data = json.load(f)
                            p_id = manifest_data.get("id") or m_dir.name
                            proj = self.get_project(p_id)
                            if not proj:
                                continue
                            seen_ids.add(proj.get("id", p_id))
                            chapters = proj.get("chapters", [])
                            total_pages = proj.get("totalPages", len(proj.get("pages", [])))
                            done_pages = proj.get("donePages", sum(1 for p in proj.get("pages", []) if p.get("state") == "done"))
                            results.append({
                                "id": proj.get("id", p_id),
                                "name": proj.get("name", m_dir.name),
                                "createdAt": proj.get("createdAt", ""),
                                "updatedAt": proj.get("updatedAt", ""),
                                "step": proj.get("step", 1),
                                "activeChapterId": proj.get("activeChapterId"),
                                "chapterName": proj.get("chapterName", "چپتر ۱"),
                                "chapterNumber": proj.get("chapterNumber", 1),
                                "totalChapters": len(chapters),
                                "totalPages": total_pages,
                                "donePages": done_pages,
                                "sourceMode": proj.get("sourceMode", "internal"),
                                "sourcePath": proj.get("sourcePath"),
                                "storagePath": str(m_dir),
                                "enPath": str(m_dir / "en"),
                                "faPath": str(m_dir / "fa"),
                                "diskSizeMb": self._compute_dir_size_mb(m_dir),
                            })
                        except Exception:
                            continue

        # 2. Scan legacy projects_dir for any projects not yet migrated
        if self.projects_dir.exists():
            for child in self.projects_dir.iterdir():
                if child.is_dir() and child.name not in seen_ids:
                    manifest_file = child / "project.json"
                    if manifest_file.exists():
                        try:
                            proj = self.get_project(child.name)
                            if not proj or proj.get("id") in seen_ids:
                                continue
                            seen_ids.add(proj.get("id", child.name))
                            chapters = proj.get("chapters", [])
                            total_pages = proj.get("totalPages", len(proj.get("pages", [])))
                            done_pages = proj.get("donePages", sum(1 for p in proj.get("pages", []) if p.get("state") == "done"))
                            results.append({
                                "id": proj.get("id", child.name),
                                "name": proj.get("name", child.name),
                                "createdAt": proj.get("createdAt", ""),
                                "updatedAt": proj.get("updatedAt", ""),
                                "step": proj.get("step", 1),
                                "activeChapterId": proj.get("activeChapterId"),
                                "chapterName": proj.get("chapterName", "چپتر ۱"),
                                "chapterNumber": proj.get("chapterNumber", 1),
                                "totalChapters": len(chapters),
                                "totalPages": total_pages,
                                "donePages": done_pages,
                                "sourceMode": proj.get("sourceMode", "internal"),
                                "sourcePath": proj.get("sourcePath"),
                                "storagePath": str(self.get_storage_path(proj.get("name", child.name))),
                                "enPath": str(self.get_storage_path(proj.get("name", child.name)) / "en"),
                                "faPath": str(self.get_storage_path(proj.get("name", child.name)) / "fa"),
                                "diskSizeMb": self._compute_dir_size_mb(child),
                            })
                        except Exception:
                            continue

        # Sort newest first
        results.sort(key=lambda x: x.get("updatedAt", ""), reverse=True)
        return results

    def create_project(
        self,
        name: str,
        source_path: Optional[str] = None,
        source_mode: str = "internal",
        settings: Optional[dict] = None,
    ) -> Dict[str, Any]:
        clean_name = name.strip() if name and name.strip() else f"پروژه {uuid.uuid4().hex[:6]}"
        project_id = f"proj_{uuid.uuid4().hex[:10]}"

        # Ensure project storage root (manhwa/<safe_name>/) with en/, fa/, and .t4/ exists physically on disk
        base_safe = sanitize_filename(clean_name, default="Untitled")
        candidate = base_safe
        suffix = 2
        while (self.manhwa_dir / candidate).exists():
            candidate = f"{base_safe}-{suffix}"
            suffix += 1
        manhwa_root = self.manhwa_dir / candidate
        manhwa_root.mkdir(parents=True, exist_ok=True)
        en_root = manhwa_root / "en"
        en_root.mkdir(parents=True, exist_ok=True)
        fa_root = manhwa_root / "fa"
        fa_root.mkdir(parents=True, exist_ok=True)
        dot_t4 = manhwa_root / ".t4"
        dot_t4.mkdir(parents=True, exist_ok=True)
        chapters_dir = dot_t4 / "chapters"
        chapters_dir.mkdir(parents=True, exist_ok=True)

        resolved_source_path = None
        if source_path:
            p = Path(source_path).resolve()
            if p.exists() and p.is_dir():
                resolved_source_path = str(p)
                source_mode = "folder"
        elif source_mode == "folder":
            resolved_source_path = str(en_root)

        now_iso = datetime.now(timezone.utc).isoformat()

        # پروژه بدون چپتر ساخته می‌شود؛ چپترها فقط وقتی ثبت می‌شوند که واقعاً دانلود یا اضافه شوند
        project_settings = settings or {
            "promoAction": "replace",
            "filterSlanted": False,
            "quality": 90,
        }
        # Initial manifest
        manifest = {
            "id": project_id,
            "name": clean_name,
            "createdAt": now_iso,
            "updatedAt": now_iso,
            "activeChapterId": None,
            "chapters": [],
            "step": 1,
            "sourceMode": source_mode,
            "sourcePath": resolved_source_path,
            "storagePath": str(manhwa_root),
            "enPath": str(en_root),
            "faPath": str(fa_root),
            "pages": [],
            "outFiles": [],
            "translated": "",
            "settings": project_settings,
        }
        # مانیفست باید داخل خود پوشهٔ manhwa/<name>/.t4 نوشته شود تا پروژه در همان درخت پیدا شود
        self._atomic_write_json(dot_t4 / "project.json", manifest)

        # Sync disk chapters if any exist in the folder already
        self.sync_project_folders(project_id, clean_name)

        return self.get_project(project_id)

    def get_project(self, project_id: str, chapter_id: Optional[str] = None, sync_folders: bool = True) -> Optional[Dict[str, Any]]:
        manifest_path = self._get_manifest_path(project_id)
        if not manifest_path.exists():
            return None
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
        except Exception:
            return None

        manifest = self._migrate_legacy_project_if_needed(manifest)
        if sync_folders:
            self.sync_project_folders(project_id, manifest.get("name"))
            try:
                with open(manifest_path, "r", encoding="utf-8") as f:
                    manifest = json.load(f)
            except Exception:
                pass

        target_ch_id = chapter_id or manifest.get("activeChapterId")
        if target_ch_id:
            ch_data = self.get_chapter(project_id, target_ch_id)
            if ch_data:
                manifest["step"] = ch_data.get("step", 1)
                manifest["pages"] = ch_data.get("pages", [])
                manifest["translated"] = ch_data.get("translated", "")
                manifest["outFiles"] = ch_data.get("outFiles", [])
                manifest["sourceMode"] = ch_data.get("sourceMode", manifest.get("sourceMode", "internal"))
                manifest["sourcePath"] = ch_data.get("sourcePath", manifest.get("sourcePath"))
                manifest["chapterName"] = ch_data.get("name", "چپتر ۱")
                manifest["chapterNumber"] = ch_data.get("chapterNumber", 1)
                manifest["activeChapterId"] = target_ch_id

        manifest["chapters"] = self._sort_chapters(manifest.get("chapters") or [])
        return manifest

    def save_project_state(self, project_id: str, state_update: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        current = self.get_project(project_id)
        if current is None:
            return None

        # به‌روزرسانی فیلدهای سطح بالای پروژه در صورت وجود
        if "name" in state_update and state_update["name"]:
            with self._manifest_lock:
                manifest_path = self._get_manifest_path(project_id)
                if manifest_path.exists():
                    try:
                        with open(manifest_path, "r", encoding="utf-8") as f:
                            raw_m = json.load(f)
                        raw_m["name"] = state_update["name"]
                        self._atomic_write_json(manifest_path, raw_m)
                    except Exception:
                        pass

        active_ch_id = current.get("activeChapterId")
        if not active_ch_id:
            # پروژهٔ تازه هیچ چپتری ندارد؛ فقط وقتی کار واقعی (تصویر/ترجمه) ثبت می‌شود چپتر ساخته می‌شود
            has_work = bool(
                state_update.get("pages")
                or state_update.get("translated")
                or state_update.get("outFiles")
                or (state_update.get("step") or 1) > 1
            )
            if not has_work:
                return current
            created = self.create_chapter(project_id)
            active_ch_id = created.get("id")
            self.set_active_chapter(project_id, active_ch_id)

        if active_ch_id:
            self.save_chapter_state(project_id, active_ch_id, state_update)

        return self.get_project(project_id)

    def list_chapters(self, project_id: str) -> List[Dict[str, Any]]:
        manifest_path = self._get_manifest_path(project_id)
        if not manifest_path.exists():
            return []
        manifest = self.get_project(project_id)
        if not manifest:
            return []
        chapters = manifest.get("chapters", [])
        return self._sort_chapters(chapters)

    def create_chapter(
        self,
        project_id: str,
        name: Optional[str] = None,
        chapter_number: Optional[int] = None,
        source_path: Optional[str] = None,
        source_mode: str = "internal",
        settings: Optional[dict] = None,
    ) -> Dict[str, Any]:
        with self._manifest_lock:
            return self._create_chapter_locked(
                project_id=project_id,
                name=name,
                chapter_number=chapter_number,
                source_path=source_path,
                source_mode=source_mode,
                settings=settings,
            )

    def _create_chapter_locked(
        self,
        project_id: str,
        name: Optional[str] = None,
        chapter_number: Optional[int] = None,
        source_path: Optional[str] = None,
        source_mode: str = "internal",
        settings: Optional[dict] = None,
    ) -> Dict[str, Any]:
        manifest_path = self._get_manifest_path(project_id)
        if not manifest_path.exists():
            raise ValueError(f"پروژه {project_id} یافت نشد.")

        manifest = self.get_project(project_id)
        chapters = manifest.get("chapters", [])

        if chapter_number is None:
            existing_numbers = [c.get("chapterNumber", 0) for c in chapters if isinstance(c.get("chapterNumber"), int)]
            chapter_number = (max(existing_numbers) + 1) if existing_numbers else (len(chapters) + 1)

        if not name or not name.strip():
            name = f"چپتر {chapter_number}"
        else:
            name = name.strip()

        ch_id = f"chap_{uuid.uuid4().hex[:8]}"
        now_iso = datetime.now(timezone.utc).isoformat()

        # Ensure en and fa folders exist on disk for this chapter if project has storagePath
        manhwa_root = self.get_storage_path(manifest.get("name") or project_id)
        safe_ch_name = sanitize_filename(name, default="Chapter")
        nn = f"{int(chapter_number):02d}" if chapter_number is not None else "00"
        folder_name = f"{nn}-{safe_ch_name}"
        en_folder = manhwa_root / "en" / folder_name
        fa_folder = manhwa_root / "fa" / folder_name
        en_folder.mkdir(parents=True, exist_ok=True)
        fa_folder.mkdir(parents=True, exist_ok=True)

        resolved_source_path = str(en_folder.resolve())
        if source_path:
            p = Path(source_path).resolve()
            if p.exists() and p.is_dir():
                resolved_source_path = str(p)
                source_mode = "folder"
        else:
            source_mode = "folder"

        ch_data = {
            "id": ch_id,
            "projectId": project_id,
            "chapterNumber": chapter_number,
            "name": name,
            "createdAt": now_iso,
            "updatedAt": now_iso,
            "step": 1,
            "sourceMode": source_mode,
            "sourcePath": resolved_source_path,
            "pages": [],
            "outFiles": [],
            "translated": "",
            "settings": settings or manifest.get("settings", {
                "promoAction": "replace",
                "filterSlanted": False,
                "quality": 90,
            }),
        }

        self._atomic_write_json(self._get_chapter_path(project_id, ch_id), ch_data)

        ch_summary = {
            "id": ch_id,
            "chapterNumber": chapter_number,
            "name": name,
            "createdAt": now_iso,
            "updatedAt": now_iso,
            "step": 1,
            "totalPages": 0,
            "donePages": 0,
            "sourceMode": source_mode,
            "sourcePath": resolved_source_path,
        }

        with self._manifest_lock:
            with open(manifest_path, "r", encoding="utf-8") as f:
                raw_manifest = json.load(f)
            current_chapters = raw_manifest.get("chapters", [])
            current_chapters.append(ch_summary)
            raw_manifest["chapters"] = current_chapters
            raw_manifest["updatedAt"] = now_iso
            self._atomic_write_json(manifest_path, raw_manifest)

        return ch_data

    def get_chapter(self, project_id: str, chapter_id: str) -> Optional[Dict[str, Any]]:
        ch_path = self._get_chapter_path(project_id, chapter_id)
        if not ch_path.exists():
            return None
        try:
            with open(ch_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def save_chapter_state(self, project_id: str, chapter_id: str, state_update: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        ch_data = self.get_chapter(project_id, chapter_id)
        if ch_data is None:
            return None

        allowed_keys = {
            "name", "step", "pages", "outFiles", "combined", "translated",
            "cleanDone", "cleanReviewed", "renderDone", "zipDone", "markedDone", "settings", "sourcePath", "sourceMode", "chapterNumber",
        }
        for k, v in state_update.items():
            if k in allowed_keys and v is not None:
                ch_data[k] = v

        now_iso = datetime.now(timezone.utc).isoformat()
        ch_data["updatedAt"] = now_iso
        self._atomic_write_json(self._get_chapter_path(project_id, chapter_id), ch_data)

        # Update summary in project.json
        with self._manifest_lock:
            manifest_path = self._get_manifest_path(project_id)
            if manifest_path.exists():
                try:
                    with open(manifest_path, "r", encoding="utf-8") as f:
                        manifest = json.load(f)
                    chapters = manifest.get("chapters", [])
                    pages = ch_data.get("pages", [])
                    done_count = sum(1 for p in pages if p.get("state") == "done")
                    for ch in chapters:
                        if ch.get("id") == chapter_id:
                            ch["name"] = ch_data.get("name", ch.get("name"))
                            ch["chapterNumber"] = ch_data.get("chapterNumber", ch.get("chapterNumber"))
                            ch["step"] = ch_data.get("step", ch.get("step", 1))
                            ch["totalPages"] = len(pages)
                            ch["donePages"] = done_count
                            ch["hasExtracted"] = len(pages) > 0
                            ch["hasTranslated"] = bool(str(ch_data.get("translated") or "").strip())
                            ch["cleanDone"] = bool(ch_data.get("cleanDone"))
                            ch["cleanReviewed"] = bool(ch_data.get("cleanReviewed"))
                            ch["renderDone"] = bool(ch_data.get("renderDone"))
                            ch["zipDone"] = bool(ch_data.get("zipDone"))
                            ch["markedDone"] = bool(ch_data.get("markedDone"))
                            ch["updatedAt"] = now_iso
                            if ch_data.get("sourcePath"):
                                ch["sourcePath"] = ch_data["sourcePath"]
                            if ch_data.get("sourceMode"):
                                ch["sourceMode"] = ch_data["sourceMode"]
                            break
                    manifest["chapters"] = chapters
                    manifest["updatedAt"] = now_iso
                    self._atomic_write_json(manifest_path, manifest)
                except Exception:
                    pass

        return ch_data

    def _cleanup_jobs_for_ids(self, job_ids: set[str]) -> None:
        jobs_dir = self.data_dir / "jobs"
        if not jobs_dir.exists() or not job_ids:
            return
        for jid in job_ids:
            if not jid:
                continue
            jdir = jobs_dir / str(jid)
            if jdir.is_dir():
                shutil.rmtree(jdir, ignore_errors=True)

    def delete_chapter(self, project_id: str, chapter_id: str) -> bool:
        ch_path = self._get_chapter_path(project_id, chapter_id)
        ch_data = self.get_chapter(project_id, chapter_id)
        jids: set[str] = set()
        if ch_data:
            jids = {
                str(p.get("jobId"))
                for p in (ch_data.get("pages") or []) + (ch_data.get("outFiles") or [])
                if isinstance(p, dict) and p.get("jobId")
            }
        if ch_path.exists():
            try:
                ch_path.unlink()
            except Exception:
                pass

        manifest_path = self._get_manifest_path(project_id)
        if not manifest_path.exists():
            return False

        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
            chapters = [c for c in manifest.get("chapters", []) if c.get("id") != chapter_id]
            manifest["chapters"] = chapters
            if manifest.get("activeChapterId") == chapter_id:
                manifest["activeChapterId"] = chapters[0]["id"] if chapters else None
            manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
            self._atomic_write_json(manifest_path, manifest)

            # Only remove job directories that are not still referenced by any remaining chapter.
            if jids:
                referenced_jids: set[str] = set()
                for rem in chapters:
                    rem_id = rem.get("id")
                    if not rem_id:
                        continue
                    rem_data = self.get_chapter(project_id, rem_id)
                    if rem_data:
                        referenced_jids.update(
                            str(p.get("jobId"))
                            for p in (rem_data.get("pages") or []) + (rem_data.get("outFiles") or [])
                            if isinstance(p, dict) and p.get("jobId")
                        )
                self._cleanup_jobs_for_ids(jids - referenced_jids)

            # Remove the chapter's on-disk en/ and fa/ folders (with their images)
            # so a deleted chapter is not resurrected by the next sync.
            if ch_data and ch_data.get("name"):
                ch_name = ch_data["name"]
                manhwa_root = self.get_storage_path(manifest.get("name") or project_id)
                try:
                    root_resolved = manhwa_root.resolve()
                except Exception:
                    root_resolved = None
                folders_to_remove = [manhwa_root / "en" / ch_name, manhwa_root / "fa" / ch_name]
                if ch_data.get("sourcePath"):
                    src_p = Path(ch_data["sourcePath"])
                    folders_to_remove.append(src_p)
                    folders_to_remove.append(manhwa_root / "fa" / src_p.name)
                for folder in folders_to_remove:
                    try:
                        resolved = folder.resolve()
                        inside_root = root_resolved is not None and root_resolved in resolved.parents
                        if inside_root and resolved.is_dir():
                            shutil.rmtree(resolved, ignore_errors=True)
                    except Exception:
                        pass

            return True
        except Exception:
            return False

    def set_active_chapter(self, project_id: str, chapter_id: str) -> Optional[Dict[str, Any]]:
        ch = self.get_chapter(project_id, chapter_id)
        if not ch:
            return None
        manifest_path = self._get_manifest_path(project_id)
        if not manifest_path.exists():
            return None
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
            manifest["activeChapterId"] = chapter_id
            manifest["updatedAt"] = datetime.now(timezone.utc).isoformat()
            self._atomic_write_json(manifest_path, manifest)
            return self.get_project(project_id, chapter_id)
        except Exception:
            return None

    def delete_project(self, project_id: str) -> bool:
        proj_dir = self._get_project_dir(project_id)
        if not proj_dir.exists():
            return False
        try:
            # ابتدا مشخصات پروژه را می‌خوانیم تا پوشه فیزیکی manhwa را پیدا کنیم
            proj = self.get_project(project_id)
            if proj and proj.get("name"):
                manhwa_root = self.get_storage_path(proj["name"])
                if manhwa_root.exists() and manhwa_root.is_dir():
                    shutil.rmtree(manhwa_root, ignore_errors=True)

            shutil.rmtree(proj_dir, ignore_errors=True)
            return True
        except Exception:
            return False

    def scan_local_folder(self, folder_path: str) -> List[Dict[str, Any]]:
        p = Path(folder_path).resolve()
        if not p.exists() or not p.is_dir():
            return []

        entries = []
        for file_path in p.iterdir():
            if file_path.is_file() and file_path.suffix.lower() in IMAGE_EXTENSIONS:
                try:
                    size = file_path.stat().st_size
                    entries.append({
                        "name": file_path.name,
                        "path": str(file_path),
                        "size": size,
                        "extension": file_path.suffix.lower(),
                    })
                except Exception:
                    continue

        entries.sort(key=lambda x: natural_sort_key(x["name"]))
        return entries


def pick_folder_native(title: str = "انتخاب پوشه تصاویر مانگا / وبتون", initial_dir: str = "") -> str:
    """Opens native Windows folder picker dialog in an isolated process to ensure it appears in the foreground."""
    import subprocess
    import sys

    # 1. First attempt: Tkinter askdirectory in a dedicated Python subprocess (clean Win32 STA thread)
    picker_script = (
        "import sys, os, tkinter as tk\n"
        "from tkinter import filedialog\n"
        "from pathlib import Path\n"
        "try:\n"
        "    root = tk.Tk()\n"
        "    root.overrideredirect(True)\n"
        "    root.geometry('0x0+0+0')\n"
        "    root.attributes('-topmost', True)\n"
        "    root.lift()\n"
        "    root.focus_force()\n"
        "    title = sys.argv[1] if len(sys.argv) > 1 else 'انتخاب پوشه'\n"
        "    init_dir = sys.argv[2] if len(sys.argv) > 2 and os.path.isdir(sys.argv[2]) else os.path.expanduser('~')\n"
        "    selected = filedialog.askdirectory(parent=root, title=title, initialdir=init_dir, mustexist=True)\n"
        "    root.destroy()\n"
        "    if selected:\n"
        "        print(str(Path(selected).resolve()))\n"
        "except Exception:\n"
        "    pass\n"
    )

    try:
        proc = subprocess.run(
            [sys.executable, "-c", picker_script, title, initial_dir],
            capture_output=True,
            text=True,
            timeout=300,
        )
        chosen = proc.stdout.strip()
        if chosen and os.path.isdir(chosen):
            return str(Path(chosen).resolve())
    except Exception:
        pass

    # 2. Second attempt: PowerShell FolderBrowserDialog with topmost owner form
    try:
        ps_code = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$form = New-Object System.Windows.Forms.Form; "
            "$form.TopMost = $true; "
            "$form.Width = 0; $form.Height = 0; "
            "$form.StartPosition = 'CenterScreen'; "
            "$form.Show(); "
            "$form.BringToFront(); "
            "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; "
            f"$dialog.Description = '{title}'; "
            "$dialog.ShowNewFolderButton = $false; "
            "$res = $dialog.ShowDialog($form); "
            "$form.Dispose(); "
            "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { "
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
            "Write-Output $dialog.SelectedPath "
            "}"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_code],
            capture_output=True,
            text=True,
            timeout=300,
        )
        chosen = proc.stdout.strip()
        if chosen and os.path.isdir(chosen):
            return str(Path(chosen).resolve())
    except Exception:
        pass

    return ""

