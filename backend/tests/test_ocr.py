from io import BytesIO
from fastapi.testclient import TestClient
from PIL import Image
from app.main import app
from app import ocr


def create(client):
    image = BytesIO()
    Image.new('RGB', (20, 40), 'white').save(image, format='PNG')
    return client.post('/api/jobs', files={'file': ('image.png', image.getvalue(), 'image/png')}).json()['jobId']


def test_ocr_result_saved_and_retrieved(monkeypatch, tmp_path):
    monkeypatch.setenv('T4_DATA_DIR', str(tmp_path))
    lines = [{'text': 'Hello', 'confidence': 0.9, 'quad': [[1, 2], [3, 2], [3, 4], [1, 4]]}]
    monkeypatch.setattr(ocr, 'recognize', lambda path, on_progress=None: lines)
    with TestClient(app) as client:
        job = create(client)
        assert client.get(f'/api/jobs/{job}/ocr').status_code == 404
        response = client.post(f'/api/jobs/{job}/ocr')
        assert response.status_code == 200
        assert response.json()['lines'] == lines
        assert client.get(f'/api/jobs/{job}/ocr').json() == response.json()


def test_ocr_missing_model_is_explicit(monkeypatch, tmp_path):
    monkeypatch.setenv('T4_DATA_DIR', str(tmp_path))
    def missing(path, on_progress=None):
        raise ocr.OcrUnavailable('موتور نصب نشده است')
    monkeypatch.setattr(ocr, 'recognize', missing)
    with TestClient(app) as client:
        job = create(client)
        assert client.post(f'/api/jobs/{job}/ocr').status_code == 503
        assert client.get(f'/api/jobs/{job}/ocr').status_code == 404


def test_tall_page_is_read_in_strips_with_page_coordinates(monkeypatch, tmp_path):
    """صفحهٔ بلند نوار‌نوار خوانده می‌شود و کادرها به مختصات صفحه جابه‌جا می‌شوند."""
    from PIL import Image

    page = tmp_path / "tall.png"
    Image.new("RGB", (200, 2500), "white").save(page)
    calls = []

    def fake_read(image):
        calls.append(image.shape[0])
        return [([[10, 20], [90, 20], [90, 40], [10, 40]], f"line {len(calls)}", 0.9)]

    monkeypatch.setattr(ocr, "_read", fake_read)
    lines = ocr.recognize(page)
    assert calls == [1000, 1000, 700]
    # نوارها از ۰، ۹۰۰ و ۱۸۰۰ شروع می‌شوند (هم‌پوشانی ۱۰۰).
    assert [round(line["quad"][0][1]) for line in lines] == [20, 920, 1820]
    assert max(point[1] for line in lines for point in line["quad"]) <= 2500


def test_duplicate_detection_across_strip_overlap_is_removed(monkeypatch, tmp_path):
    """خطی که در هم‌پوشانی دو نوار دوبار دیده می‌شود، یک‌بار برگردانده می‌شود."""
    from PIL import Image

    page = tmp_path / "tall.png"
    Image.new("RGB", (200, 2500), "white").save(page)
    tops = iter([0, 900, 1800])

    def fake_read(image):
        top = next(tops)
        # همهٔ نوارها یک خط را در همان جای صفحه (y=980) می‌بینند.
        local = 980 - top
        return [([[10, local], [90, local], [90, local + 30], [10, local + 30]], "shared line", 0.9)]

    monkeypatch.setattr(ocr, "_read", fake_read)
    lines = ocr.recognize(page)
    assert [line["text"] for line in lines].count("shared line") == 1


def test_short_page_is_read_in_one_piece(monkeypatch, tmp_path):
    from PIL import Image

    page = tmp_path / "short.png"
    Image.new("RGB", (300, 400), "white").save(page)
    calls = []

    def fake_read(image):
        calls.append(image)
        return [([[5, 5], [95, 5], [95, 35], [5, 35]], "only", 0.8)]

    monkeypatch.setattr(ocr, "_read", fake_read)
    lines = ocr.recognize(page)
    assert len(calls) == 1
    assert lines[0]["quad"][0] == [5.0, 5.0]


def test_is_gpu_oom_detects_directml_and_cuda_messages():
    """خطای کمبود حافظهٔ GPU (DirectML و CUDA) باید شناخته شود، خطای دیگر نه."""
    assert ocr._is_gpu_oom(RuntimeError("8007000E Not enough memory resources are available"))
    assert ocr._is_gpu_oom(RuntimeError("CUDA error: out of memory"))
    assert ocr._is_gpu_oom(RuntimeError("OutOfMemory"))
    assert not ocr._is_gpu_oom(ValueError("boom"))
    assert not ocr._is_gpu_oom(FileNotFoundError("model missing"))


class _EngineFactory:
    """جانشین _engine که بعد از cache_clear موتور دوم را می‌دهد."""

    def __init__(self, first, second):
        self.first, self.second = first, second
        self.cleared = 0

    def cache_clear(self):
        self.cleared += 1

    def __call__(self):
        return self.first if self.cleared == 0 else self.second


def test_read_falls_back_to_cpu_engine_on_gpu_oom(monkeypatch):
    """OOM روی GPU نباید کل کار را بکشد؛ موتور روی CPU بازسازی و نوار دوباره خوانده می‌شود."""
    import numpy as np

    class OomEngine:
        def __call__(self, image):
            raise RuntimeError("8007000E Not enough memory resources are available")

    class OkEngine:
        def __call__(self, image):
            return [], None

    factory = _EngineFactory(OomEngine(), OkEngine())
    monkeypatch.setattr(ocr, "_engine", factory)
    monkeypatch.setattr(ocr, "_gpu_disabled", False)
    result = ocr._read(np.zeros((100, 100, 3), np.uint8))
    assert result == []
    assert factory.cleared == 1
    assert ocr._gpu_disabled is True


def test_read_does_not_fallback_on_non_oom_errors(monkeypatch):
    """خطای غیر-OOM نباید باعث بازسازی موتور شود؛ همان خطا بالا می‌آید."""
    import numpy as np

    class BrokenEngine:
        def __call__(self, image):
            raise ValueError("boom")

    factory = _EngineFactory(BrokenEngine(), BrokenEngine())
    monkeypatch.setattr(ocr, "_engine", factory)
    monkeypatch.setattr(ocr, "_gpu_disabled", False)
    try:
        ocr._read(np.zeros((100, 100, 3), np.uint8))
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError")
    assert factory.cleared == 0


def test_is_slanted_quad():
    # Horizontal line (0 deg)
    assert not ocr.is_slanted_quad([[10, 20], [100, 20], [100, 50], [10, 50]])
    # Slight natural tilt (3 deg) -> dy ~ 4.7 for dx=90
    assert not ocr.is_slanted_quad([[10, 20], [100, 24.7], [100, 54.7], [10, 50]])
    # Slanted SFX (SLURP: 15.9 deg)
    assert ocr.is_slanted_quad([[497.0, 0.0], [799.0, 86.0], [738.0, 337.0], [413.0, 228.0]])


def test_ocr_settings_toggle_filter_slanted(monkeypatch, tmp_path):
    monkeypatch.setenv('T4_DATA_DIR', str(tmp_path))
    slanted = {'text': 'SLURP', 'confidence': 0.93,
               'quad': [[497.0, 0.0], [799.0, 86.0], [738.0, 337.0], [413.0, 228.0]]}
    normal = {'text': 'HELLO', 'confidence': 0.98,
              'quad': [[100.0, 200.0], [300.0, 200.0], [300.0, 250.0], [100.0, 250.0]]}
    monkeypatch.setattr(ocr, 'recognize', lambda path, on_progress=None: [slanted, normal])

    with TestClient(app) as client:
        image = BytesIO()
        Image.new('RGB', (900, 400), 'white').save(image, format='PNG')
        job = client.post('/api/jobs', files={
            'file': ('image.png', image.getvalue(), 'image/png')}).json()['jobId']
        res = client.post(f'/api/jobs/{job}/ocr').json()
        # Default is filterSlanted=False -> all lines included (including slanted text)
        assert [l['text'] for l in res['lines']] == ['SLURP', 'HELLO']
        assert len(res['rawLines']) == 2

        # Toggle filterSlanted=True -> slanted line is excluded
        res_on = client.post(f'/api/jobs/{job}/ocr-settings', json={'filterSlanted': True}).json()
        assert res_on['ok'] is True
        assert res_on['filterSlanted'] is True
        ocr_doc = client.get(f'/api/jobs/{job}/ocr').json()
        assert [l['text'] for l in ocr_doc['lines']] == ['HELLO']

        # Toggle back to filterSlanted=False -> all lines included again
        res_off = client.post(f'/api/jobs/{job}/ocr-settings', json={'filterSlanted': False}).json()
        assert res_off['ok'] is True
        assert res_off['filterSlanted'] is False
        ocr_doc2 = client.get(f'/api/jobs/{job}/ocr').json()
        assert [l['text'] for l in ocr_doc2['lines']] == ['SLURP', 'HELLO']


def test_merge_horizontal_lines():
    # دو کادر چسبیده در یک تراز افقی ادغام می‌شوند
    left_part = {'text': '...IT', 'confidence': 0.8, 'quad': [[100, 200], [200, 200], [200, 250], [100, 250]]}
    right_part = {'text': 'BETTER BE', 'confidence': 0.95, 'quad': [[210, 198], [400, 198], [400, 252], [210, 252]]}
    merged = ocr._merge_horizontal_lines([left_part, right_part])
    assert len(merged) == 1
    assert merged[0]['text'] == '...IT BETTER BE'
    assert merged[0]['quad'][0][0] == 100
    assert merged[0]['quad'][1][0] == 400

    # دو خط عمودی با فاصله نباید ادغام شوند
    vertical1 = {'text': 'LINE 1', 'confidence': 0.9, 'quad': [[100, 100], [300, 100], [300, 140], [100, 140]]}
    vertical2 = {'text': 'LINE 2', 'confidence': 0.9, 'quad': [[100, 160], [300, 160], [300, 200], [100, 200]]}
    not_merged = ocr._merge_horizontal_lines([vertical1, vertical2])
    assert len(not_merged) == 2


    assert ocr._gpu_disabled is False


def test_read_does_not_retry_twice_when_gpu_already_disabled(monkeypatch):
    """اگر GPU قبلاً غیرفعال شده، OOM دوباره تلاش نمی‌شود (حلقهٔ بی‌نهایت نه)."""
    import numpy as np

    class OomEngine:
        def __call__(self, image):
            raise RuntimeError("8007000E Not enough memory resources are available")

    factory = _EngineFactory(OomEngine(), OomEngine())
    monkeypatch.setattr(ocr, "_engine", factory)
    monkeypatch.setattr(ocr, "_gpu_disabled", True)
    try:
        ocr._read(np.zeros((100, 100, 3), np.uint8))
    except RuntimeError:
        pass
    else:
        raise AssertionError("expected RuntimeError")
    assert factory.cleared == 0


def test_is_slanted_quad():
    # Horizontal line (0 deg)
    assert not ocr.is_slanted_quad([[10, 20], [100, 20], [100, 50], [10, 50]])
    # Slight natural tilt (3 deg) -> dy ~ 4.7 for dx=90
    assert not ocr.is_slanted_quad([[10, 20], [100, 24.7], [100, 54.7], [10, 50]])
    # Slanted SFX (SLURP: 15.9 deg)
    assert ocr.is_slanted_quad([[497.0, 0.0], [799.0, 86.0], [738.0, 337.0], [413.0, 228.0]])


def test_ocr_settings_toggle_filter_slanted(monkeypatch, tmp_path):
    monkeypatch.setenv('T4_DATA_DIR', str(tmp_path))
    slanted = {'text': 'SLURP', 'confidence': 0.93,
               'quad': [[497.0, 0.0], [799.0, 86.0], [738.0, 337.0], [413.0, 228.0]]}
    normal = {'text': 'HELLO', 'confidence': 0.98,
              'quad': [[100.0, 200.0], [300.0, 200.0], [300.0, 250.0], [100.0, 250.0]]}
    monkeypatch.setattr(ocr, 'recognize', lambda path, on_progress=None: [slanted, normal])

    with TestClient(app) as client:
        image = BytesIO()
        Image.new('RGB', (900, 400), 'white').save(image, format='PNG')
        job = client.post('/api/jobs', files={
            'file': ('image.png', image.getvalue(), 'image/png')}).json()['jobId']
        res = client.post(f'/api/jobs/{job}/ocr').json()
        # Default is filterSlanted=False -> all lines included (including slanted text)
        assert [l['text'] for l in res['lines']] == ['SLURP', 'HELLO']
        assert len(res['rawLines']) == 2

        # Toggle filterSlanted=True -> slanted line is excluded
        res_on = client.post(f'/api/jobs/{job}/ocr-settings', json={'filterSlanted': True}).json()
        assert res_on['ok'] is True
        assert res_on['filterSlanted'] is True
        ocr_doc = client.get(f'/api/jobs/{job}/ocr').json()
        assert [l['text'] for l in ocr_doc['lines']] == ['HELLO']

        # Toggle back to filterSlanted=False -> all lines included again
        res_off = client.post(f'/api/jobs/{job}/ocr-settings', json={'filterSlanted': False}).json()
        assert res_off['ok'] is True
        assert res_off['filterSlanted'] is False
        ocr_doc2 = client.get(f'/api/jobs/{job}/ocr').json()
        assert [l['text'] for l in ocr_doc2['lines']] == ['SLURP', 'HELLO']


def test_merge_horizontal_lines():
    # دو کادر چسبیده در یک تراز افقی ادغام می‌شوند
    left_part = {'text': '...IT', 'confidence': 0.8, 'quad': [[100, 200], [200, 200], [200, 250], [100, 250]]}
    right_part = {'text': 'BETTER BE', 'confidence': 0.95, 'quad': [[210, 198], [400, 198], [400, 252], [210, 252]]}
    merged = ocr._merge_horizontal_lines([left_part, right_part])
    assert len(merged) == 1
    assert merged[0]['text'] == '...IT BETTER BE'
    assert merged[0]['quad'][0][0] == 100
    assert merged[0]['quad'][1][0] == 400

    # دو خط عمودی با فاصله نباید ادغام شوند
    vertical1 = {'text': 'LINE 1', 'confidence': 0.9, 'quad': [[100, 100], [300, 100], [300, 140], [100, 140]]}
    vertical2 = {'text': 'LINE 2', 'confidence': 0.9, 'quad': [[100, 160], [300, 160], [300, 200], [100, 200]]}
    not_merged = ocr._merge_horizontal_lines([vertical1, vertical2])
    assert len(not_merged) == 2



def test_shift_keeps_vertical_rotation():
    """خط چهارتاییِ متن عمودی چرخشش را تا دیکشنری خط نگه می‌دارد؛ خط افقی چرخش ندارد."""
    quad = [[0, 0], [10, 0], [10, 100], [0, 100]]
    shifted = ocr._shift([(quad, 'ZOMBIE', 0.9, 90.0), (quad, 'HELLO', 0.9)], 0)
    assert shifted[0]['rotation'] == 90.0
    assert 'rotation' not in shifted[1]
    assert shifted[0]['quad'][0][1] == 0.0

def test_line_reread_detects_rotated_text(monkeypatch):
    """کادر بلند و باریکِ متن ۹۰ درجه: بازخوانی باید چرخش را تشخیص دهد و متن را درست برگرداند."""
    import numpy as np

    class TurnedEngine:
        """متن فقط وقتی خوانده می‌شود که افقی باشد؛ کادر عمودی را دست‌نیافتنی می‌کند."""

        def text_rec(self, crops):
            crop = crops[0]
            # قالب خروجی RapidOCR: ([ (متن، اطمینان)، … ], زمان)
            if crop.shape[0] > crop.shape[1]:
                return ([("BIEKING LY.", 0.95)], 0.0)
            return ([("ZOMBIE KING LV. 2", 0.97)], 0.0)

    tall_crop = np.zeros((420, 96, 3), dtype=np.uint8)
    monkeypatch.setattr(ocr, "_line_crop", lambda *args, **kwargs: tall_crop)

    text, confidence, rotation = ocr._read_line(
        TurnedEngine(), np.zeros((10, 10, 3), np.uint8),
        [[0.0, 0.0], [10.0, 0.0], [10.0, 100.0], [0.0, 100.0]],
    )

    assert text == "ZOMBIE KING LV. 2"
    assert confidence >= 0.9
    assert rotation == 90.0

def test_vertical_box_is_not_slanted():
    """کادر ۹۰ درجه متن عمودی است، نه افکت مایل؛ نباید فیلتر «متن‌های کج» حذفش کند."""
    vertical = [[210, 6089], [302, 6089], [297, 6408], [205, 6407]]
    slanted = [[497, 0], [799, 86], [738, 337], [413, 228]]
    assert ocr.is_slanted_quad(vertical) is False
    assert ocr.is_slanted_quad(slanted) is True


def test_merge_vertical_stacks_joins_split_caption():
    """دو کادر هم‌ستونِ یک عنوان عمودیِ تکه‌شده باید یک کادر شوند."""
    upper = ([[98, 5893], [307, 5893], [307, 6088], [98, 6088]], 'ZOMBIE', 0.99)
    lower = ([[210, 6089], [302, 6089], [297, 6408], [205, 6407]], 'BIEKING LY.', 0.92)
    merged = ocr._merge_vertical_stacks([upper, lower])
    assert len(merged) == 1
    quad = merged[0][0]
    assert quad[0][1] == 5893 and quad[2][1] == 6408


def test_vertical_reread_opens_the_box_and_keeps_the_digit(monkeypatch):
    """کادری که نویسهٔ آخرش بیرون برشِ نوار افتاده، با حاشیه از صفحه کامل کامل می‌شود."""
    import numpy as np

    monkeypatch.setattr(ocr, "_load_bgr", lambda path: np.zeros((400, 120, 3), np.uint8))
    monkeypatch.setattr(ocr, "_engine", lambda: object())

    seen = {}

    def fake_region(engine, image, x0, x1, y0, y1):
        seen["height"] = y1 - y0
        return "ZOMBIE KING LV. 2", 0.93, [[x0, y0 + 10], [x1, y0 + 10], [x1, y1 - 10], [x0, y1 - 10]]

    monkeypatch.setattr(ocr, "_read_vertical_region", fake_region)
    quad = [[100, 60], [200, 60], [200, 360], [100, 360]]
    lines = [{"quad": quad, "text": "ZOMBIE KING LY", "confidence": 0.91, "rotation": 90.0}]
    out = ocr._reread_vertical_lines(lines, "unused.webp")
    assert seen["height"] > 300          # ناحیهٔ خواندن گشوده می‌شود
    assert out[0]["text"] == "ZOMBIE KING LV. 2"
    assert out[0]["rotation"] == 90.0
    assert out[0]["quad"][2][1] > quad[2][1]   # کادر تا نویسهٔ خوانده‌شده باز می‌شود


def test_vertical_reread_leaves_neighbouring_text_alone(monkeypatch):
    """اگر خط دیگری بالای کادر باشد، حاشیه باز نمی‌شود تا متن همسایه وارد برش نشود."""
    import numpy as np

    monkeypatch.setattr(ocr, "_load_bgr", lambda path: np.zeros((400, 120, 3), np.uint8))
    monkeypatch.setattr(ocr, "_engine", lambda: object())
    calls = []
    monkeypatch.setattr(ocr, "_read_vertical_region", lambda *a, **k: calls.append(1) or None)
    lines = [
        {"quad": [[100, 70], [200, 70], [200, 370], [100, 370]], "text": "A", "confidence": 0.9},
        {"quad": [[100, 0], [200, 0], [200, 50], [100, 50]], "text": "B", "confidence": 0.9},
    ]
    out = ocr._reread_vertical_lines(lines, "unused.webp")
    assert [line["text"] for line in out] == ["A", "B"]
    assert calls == []


def test_vertical_reread_accepts_completed_level_number():
    """«۲» گم‌شده در کادر عمودی با رشد کادر پذیرفته می‌شود، نه با شمار نویسه‌ها."""
    assert ocr._accept_vertical_reread(
        "ZOMBIE BIE KING LV", 0.976, "ZOMBIE KING LV. 2", 0.957, 476, 539)
    assert not ocr._accept_vertical_reread(
        "ZOMBIE KING LV", 0.976, "ZOMBIE", 0.95, 476, 400)
