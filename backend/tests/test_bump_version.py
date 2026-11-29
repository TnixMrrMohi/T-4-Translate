"""آزمون اسکریپت bump نسخه روی یک کپی موقت از فایل‌های نسخه."""
import importlib.util
import json
import re
import sys
import tomllib
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "packaging" / "bump_version.py"
FILES = (
    "version.json",
    "README.md",
    "frontend/package.json",
    "frontend/package-lock.json",
    "backend/pyproject.toml",
)


def _load():
    spec = importlib.util.spec_from_file_location("bump_version", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader
    spec.loader.exec_module(module)
    return module


def _copy(root: Path) -> Path:
    """کپی فایل‌های واقعی تا تست به قالب فعلی مخزن وابسته بماند."""
    for relative in FILES:
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((REPO / relative).read_bytes())
    return root


def _readme_version(root: Path) -> str:
    text = (root / "README.md").read_text(encoding="utf-8")
    match = re.search(r"`version\.json`[^\n]*?`(\d+\.\d+\.\d+)`", text)
    assert match, "بند نسخه در README کپی‌شده پیدا نشد"
    return match.group(1)


def test_bump_updates_every_version_location_in_a_copy(tmp_path):
    root = _copy(tmp_path)
    module = _load()
    old = json.loads((root / "version.json").read_text(encoding="utf-8"))["version"]
    assert module.bump(root, "9.8.7") == old

    info = json.loads((root / "version.json").read_text(encoding="utf-8"))
    package = json.loads((root / "frontend/package.json").read_text(encoding="utf-8"))
    lock = json.loads((root / "frontend/package-lock.json").read_text(encoding="utf-8"))
    pyproject = tomllib.loads((root / "backend/pyproject.toml").read_text(encoding="utf-8"))

    assert info["version"] == "9.8.7"
    assert info["tag"] == "v9.8.7"
    assert package["version"] == "9.8.7"
    assert lock["version"] == "9.8.7"
    assert lock["packages"][""]["version"] == "9.8.7"
    assert pyproject["project"]["version"] == "9.8.7"
    assert _readme_version(root) == "9.8.7"


def test_bump_to_the_current_version_changes_nothing(tmp_path):
    root = _copy(tmp_path)
    before = {relative: (root / relative).read_bytes() for relative in FILES}
    module = _load()
    current = json.loads((root / "version.json").read_text(encoding="utf-8"))["version"]

    assert module.bump(root, current) == current
    assert {relative: (root / relative).read_bytes() for relative in FILES} == before


def test_bump_is_all_or_nothing_when_a_file_does_not_match(tmp_path):
    root = _copy(tmp_path)
    readme = root / "README.md"
    readme.write_text(
        re.sub(
            r"`version\.json`[^\n]*?`\d+\.\d+\.\d+`",
            "version.json",
            readme.read_text(encoding="utf-8"),
        ),
        encoding="utf-8",
    )
    before = {relative: (root / relative).read_bytes() for relative in FILES}

    with pytest.raises(SystemExit):
        _load().bump(root, "9.8.7")

    assert {relative: (root / relative).read_bytes() for relative in FILES} == before


def test_bump_leaves_dependency_versions_alone(tmp_path):
    root = _copy(tmp_path)
    _load().bump(root, "9.8.7")

    lock = json.loads((root / "frontend/package-lock.json").read_text(encoding="utf-8"))
    assert lock["packages"]["node_modules/react"]["version"] == "18.3.1"
    assert lock["packages"]["node_modules/react-dom"]["version"] == "18.3.1"


def test_bump_repairs_a_lockfile_that_drifted(tmp_path):
    root = _copy(tmp_path)
    current = json.loads((root / "version.json").read_text(encoding="utf-8"))["version"]
    lock_path = root / "frontend/package-lock.json"
    lock_path.write_text(
        lock_path.read_text(encoding="utf-8").replace(
            f'"version": "{current}"', '"version": "0.1.32"', 2
        ),
        encoding="utf-8",
    )

    _load().bump(root, "9.8.7")

    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    assert lock["version"] == lock["packages"][""]["version"] == "9.8.7"


def test_cli_rejects_missing_or_malformed_arguments(monkeypatch):
    module = _load()
    monkeypatch.setattr(sys, "argv", ["bump_version.py", "1.2"])
    assert module.main() == 2
    monkeypatch.setattr(sys, "argv", ["bump_version.py"])
    assert module.main() == 2
