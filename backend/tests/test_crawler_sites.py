"""اعتبارسنجی و ذخیرهٔ اسکریپت سایت‌های دانلودر (قابل ویرایش از رابط)."""
import pytest

from app import crawler_sites


@pytest.fixture
def script_env(tmp_path, monkeypatch):
    monkeypatch.setenv("T4_DATA_DIR", str(tmp_path))
    crawler_sites._cache.update({"key": None, "rules": [], "error": None})
    yield tmp_path
    crawler_sites._cache.update({"key": None, "rules": [], "error": None})


def test_default_script_is_valid():
    rules, error = crawler_sites.validate_script(crawler_sites.DEFAULT_SCRIPT)
    assert error is None
    assert [rule["name"] for rule in rules] == ["VortexScans"]
    assert rules[0]["domains"] == ["vortexscans.org"]
    assert callable(rules[0]["chapter_images"])


def test_syntax_error_is_reported_with_line():
    rules, error = crawler_sites.validate_script("SITE_RULES = [\n")
    assert rules == []
    assert error is not None
    assert "خط 1" in error


def test_missing_site_rules_is_rejected():
    rules, error = crawler_sites.validate_script("VALUE = 1\n")
    assert rules == []
    assert error is not None
    assert "SITE_RULES" in error


def test_invalid_entry_is_skipped_but_valid_rule_kept():
    source = """
SITE_RULES = [
    "not-a-rule",
    {"name": "Demo", "domains": "demo.com"},
]
"""
    rules, error = crawler_sites.validate_script(source)
    assert error is None
    assert rules == [
        {
            "name": "Demo",
            "domains": ["demo.com"],
            "chapter_images": None,
            "next_chapter_url": None,
        }
    ]


def test_save_and_reload(tmp_path, monkeypatch, script_env):
    monkeypatch.setenv("T4_DATA_DIR", str(tmp_path))
    crawler_sites._cache.update({"key": None, "rules": [], "error": None})

    assert not crawler_sites.script_path().is_file()
    seeded = crawler_sites.ensure_script()
    assert crawler_sites.script_path().is_file()
    assert "SITE_RULES" in seeded

    custom = seeded.replace('"name": "VortexScans"', '"name": "Renamed"')
    crawler_sites.save_script(custom)

    assert "Renamed" in crawler_sites.script_path().read_text(encoding="utf-8")
    rule = crawler_sites.find_rule("https://vortexscans.org/series/x/chapter-2")
    assert rule is not None and rule["name"] == "Renamed"

    # بازنشانی، نسخهٔ پیش‌فرض را برمی‌گرداند.
    crawler_sites.reset_script()
    rule = crawler_sites.find_rule("https://vortexscans.org/series/x/chapter-2")
    assert rule is not None and rule["name"] == "VortexScans"


def test_find_rule_matches_subdomain_and_ignores_unknown(script_env):
    crawler_sites.ensure_script()
    assert crawler_sites.find_rule("https://cdn.vortexscans.org/x") is not None
    assert crawler_sites.find_rule("https://example.com/x") is None
    assert crawler_sites.find_rule("") is None
