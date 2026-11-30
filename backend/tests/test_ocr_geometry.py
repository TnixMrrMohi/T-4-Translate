"""آزمون کادرهای دستی خطوط OCR: هندسهٔ override، اعتبارسنجی و اثرش بر پاک‌سازی."""
import json
from io import BytesIO
from pathlib import Path

import pytest

from app import ocr, ocr_geometry
from app.main import app

LINE_ONE = [[40, 52], [100, 52], [100, 78], [40, 78]]
LINE_TWO = [[165, 52], [225, 52], [225, 78], [165, 78]]
BOX = [60, 40, 130, 90]


def _page():
    from PIL import Image, ImageDraw

    page = Image.new('RGB', (260, 150), 'white')
    draw = ImageDraw.Draw(page)
    draw.ellipse([15, 15, 120, 125], outline=(0, 0, 0), width=3)
    draw.ellipse([140, 15, 245, 125], outline=(0, 0, 0), width=3)
    draw.rectangle([45, 55, 95, 75], fill=(10, 10, 10))
    draw.rectangle([170, 55, 220, 75], fill=(10, 10, 10))
    return page


def _client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    monkeypatch.setenv('T4_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(ocr, 'recognize', lambda path, on_progress=None: [
        {'text': 'FIRST', 'confidence': .9, 'quad': LINE_ONE},
        {'text': 'SECOND', 'confidence': .9, 'quad': LINE_TWO},
    ])
    return TestClient(app)


def _prepare(client):
    buffer = BytesIO()
    _page().save(buffer, format='PNG')
    job = client.post('/api/jobs', files={'file': ('a.png', buffer.getvalue(), 'image/png')}).json()['jobId']
    client.post(f'/api/jobs/{job}/ocr')
    revision = client.get(f'/api/jobs/{job}/translation-source').json()['revision']
    client.post(f'/api/jobs/{job}/translations',
                json={'sourceRevision': revision, 'text': '[1] یک\n[2] دو'})
    return job


def _workspace(tmp_path, job):
    return Path(tmp_path) / 'jobs' / job


def test_sanitize_clamps_and_rejects_tiny_or_invalid_boxes():
    assert ocr_geometry.sanitize([-20, -5, 100, 60], 80, 40) == [0, 0, 79, 39]
    assert ocr_geometry.sanitize([10, 10, 14, 14], 200, 200) is None
    assert ocr_geometry.sanitize('nope', 200, 200) is None
    assert ocr_geometry.sanitize([10, 10, 40], 200, 200) is None


def test_write_read_roundtrip(tmp_path):
    boxes = ocr_geometry.write(tmp_path, {1: [10, 20, 80, 60], 2: [30, 30, 60, 60]})
    assert boxes == {1: [10, 20, 80, 60], 2: [30, 30, 60, 60]}
    assert ocr_geometry.path_for(tmp_path).name == 'ocr-overrides.json'
    assert ocr_geometry.read(tmp_path) == boxes
    assert ocr_geometry.digest(tmp_path)
    assert ocr_geometry.read(tmp_path / 'missing') == {}


def test_apply_rewrites_only_the_touched_line_and_keeps_the_input():
    lines = [{'text': 'FIRST', 'quad': LINE_ONE}, {'text': 'SECOND', 'quad': LINE_TWO}]
    applied = ocr_geometry.apply(lines, {1: BOX})

    assert lines[0]['quad'] == LINE_ONE and lines[1]['quad'] == LINE_TWO
    assert applied[1] is lines[1]
    assert applied[0]['text'] == 'FIRST'
    assert applied[0]['quad'] == [[60.0, 40.0], [130.0, 40.0], [130.0, 90.0], [60.0, 90.0]]


def test_apply_keeps_a_rotated_line_rotated():
    diagonal = [[40, 40], [100, 60], [94, 86], [34, 66]]   # خطِ کج
    applied = ocr_geometry.apply([{'quad': diagonal}], {1: [0, 0, 60, 46]})
    quad = applied[0]['quad']
    xs = [point[0] for point in quad]
    ys = [point[1] for point in quad]
    assert max(xs) != min(xs) and max(ys) != min(ys)
    # هر گوشه نسبتش با کادر قبلی را نگه داشته است، پس شکل چهارضلعی حفظ شده:
    # بردار گوشهٔ اول به دوم هم به همان نسبت کادر جدید مقیاس می‌شود (۶۰/۶۶ و ۱).
    edge_x = quad[1][0] - quad[0][0]
    edge_y = quad[1][1] - quad[0][1]
    assert edge_x == pytest.approx(60 * 60 / 66, abs=0.05)
    assert edge_y == pytest.approx(20.0, abs=0.05)
    assert all(-0.01 <= x <= 60.01 and -0.01 <= y <= 46.01 for x, y in quad)


def test_block_boxes_is_the_union_of_its_effective_lines():
    lines = [{'quad': LINE_ONE}, {'quad': LINE_TWO}]
    blocks = [{'number': 1, 'lines': [1, 2]}, {'number': 2, 'lines': []}]

    assert ocr_geometry.block_boxes(lines, blocks, {1: BOX}) == {1: [60, 40, 225, 90]}
    assert ocr_geometry.block_boxes(lines, blocks, {}) == {}
    patched = ocr_geometry.with_block_boxes(blocks, lines, {1: BOX})
    assert patched[0]['bbox'] == [60, 40, 225, 90] and patched[1] is blocks[1]


def test_api_get_put_delete_roundtrip(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        job = _prepare(client)
        before = client.get(f'/api/jobs/{job}/ocr-boxes').json()
        assert len(before['lines']) == 2 and len(before['blocks']) == 2
        assert before['lines'][0]['box'] == [40, 52, 100, 78]
        assert before['lines'][0]['overridden'] is False

        saved = client.put(f'/api/jobs/{job}/ocr-boxes', json={'lines': {'1': BOX}})
        assert saved.status_code == 200
        assert saved.json()['boxes'] == {'1': BOX}

        after = client.get(f'/api/jobs/{job}/ocr-boxes').json()
        assert after['lines'][0]['box'] == BOX and after['lines'][0]['overridden'] is True
        line_one_block = next(item for item in after['blocks'] if item['lines'] == [1])
        assert line_one_block['box'] == BOX and line_one_block['overridden'] is True
        assert after['geometryRevision'] != before['geometryRevision']

        cleared = client.put(f'/api/jobs/{job}/ocr-boxes', json={'lines': {'1': None}})
        assert cleared.status_code == 200 and cleared.json()['boxes'] == {}
        again = client.get(f'/api/jobs/{job}/ocr-boxes').json()
        assert again['lines'][0]['box'] == [40, 52, 100, 78]
        assert again['lines'][0]['overridden'] is False

        assert client.put(f'/api/jobs/{job}/ocr-boxes', json={'lines': {'1': BOX}}).status_code == 200
        reset = client.delete(f'/api/jobs/{job}/ocr-boxes')
        assert reset.status_code == 200 and reset.json()['boxes'] == {}
        assert client.get(f'/api/jobs/{job}/ocr-boxes').json()['lines'][0]['overridden'] is False


def test_api_rejects_unknown_lines_and_invalid_boxes(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        job = _prepare(client)
        assert client.put(f'/api/jobs/{job}/ocr-boxes', json={'lines': {'99': BOX}}).status_code == 400
        assert client.put(f'/api/jobs/{job}/ocr-boxes',
                          json={'lines': {'1': [10, 10, 14, 14]}}).status_code == 400
        assert client.get('/api/jobs/nope/ocr-boxes').status_code == 404


def test_block_override_moves_the_red_box_without_moving_lines_or_staling_translation(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        job = _prepare(client)
        revision = client.get(f'/api/jobs/{job}/translation-source').json()['revision']
        before = client.get(f'/api/jobs/{job}/ocr-boxes').json()
        line_box = before['lines'][0]['box']

        saved = client.put(f'/api/jobs/{job}/ocr-boxes', json={'blocks': {'1': [20, 20, 100, 90]}})
        assert saved.status_code == 200
        assert saved.json()['blockBoxes'] == {'1': [20, 20, 100, 90]}

        after = client.get(f'/api/jobs/{job}/ocr-boxes').json()
        assert after['lines'][0]['box'] == line_box
        assert after['lines'][0]['overridden'] is False
        assert after['blocks'][0]['box'] == [20, 20, 100, 90]
        assert after['blocks'][0]['overridden'] is True
        assert client.get(f'/api/jobs/{job}/translation-source').json()['revision'] == revision

        reset = client.put(f'/api/jobs/{job}/ocr-boxes', json={'blocks': {'1': None}})
        assert reset.status_code == 200
        assert client.get(f'/api/jobs/{job}/ocr-boxes').json()['blocks'][0]['box'] == line_box

        assert client.put(f'/api/jobs/{job}/ocr-boxes', json={'blocks': {'99': BOX}}).status_code == 400
        assert client.put(f'/api/jobs/{job}/ocr-boxes',
                          json={'blocks': {'1': [10, 10, 14, 14]}}).status_code == 400


def test_override_keeps_ocr_revision_and_bubble_cache(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        job = _prepare(client)
        revision = client.get(f'/api/jobs/{job}/translation-source').json()['revision']
        bubbles = _workspace(tmp_path, job) / 'bubbles.json'
        mtime = bubbles.stat().st_mtime_ns

        assert client.put(f'/api/jobs/{job}/ocr-boxes', json={'lines': {'1': BOX}}).status_code == 200

        assert client.get(f'/api/jobs/{job}/translation-source').json()['revision'] == revision
        assert bubbles.stat().st_mtime_ns == mtime


def test_clean_uses_the_moved_box_and_invalidates_the_old_clean_image(tmp_path, monkeypatch):
    pytest.importorskip('cv2')
    with _client(tmp_path, monkeypatch) as client:
        job = _prepare(client)
        # خط ۱ را روی محل خط ۲ می‌بریم؛ ترجمه و شماره‌گذاری نباید کهنه شوند.
        assert client.put(f'/api/jobs/{job}/ocr-boxes',
                          json={'lines': {'1': [165, 52, 225, 78]}}).status_code == 200
        assert client.post(f'/api/jobs/{job}/clean').status_code == 200

        meta = json.loads((_workspace(tmp_path, job) / 'clean-meta.json').read_text(encoding='utf-8'))
        assert meta['geometry']
        assert client.get(f'/api/jobs/{job}/clean').status_code == 200

        # کادر که عوض شود، تصویر پاک‌شدهٔ قبلی دیگر معتبر نیست.
        assert client.put(f'/api/jobs/{job}/ocr-boxes',
                          json={'lines': {'1': [80, 40, 140, 90]}}).status_code == 200
        assert client.get(f'/api/jobs/{job}/clean').status_code == 409
