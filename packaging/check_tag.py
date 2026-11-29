"""بررسی هم‌خوانی تگ انتشار با نسخهٔ version.json.

    python packaging/check_tag.py v0.1.37
    python packaging/check_tag.py v0.1.37-rc.1
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# تگ پایدار `vX.Y.Z` و نامزد انتشار `vX.Y.Z-rcN` هر دو پذیرفته می‌شوند؛
# در نامزد انتشار فقط بخش عددی باید با version.json یکی باشد.
TAG = re.compile(r"v?(?P<version>\d+\.\d+\.\d+)(?:-rc\.?\d+)?")
FORMAT_HINT = "vX.Y.Z یا vX.Y.Z-rcN"


def check(root: Path, tag: str) -> str:
    """نسخهٔ تگ را با version.json می‌سنجد و در ناهم‌خوانی SystemExit می‌دهد."""
    version_path = root / "version.json"
    if not version_path.is_file():
        raise SystemExit(f"version.json پیدا نشد: {version_path}")

    matched = TAG.fullmatch(tag)
    if not matched:
        raise SystemExit(
            f"تگ {tag} قالب {FORMAT_HINT} ندارد؛ نام تگ باید مثل v0.1.37 یا "
            "v0.1.37-rc.1 باشد."
        )

    tag_version = matched.group("version")
    repo_version = json.loads(version_path.read_text(encoding="utf-8")).get("version", "")
    if tag_version != repo_version:
        raise SystemExit(
            f"تگ {tag} نسخهٔ {tag_version} را اعلام می‌کند ولی version.json نسخهٔ "
            f"{repo_version} است. نسخه را در version.json، frontend/package.json، "
            "frontend/package-lock.json و backend/pyproject.toml یکدست کنید یا تگ را اصلاح کنید."
        )
    return tag_version


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: python packaging/check_tag.py vX.Y.Z", file=sys.stderr)
        return 2
    version = check(ROOT, sys.argv[1])
    print(f"tag and version.json agree: {version}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
