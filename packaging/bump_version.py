"""نسخه را یک‌جا در همهٔ جاهایی که تکرار شده بالا می‌برد.

    python packaging/bump_version.py 0.1.37

نسخه باید قالب سادهٔ X.Y.Z داشته باشد (بدون pre-release).

فایل‌ها: version.json، frontend/package.json، frontend/package-lock.json،
backend/pyproject.toml و بند نسخه در README. تست
backend/tests/test_version_consistency.py همین هم‌خوانی را کنترل می‌کند.
"""
import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SEMVER = re.compile(r"\d+\.\d+\.\d+")
JSON_VERSION = re.compile(r'("version"\s*:\s*")([^"]+)(")')


def _replace(root: Path, path: Path, text: str, pattern: re.Pattern[str], new: str,
             count: int) -> str:
    """نسخهٔ قبلی گروه ۲ است؛ فقط همان با نسخهٔ تازه عوض می‌شود."""
    updated, found = pattern.subn(lambda m: m.group(1) + new + m.group(3), text, count=count)
    if found != count:
        raise SystemExit(
            f"{path.relative_to(root).as_posix()}: انتظار {count} تطبیق بود، {found} پیدا شد"
        )
    return updated


def bump(root: Path, new: str) -> str:
    """همهٔ فایل‌های نسخه زیر `root` را به `new` می‌برد و نسخهٔ قبلی را برمی‌گرداند."""
    version_path = root / "version.json"
    old = json.loads(version_path.read_text(encoding="utf-8"))["version"]
    if old == new:
        return old

    plan = {
        version_path: [(JSON_VERSION, 1), (re.compile(r'("tag"\s*:\s*"v)([^"]+)(")'), 1)],
        root / "frontend" / "package.json": [(JSON_VERSION, 1)],
        # دو نسخهٔ پروژه در lockfile: نسخهٔ ریشه و نسخهٔ packages[""].
        root / "frontend" / "package-lock.json": [(JSON_VERSION, 2)],
        root / "backend" / "pyproject.toml": [(re.compile(r'(?m)^(version = ")([^"]+)(")'), 1)],
        root / "README.md": [(re.compile(r"(`version\.json`[^\n]*?`)(\d+\.\d+\.\d+)(`)"), 1)],
    }

    # اول همه را در حافظه می‌سازیم؛ اگر یکی جا نیفتاد هیچ فایلی نوشته نمی‌شود.
    updated: dict[Path, str] = {}
    for path, replacements in plan.items():
        text = path.read_text(encoding="utf-8")
        for pattern, count in replacements:
            text = _replace(root, path, text, pattern, new, count)
        updated[path] = text

    lock = json.loads(updated[root / "frontend" / "package-lock.json"])
    assert lock["version"] == lock["packages"][""]["version"] == new
    pyproject = tomllib.loads(updated[root / "backend" / "pyproject.toml"])
    assert pyproject["project"]["version"] == new

    for path, text in updated.items():
        path.write_bytes(text.encode("utf-8"))
        print(f"updated {path.relative_to(root).as_posix()}")
    return old


def main() -> int:
    if len(sys.argv) != 2 or not SEMVER.fullmatch(sys.argv[1]):
        print("usage: python packaging/bump_version.py X.Y.Z", file=sys.stderr)
        return 2
    new = sys.argv[1]
    old = bump(ROOT, new)
    print(f"version already {new}" if old == new else f"{old} -> {new}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
