"""نسخه در چند فایل و در README تکرار می‌شود؛ این تست مطمئن می‌شود همه یکی بمانند."""
import json
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# بند README که نسخهٔ مخزن را نام می‌برد؛ عمداً روی همین جمله لنگر شده تا مثال‌هایی
# مثل `v0.1.2` (نمونهٔ ساخت تگ) با آن قاطی نشوند.
README_VERSION = re.compile(r"`version\.json`[^\n]*?`(\d+\.\d+\.\d+)`")


def _json(relative: str) -> dict:
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))


def _pyproject_version() -> str:
    text = (ROOT / "backend" / "pyproject.toml").read_text(encoding="utf-8")
    return tomllib.loads(text)["project"]["version"]


def test_all_version_files_declare_the_same_version():
    expected = _json("version.json")["version"]
    lock = _json("frontend/package-lock.json")
    declared = {
        "frontend/package.json": _json("frontend/package.json")["version"],
        "frontend/package-lock.json": lock["version"],
        'frontend/package-lock.json packages[""]': lock["packages"][""]["version"],
        "backend/pyproject.toml": _pyproject_version(),
    }
    stale = {name: value for name, value in declared.items() if value != expected}
    assert not stale, f"version.json نسخهٔ {expected} است، ولی این فایل‌ها فرق دارند: {stale}"


def test_version_is_plain_semver():
    version = _json("version.json")["version"]
    assert re.fullmatch(r"\d+\.\d+\.\d+", version), (
        f"نسخه باید قالب سادهٔ X.Y.Z داشته باشد (بدون pre-release): {version}"
    )


def test_version_json_tag_matches_version():
    info = _json("version.json")
    assert info["tag"] == f"v{info['version']}", (
        f"tag در version.json با version هم‌خوان نیست: {info['tag']} ↔ {info['version']}"
    )


def test_readme_mentions_the_same_version():
    expected = _json("version.json")["version"]
    mentioned = README_VERSION.findall((ROOT / "README.md").read_text(encoding="utf-8"))
    assert mentioned == [expected], (
        f"بند README باید دقیقاً یک بار نسخهٔ version.json ({expected}) را نام ببرد؛ "
        f"یافت‌شده: {mentioned}"
    )
