"""آزمون بررسی هم‌خوانی تگ انتشار با version.json (packaging/check_tag.py)."""
import importlib.util
import json
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "packaging" / "check_tag.py"


def _load():
    spec = importlib.util.spec_from_file_location("check_tag", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader
    spec.loader.exec_module(module)
    return module


def _root(tmp_path: Path, version: str | None = "9.8.7") -> Path:
    if version is not None:
        (tmp_path / "version.json").write_text(
            json.dumps({"version": version}), encoding="utf-8"
        )
    return tmp_path


def test_matching_tag_returns_its_version(tmp_path):
    module = _load()
    assert module.check(_root(tmp_path), "v9.8.7") == "9.8.7"


def test_mismatching_tag_reports_both_versions(tmp_path):
    module = _load()
    with pytest.raises(SystemExit) as error:
        module.check(_root(tmp_path), "v9.8.6")
    message = str(error.value)
    assert "v9.8.6" in message
    assert "9.8.7" in message


def test_release_candidate_tag_returns_its_version(tmp_path):
    module = _load()
    assert module.check(_root(tmp_path), "v9.8.7-rc.1") == "9.8.7"


def test_release_candidate_tag_reports_mismatch(tmp_path):
    module = _load()
    with pytest.raises(SystemExit) as error:
        module.check(_root(tmp_path), "v9.8.6-rc.1")
    message = str(error.value)
    assert "v9.8.6-rc.1" in message
    assert "9.8.7" in message


def test_tag_without_semver_is_rejected(tmp_path):
    module = _load()
    with pytest.raises(SystemExit) as error:
        module.check(_root(tmp_path), "vfoo")
    assert "vX.Y.Z" in str(error.value)


@pytest.mark.parametrize("tag", ["v9.8.7-rc", "v9.8.7-beta.1", "v9.8-rc.1", "9.8.7.1"])
def test_malformed_release_candidate_tag_is_rejected(tmp_path, tag):
    module = _load()
    with pytest.raises(SystemExit) as error:
        module.check(_root(tmp_path), tag)
    assert "vX.Y.Z" in str(error.value)


def test_missing_version_file_is_reported(tmp_path):
    module = _load()
    with pytest.raises(SystemExit) as error:
        module.check(_root(tmp_path, version=None), "v9.8.7")
    assert "version.json" in str(error.value)
