import pytest
from pathlib import Path
from app.crawler import MangaCrawler, sanitize_filename, extract_chapter_images


def test_sanitize_filename():
    assert sanitize_filename("Chapter 01: The Beginning?") == "Chapter 01_ The Beginning_"


def test_extract_chapter_images():
    html = '<div><img src="https://storage.vortexscans.org/upload/series/shadow/page-01.webp"></div>'
    imgs = extract_chapter_images(html, "https://vortexscans.org/series/shadow/chapter-1")
    assert len(imgs) == 1
    assert "page-01.webp" in imgs[0]


def test_crawler_manifest(tmp_path):
    crawler = MangaCrawler(tmp_path / "proj")
    manifest = crawler.load_manifest()
    assert manifest["chapters"] == []
    assert (tmp_path / "proj" / "en").is_dir()
    assert (tmp_path / "proj" / "fa").is_dir()
