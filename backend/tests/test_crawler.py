import io
import pytest

from app.crawler import (
    _read_limited,
    is_valid_image_bytes,
    validate_public_http_url,
)


@pytest.mark.parametrize(
    "bad_url",
    [
        "file:///C:/Windows/System32/drivers/etc/hosts",
        "http://localhost/test",
        "http://127.0.0.1:8000/secret",
        "http://10.0.0.1/internal",
        "http://192.168.1.10/admin",
        "http://172.16.0.5/meta",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/loopback",
    ],
)
def test_validate_public_http_url_blocks_ssrf(bad_url):
    with pytest.raises(ValueError):
        validate_public_http_url(bad_url)


def test_validate_public_http_url_allows_public_https():
    url = "https://example.com/manga/chapter-1"
    assert validate_public_http_url(url) == url


def test_read_limited_enforces_max_bytes():
    data = b"x" * 2048
    assert _read_limited(io.BytesIO(data), 4096, "تست") == data
    with pytest.raises(ValueError, match="سقف مجاز"):
        _read_limited(io.BytesIO(data), 1024, "تست")


def test_is_valid_image_bytes():
    assert is_valid_image_bytes(b"\xff\xd8\xff\xe0rest") is True
    assert is_valid_image_bytes(b"\x89PNG\r\n\x1a\nrest") is True
    assert is_valid_image_bytes(b"RIFF\x00\x00\x00\x00WEBPrest") is True
    assert is_valid_image_bytes(b"<html><body>404</body></html>") is False
    assert is_valid_image_bytes(b"") is False
