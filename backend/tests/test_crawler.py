import pytest
from pathlib import Path
from app.chapter_numbers import chapter_title, parse_chapter_number
from app.crawler import MangaCrawler, sanitize_filename, extract_chapter_images


def test_sanitize_filename():
    assert sanitize_filename("Chapter 01: The Beginning?") == "Chapter 01_ The Beginning_"


def test_extract_chapter_images():
    html = '<div><img src="https://storage.vortexscans.org/upload/series/shadow/page-01.webp"></div>'
    imgs = extract_chapter_images(html, "https://vortexscans.org/series/shadow/chapter-1")
    assert len(imgs) == 1
    assert "page-01.webp" in imgs[0]


def test_chapter_number_parsing_supports_decimals():
    assert parse_chapter_number("https://site.com/series/x/chapter-0.5") == 0.5
    assert parse_chapter_number("Chapter 12.1") == 12.1
    assert parse_chapter_number("https://site.com/chapter-۰.۵") == 0.5
    assert parse_chapter_number("05") == 5
    assert parse_chapter_number("name-without-number", 7) == 7.0
    assert chapter_title(0.5) == "Chapter 0.5"
    assert chapter_title(2.0) == "Chapter 2"


def test_crawler_manifest(tmp_path):
    crawler = MangaCrawler(tmp_path / "proj")
    manifest = crawler.load_manifest()
    assert manifest["chapters"] == []
    assert (tmp_path / "proj" / "en").is_dir()
    assert (tmp_path / "proj" / "fa").is_dir()
