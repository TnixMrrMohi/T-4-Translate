"""آزمون‌های متنِ مرزِ صفحه‌ها: هیچ خطی نباید بیرون از کادر تصویرِ همان کار بماند.

باگِ واقعی: هنگام ساخت «نوار مرزی»، تصویر صفحه بریده می‌شد ولی ``rawLines`` قدیمیِ
تصویرِ بریده‌نشده در سند تازه می‌ماند؛ بعد از آن ``/ocr-settings`` خط‌ها را از همان
``rawLines`` بازمی‌ساخت و متنِ صفحهٔ کناری روی این صفحه ظاهر می‌شد.
"""
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("T4_DATA_DIR", str(tmp_path))
    with TestClient(app) as test_client:
        yield test_client


def _upload(client, path, width, height) -> str:
    Image.new("RGB", (width, height), (255, 255, 255)).save(path)
    return client.post("/api/jobs?mode=batch",
                       files={"file": ("page.png", path.read_bytes(), "image/png")}).json()["jobId"]


def _line(text: str, top: int, bottom: int, left: int = 40, right: int = 160) -> dict:
    return {"text": text, "confidence": 0.9,
            "quad": [[left, top], [right, top], [right, bottom], [left, bottom]]}


def _recognize_returning(*results):
    """هر فراخوانی OCR نتیجهٔ بعدی را برمی‌گرداند."""
    queue = list(results)

    def fake(path, on_progress=None):
        return queue.pop(0) if queue else []

    return fake


def _ocr_document(client, job_id: str) -> dict:
    response = client.get(f"/api/jobs/{job_id}/ocr")
    assert response.status_code == 200, response.text
    return response.json()


def _texts(document: dict) -> set[str]:
    return {line["text"] for line in document["lines"]}


def _assert_inside(document: dict, height: int) -> None:
    for key in ("lines", "rawLines"):
        for line in document.get(key) or []:
            ys = [point[1] for point in line["quad"]]
            assert max(ys) <= height + 1, f"{key}: {line['text']} بیرون از کادر {height} است"
            assert min(ys) >= -1, f"{key}: {line['text']} بالاتر از کادر است"


def test_stitched_pages_never_carry_lines_outside_their_own_image(client, tmp_path, monkeypatch):
    upper = _upload(client, tmp_path / "upper.png", 200, 900)
    lower = _upload(client, tmp_path / "lower.png", 200, 900)
    monkeypatch.setattr(
        "app.main.ocr.recognize",
        _recognize_returning(
            [_line("TOP", 100, 140), _line("BOUNDARY", 800, 840)],
            [_line("LOWER-SEAM", 100, 140), _line("BOTTOM", 700, 740)],
        ),
    )
    assert client.post(f"/api/jobs/{upper}/ocr").status_code == 200
    assert client.post(f"/api/jobs/{lower}/ocr").status_code == 200

    response = client.post("/api/batch/stitch", json={"upper": upper, "lower": lower})
    assert response.status_code == 200, response.text
    cut = response.json()
    upper_id, seam_id, lower_id = cut["upper"]["jobId"], cut["seam"]["jobId"], cut["lower"]["jobId"]

    top = _ocr_document(client, upper_id)
    _assert_inside(top, cut["upper"]["height"])
    assert _texts(top) == {"TOP"}
    assert "BOUNDARY" not in _texts(top)

    bottom = _ocr_document(client, lower_id)
    _assert_inside(bottom, cut["lower"]["height"])
    assert _texts(bottom) == {"BOTTOM"}
    assert "LOWER-SEAM" not in _texts(bottom)

    # نوار مرزی هر دو تکه را در خود دارد و هنوز خوانده نشده است.
    seam = client.get(f"/api/jobs/{seam_id}").json()
    assert cut["seam"]["upperPart"][0] == 0
    assert cut["seam"]["lowerPart"][0] == cut["seam"]["upperPart"][1]
    assert cut["seam"]["lowerPart"][1] == seam["height"]
    assert client.get(f"/api/jobs/{seam_id}/ocr").status_code == 404

    # همان باگ: سینکِ فیلتر مایل نباید خطوطِ قبل از برش را برگرداند.
    for job_id, height in ((upper_id, cut["upper"]["height"]),
                           (lower_id, cut["lower"]["height"])):
        settings = client.post(f"/api/jobs/{job_id}/ocr-settings", json={"filterSlanted": True})
        assert settings.status_code == 200, settings.text
        document = _ocr_document(client, job_id)
        _assert_inside(document, height)

    assert _texts(_ocr_document(client, upper_id)) == {"TOP"}
    assert _texts(_ocr_document(client, lower_id)) == {"BOTTOM"}


def test_ocr_drops_lines_that_fall_outside_the_image(client, tmp_path, monkeypatch):
    job = _upload(client, tmp_path / "page.png", 200, 300)
    monkeypatch.setattr(
        "app.main.ocr.recognize",
        _recognize_returning([_line("INSIDE", 40, 80), _line("PHANTOM", 900, 940)]),
    )
    assert client.post(f"/api/jobs/{job}/ocr").status_code == 200

    document = _ocr_document(client, job)
    _assert_inside(document, 300)
    assert _texts(document) == {"INSIDE"}


def test_ocr_settings_drop_stale_out_of_range_raw_lines(client, tmp_path, monkeypatch):
    job = _upload(client, tmp_path / "page.png", 200, 300)
    monkeypatch.setattr("app.main.ocr.recognize", _recognize_returning([_line("INSIDE", 40, 80)]))
    assert client.post(f"/api/jobs/{job}/ocr").status_code == 200

    # دادهٔ کهنهٔ نسخهٔ قبل: خط بیرون از کادر هم در lines و هم در rawLines.
    path = tmp_path / "jobs" / job / "ocr.json"
    document = json.loads(path.read_text(encoding="utf-8"))
    document["lines"] = document["lines"] + [_line("PHANTOM", 900, 940)]
    document["rawLines"] = list(document["lines"])
    path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")

    response = client.post(f"/api/jobs/{job}/ocr-settings", json={"filterSlanted": True})
    assert response.status_code == 200, response.text

    cleaned = _ocr_document(client, job)
    _assert_inside(cleaned, 300)
    assert _texts(cleaned) == {"INSIDE"}
    assert _texts({"lines": cleaned["rawLines"]}) == {"INSIDE"}
