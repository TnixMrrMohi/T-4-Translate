"""آزمون دسته‌بندی بالن؛ تصاویر مصنوعی‌اند و کادرهای OCR دستی ساخته می‌شوند."""
import math
import random
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from app import bubbles


def _page(path: Path, draw_shapes, size=(600, 800)) -> Path:
    image = Image.new("L", size, 255)
    draw = ImageDraw.Draw(image)
    draw_shapes(draw, size)
    image.save(path)
    return path


def _line(quad):
    return {"text": "x", "confidence": 0.9,
            "quad": [[quad[0], quad[1]], [quad[2], quad[1]], [quad[2], quad[3]], [quad[0], quad[3]]]}


def _text_lines(cx, cy, count=2, width=120, height=22):
    lines = []
    for index in range(count):
        top = cy - (count * (height + 8)) // 2 + index * (height + 8)
        lines.append(_line([cx - width // 2, top, cx + width // 2, top + height]))
    return lines


def _analyze(tmp_path, path, lines):
    return bubbles.analyze(path, lines)


def test_ellipse_bubble_is_speech(tmp_path):
    def shapes(draw, size):
        draw.ellipse([150, 250, 450, 550], outline=0, width=4)
        draw.ellipse([440, 400, 470, 430], fill=0)  # دنبالهٔ بالن
    page = _page(tmp_path / "speech.png", shapes)
    result = _analyze(tmp_path, page, _text_lines(300, 400))
    assert result["bubbles"], result
    bubble = result["bubbles"][0]
    assert bubble["kind"] == "speech", bubble
    assert bubble["lines"] == [1, 2]
    assert bubble["fonts"] == ["Koodak Bold", "Roya Bold"]
    assert bubble["style"]["bold"] is True


def test_rectangle_bubble_is_square(tmp_path):
    def shapes(draw, size):
        draw.rectangle([120, 200, 480, 500], outline=0, width=4)
    page = _page(tmp_path / "square.png", shapes)
    result = _analyze(tmp_path, page, _text_lines(300, 350))
    assert result["bubbles"][0]["kind"] == "square", result["bubbles"][0]


def test_hexagon_bubble_is_hexagon(tmp_path):
    def shapes(draw, size):
        points = []
        for index in range(6):
            angle = math.radians(60 * index - 30)
            points.append((300 + 180 * math.cos(angle), 350 + 170 * math.sin(angle)))
        draw.polygon(points, outline=0, width=4)
    page = _page(tmp_path / "hex.png", shapes)
    result = _analyze(tmp_path, page, _text_lines(300, 350))
    assert result["bubbles"][0]["kind"] == "hexagon", result["bubbles"][0]


def test_spiky_bubble_is_shout(tmp_path):
    def shapes(draw, size):
        points = []
        for index in range(20):
            radius = 200 if index % 2 == 0 else 110
            angle = math.radians(18 * index)
            points.append((300 + radius * math.cos(angle), 350 + radius * math.sin(angle)))
        draw.polygon(points, outline=0, width=3)
    page = _page(tmp_path / "shout.png", shapes)
    result = _analyze(tmp_path, page, _text_lines(300, 350))
    assert result["bubbles"][0]["kind"] in {"shout", "solar", "monster"}, result["bubbles"][0]


def test_thought_dots_make_thought_bubble(tmp_path):
    def shapes(draw, size):
        draw.ellipse([220, 250, 480, 470], outline=0, width=4)
        draw.ellipse([170, 490, 196, 516], outline=0, width=3)
        draw.ellipse([130, 530, 150, 550], outline=0, width=3)
    page = _page(tmp_path / "thought.png", shapes)
    result = _analyze(tmp_path, page, _text_lines(350, 360, count=1))
    assert result["bubbles"][0]["kind"] == "thought_bubble", result["bubbles"][0]


def test_text_without_bubble_is_outside(tmp_path, monkeypatch):
    from app import textdet
    monkeypatch.setattr(textdet, "masks", lambda _image: {})
    def shapes(draw, size):
        for index in range(3):
            draw.rectangle([100, 100 + index * 40, 500, 125 + index * 40], fill=0)
    page = _page(tmp_path / "outside.png", shapes)
    lines = [_line([100, 100 + index * 40, 500, 125 + index * 40]) for index in range(3)]
    result = _analyze(tmp_path, page, lines)
    assert len(result["bubbles"]) == 1
    bubble = result["bubbles"][0]
    assert bubble["kind"] == "outside"
    assert bubble["lines"] == [1, 2, 3]
    assert {variant["id"] for variant in bubble["variants"]} >= {"outside_whisper", "system"}


def test_trembling_edge_is_fear(tmp_path):
    def shapes(draw, size):
        random.seed(7)
        points = []
        for index in range(160):
            angle = math.radians(index * 360 / 160)
            radius = 170 + random.uniform(-9, 9)
            points.append((300 + radius * math.cos(angle), 350 + radius * math.sin(angle)))
        draw.polygon(points, outline=0, width=3)
    page = _page(tmp_path / "fear.png", shapes)
    kind = _analyze(tmp_path, page, _text_lines(300, 350))["bubbles"][0]["kind"]
    assert kind in {"fear", "speech"}, kind


def test_two_bubbles_get_separate_entries(tmp_path):
    def shapes(draw, size):
        draw.ellipse([60, 80, 260, 260], outline=0, width=4)
        draw.rectangle([320, 420, 560, 620], outline=0, width=4)
    page = _page(tmp_path / "two.png", shapes)
    lines = _text_lines(160, 170, count=1) + _text_lines(440, 520, count=1)
    result = _analyze(tmp_path, page, lines)
    kinds = sorted(bubble["kind"] for bubble in result["bubbles"])
    assert kinds == ["speech", "square"], result["bubbles"]
    assert sorted(number for bubble in result["bubbles"] for number in bubble["lines"]) == [1, 2]


def test_catalog_matches_the_pdf_lists():
    assert bubbles.BUBBLE_TYPES["shout"]["fonts"][0] == "Afsaneh"
    assert "B Morvarid" in bubbles.BUBBLE_TYPES["thought_bubble"]["fonts"]
    assert bubbles.BUBBLE_TYPES["hexagon"]["fonts"] == ["Farnaz"]
    assert "Dast Nevis" in bubbles.BUBBLE_TYPES["outside"]["variants"]["outside_whisper"]["fonts"]
    assert "Dima Abdi" in bubbles.BUBBLE_TYPES["outside"]["variants"]["technique"]["fonts"]
    assert bubbles.BUBBLE_TYPES["solar"]["style"]["italic"] is True


def test_overlay_draws_every_bubble(tmp_path):
    def shapes(draw, size):
        draw.ellipse([150, 250, 450, 550], outline=0, width=4)
    page = _page(tmp_path / "overlay.png", shapes)
    document = _analyze(tmp_path, page, _text_lines(300, 400))
    image = bubbles.overlay(page, document, max_side=400)
    assert image.width <= 400 and image.height <= 400
    assert image.getbbox() is not None


def test_invalid_quad_goes_outside(tmp_path):
    def shapes(draw, size):
        draw.ellipse([150, 250, 450, 550], outline=0, width=4)
    page = _page(tmp_path / "bad.png", shapes)
    result = bubbles.analyze(page, [{"text": "x", "quad": [[0, 0], [1, 1]]}, _line([250, 380, 350, 420])])
    outside = [bubble for bubble in result["bubbles"] if bubble["kind"] == "outside"][0]
    assert outside["lines"] == [1]


def test_missing_file_raises(tmp_path):
    with pytest.raises(bubbles.BubbleError):
        bubbles.analyze(tmp_path / "nope.png", [])


def _merged_page(path):
    """دو بالن که هم را لمس کرده‌اند (مثل «I'VE SLOWED…» و «WE MAY CONVERSE…»)."""
    def shapes(draw, size):
        draw.ellipse([60, 80, 330, 330], outline=0, width=4)
        draw.ellipse([240, 260, 560, 560], outline=0, width=4)
    return _page(path, shapes, size=(600, 700))


def test_touching_bubbles_are_split_into_two(tmp_path):
    page = _merged_page(tmp_path / "merged.png")
    lines = (_text_lines(190, 165, count=1, width=120)
             + _text_lines(190, 200, count=1, width=140)
             + _text_lines(390, 380, count=1, width=120)
             + _text_lines(390, 420, count=1, width=130))
    result = bubbles.analyze(page, lines)
    bubbles_found = [bubble for bubble in result["bubbles"] if bubble["kind"] != "outside"]
    assert len(bubbles_found) == 2, result["bubbles"]
    assert sorted(bubble["lines"] for bubble in bubbles_found) == [[1, 2], [3, 4]]
    # هر بالن یک بلوک جدا با متن خودش می‌شود.
    blocks = bubbles.blocks(result, lines)
    assert len(blocks) == 2
    assert [block["lines"] for block in blocks] == [[1, 2], [3, 4]]


def test_connected_figure8_bubbles_split_into_separate_lobes(tmp_path):
    """بالن‌های متصل به هم بدون خط جداکننده (مثل آدم‌برفی/۸ لاتین) باید به دو بالن مجزا با کادر جدا تفکیک شوند."""
    import cv2
    import numpy as np
    from app.rendering import plan_blocks

    img_path = tmp_path / "snowman.png"
    img = Image.new("RGB", (600, 800), (80, 80, 80))
    draw = ImageDraw.Draw(img)
    draw.ellipse([180, 100, 420, 340], fill=(255, 255, 255))
    draw.ellipse([180, 300, 420, 540], fill=(255, 255, 255))
    arr = np.array(img)
    mask = (np.array(img.convert("L")) >= 200).astype(np.uint8)
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(arr, cnts, -1, (0, 0, 0), 4)
    Image.fromarray(arr).save(img_path)

    lines = [
        _line([220, 190, 380, 212]),
        _line([220, 225, 380, 247]),
        _line([220, 390, 380, 412]),
        _line([220, 425, 380, 447]),
    ]
    result = bubbles.analyze(img_path, lines)
    b_found = [b for b in result["bubbles"] if b["kind"] != "outside"]
    assert len(b_found) == 2, result["bubbles"]
    assert sorted(b["lines"] for b in b_found) == [[1, 2], [3, 4]]
    # کادر حباب بالایی باید در نیمهٔ بالایی و حباب پایینی در نیمهٔ پایینی باشد
    top_b = next(b for b in b_found if b["lines"] == [1, 2])
    bottom_b = next(b for b in b_found if b["lines"] == [3, 4])
    assert top_b["bbox"][1] + top_b["bbox"][3] <= 340
    assert bottom_b["bbox"][1] >= 300

    blist = bubbles.blocks(result, lines)
    for idx, b in enumerate(blist, 1):
        b["number"] = idx
    planned = plan_blocks(img, blist, {1: "متن بالا", 2: "متن پایین"})
    assert len(planned) == 2
    assert planned[0]["center"][1] < 280
    assert planned[1]["center"][1] > 360


def test_triple_connected_bubbles_split_into_three_separate_lobes(tmp_path):
    """سه حباب متصل به هم به صورت زنجیره‌ای یا خوشه‌ای باید به سه حباب مستقل با دیالوگ‌های جدا تفکیک شوند."""
    import cv2
    import numpy as np

    img_path = tmp_path / "triple.png"
    img = Image.new("RGB", (700, 900), (80, 80, 80))
    draw = ImageDraw.Draw(img)
    # حباب ۱ (بالا راست)
    draw.ellipse([350, 80, 600, 320], fill=(255, 255, 255))
    # حباب ۲ (وسط چپ)
    draw.ellipse([100, 240, 380, 520], fill=(255, 255, 255))
    # حباب ۳ (پایین راست)
    draw.ellipse([320, 450, 600, 720], fill=(255, 255, 255))

    arr = np.array(img)
    mask = (np.array(img.convert("L")) >= 200).astype(np.uint8)
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(arr, cnts, -1, (0, 0, 0), 4)
    Image.fromarray(arr).save(img_path)

    lines = [
        # حباب ۱
        _line([400, 150, 550, 175]),
        _line([400, 185, 550, 210]),
        # حباب ۲
        _line([160, 330, 320, 355]),
        _line([160, 365, 320, 390]),
        # حباب ۳
        _line([380, 530, 540, 555]),
        _line([380, 565, 540, 590]),
    ]
    result = bubbles.analyze(img_path, lines)
    b_found = [b for b in result["bubbles"] if b["kind"] != "outside"]
    assert len(b_found) == 3, [b["lines"] for b in result["bubbles"]]
    assert sorted(b["lines"] for b in b_found) == [[1, 2], [3, 4], [5, 6]]


def test_single_bubble_with_two_lines_is_not_split(tmp_path):
    def shapes(draw, size):
        draw.ellipse([150, 250, 450, 550], outline=0, width=4)
    page = _page(tmp_path / "one.png", shapes)
    lines = _text_lines(300, 380, count=2)
    result = bubbles.analyze(page, lines)
    bubbles_found = [bubble for bubble in result["bubbles"] if bubble["kind"] != "outside"]
    assert len(bubbles_found) == 1
    assert bubbles_found[0]["lines"] == [1, 2]


def test_block_bbox_uses_bubble_geometry_only_when_it_contains_the_text():
    """کادر [x,y,w,h] بالن باید به [چپ، بالا، راست، پایین] تبدیل و با کادر خطوط تلاقی شود."""
    by_number = {1: {"text": "hello", "quad": [[150, 200], [250, 200], [250, 240], [150, 240]]}}

    # کادر شکل (x, y, w, h) بزرگ‌تر از متن است.
    block = bubbles._block([1], by_number, "speech", [100, 150, 200, 300])
    assert block["bbox"] == [150, 200, 250, 240]

    # کادر شکل با مبدأ جابه‌جا (باگ قبلی: w/h به‌جای راست/پایین استفاده می‌شد).
    block = bubbles._block([1], by_number, "speech", [140, 190, 120, 60])
    left, top, right, bottom = block["bbox"]
    assert right - left < 200 and bottom - top < 200
    assert left <= 150 and top <= 200 and right >= 250 and bottom >= 240


def test_split_uses_page_origin_of_the_mask():
    """رگرسیون: کادر خطوط صفحه‌ای است ولی ماسک محلی؛ بدون تبدیل، هیچ بالنِ چسبیده جدا نمی‌شد."""
    import cv2
    import numpy as np

    mask = np.zeros((200, 260), np.uint8)
    cv2.ellipse(mask, (80, 90), (70, 70), 0, 0, 360, 1, -1)
    cv2.ellipse(mask, (180, 130), (65, 60), 0, 0, 360, 1, -1)
    boxes = {1: (360, 380, 150, 210), 2: (420, 440, 250, 310)}  # (بالا، پایین، چپ، راست) صفحه
    parts = bubbles._split_bubbles(mask, boxes, (100, 300))
    assert len(parts) == 2
    assert sorted(part_lines for _, part_lines in parts) == [[1], [2]]


def test_growth_reaches_far_edge_of_a_wide_bubble():
    """رگرسیون: پنجرهٔ متقارن، لبهٔ دورِ بالنِ پهن را می‌برید و خط را «بیرون بالن» می‌کرد."""
    import cv2
    import numpy as np

    bright = np.zeros((300, 900), np.uint8)
    cv2.ellipse(bright, (450, 150), (390, 130), 0, 0, 360, 1, -1)
    blob, origin, enclosed = bubbles._grow_from((820, 150), bright, 300, 900)
    assert enclosed
    assert blob is not None
    assert origin[0] <= 61 and blob.shape[1] >= 770


def test_seed_point_ignores_tiny_bright_specks():
    """رگرسیون: پیکسل روشنِ ریز داخل حرف، رشد ۱۶ پیکسلی می‌داد و خط بیرون بالن شمرده می‌شد."""
    import numpy as np

    bright = np.ones((120, 120), np.uint8)
    bright[40:80, 40:80] = 0      # حرف تیره
    bright[58:61, 58:61] = 1      # لکهٔ روشن ۳×۳ داخل حرف
    seed = bubbles._seed_point(bright, [30, 30, 90, 90])
    blob, _, _ = bubbles._grow_from(seed, bright, 120, 120)
    assert blob is not None and int(blob.sum()) > 1000


def test_outlined_caption_is_one_outside_narration_not_many_shout_bubbles(tmp_path):
    """حروف کمیکِ روشن با دورخط، ناحیهٔ درونی بسته می‌سازند اما بالن نیستند."""
    image_path = tmp_path / "outlined-caption.png"
    image = Image.new("RGB", (800, 500), (80, 105, 145))
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=24)
    texts = [
        "THE MAINLAND IMPERIAL", "MARTIAL ART", "TRANSMITTED A LEGEND",
        "OF THE CATALOGUE OF", "NINE IN-CAVE RECIPES", "WRITTEN BY THE ANCIENT",
        "MAGIC EMPEROR WHO", "RECORDS ALL THE", "EXCELLENT STUDIES", "OF HIS LIFE",
    ]
    lines = []
    for index, text in enumerate(texts):
        position = (390, 20 + index * 43)
        draw.text(position, text, font=font, fill="white", stroke_width=2, stroke_fill="black")
        left, top, right, bottom = draw.textbbox(position, text, font=font, stroke_width=2)
        lines.append({"text": text, "confidence": 0.9,
                      "quad": [[left, top], [right, top], [right, bottom], [left, bottom]]})
    image.save(image_path)

    document = bubbles.analyze(image_path, lines)
    assert [(bubble["kind"], bubble["lines"]) for bubble in document["bubbles"]] == [
        ("outside", list(range(1, len(texts) + 1)))
    ]
    blocks = bubbles.blocks(document, lines)
    assert len(blocks) == 1
    assert blocks[0]["kind"] == "outside"
    assert blocks[0]["tone"] == "متن توضیحی، زمزمه یا سیستم"
    assert blocks[0]["text"].split() == " ".join(texts).split()


def test_detector_mask_must_cover_the_line_before_it_becomes_a_bubble(tmp_path, monkeypatch):
    """ماسک مدل که فقط یک حرف را می‌پوشاند، نباید متن توضیحی را به دیالوگ تبدیل کند."""
    import cv2
    import numpy as np
    from app import textdet

    image_path = tmp_path / "background.png"
    Image.new("RGB", (200, 120), (100, 120, 140)).save(image_path)
    line = {"text": "MAGIC EMPEROR WHO", "quad": [[40, 40], [160, 40], [160, 60], [40, 60]]}
    monkeypatch.setattr(textdet, "available", lambda: True)
    tiny_mask = np.zeros((120, 200), np.uint8)
    tiny_mask[45:55, 90:120] = 1  # ماسکِ درون چند حرف، فقط بخش کوچکی از خط
    monkeypatch.setattr(textdet, "masks", lambda _image: {"bubble": tiny_mask})
    bubbles_found = []
    remaining = bubbles._detector_place([line], bubbles_found, [1], image_path, np, cv2)
    assert remaining == [1]
    assert bubbles_found == []

    true_bubble = np.zeros((120, 200), np.uint8)
    true_bubble[25:75, 25:175] = 1  # بالن واقعی که خط را کامل در بر می‌گیرد
    monkeypatch.setattr(textdet, "masks", lambda _image: {"bubble": true_bubble})
    remaining = bubbles._detector_place([line], bubbles_found, [1], image_path, np, cv2)
    assert remaining == []
    assert len(bubbles_found) == 1 and bubbles_found[0]["lines"] == [1]


def test_block_area_is_the_bubble_geometry_for_font_sizing():

    """کادر شکل (area) جدا از کادر متن نگه داشته می‌شود تا اندازهٔ قلم به بالن بستگی داشته باشد."""
    by_number = {1: {"text": "hello", "quad": [[150, 200], [250, 200], [250, 240], [150, 240]]}}
    block = bubbles._block([1], by_number, "speech", [100, 150, 200, 300])
    assert block["bbox"] == [150, 200, 250, 240]           # کادر متن
    assert block["area"] == [100, 150, 300, 450]            # کادر شکل بالن

    # کادری که کادر متن را در بر نمی‌گیرد قابل اعتماد نیست.
    block = bubbles._block([1], by_number, "speech", [220, 210, 40, 20])
    assert block["bbox"] == [150, 200, 250, 240]
    assert block["area"] is None

    # کادر بی‌اندازه بزرگ (تشخیص نادرست) هم نادیده گرفته می‌شود.
    block = bubbles._block([1], by_number, "speech", [0, 0, 600, 800])
    assert block["area"] is None

    # بالن بزرگ با متن OCR کم‌ارتفاعِ ۸ پیکسلی نباید به‌خاطر نسبت ارتفاع/مساحت حذف شود.
    tiny_line = {1: {"text": "...", "quad": [[145, 140], [265, 140], [265, 148], [145, 148]]}}
    block = bubbles._block([1], tiny_line, "speech", [50, 30, 310, 230])
    assert block["bbox"] == [145, 140, 265, 148]
    assert block["area"] == [50, 30, 360, 260]

    # بدون بالن (مثلاً متن بیرون بالن) کادر شکل وجود ندارد.
    block = bubbles._block([1], by_number, "outside", [])
    assert block["bbox"] == [150, 200, 250, 240]
    assert block["area"] is None


def test_outside_columns_do_not_merge_into_one_page_centered_block():
    lines = [
        {"text": "LEFT TOP", "quad": [[30,60],[180,60],[180,90],[30,90]]},
        {"text": "RIGHT TOP", "quad": [[600,60],[780,60],[780,90],[600,90]]},
        {"text": "LEFT NEXT", "quad": [[40,110],[170,110],[170,140],[40,140]]},
        {"text": "RIGHT NEXT", "quad": [[610,110],[770,110],[770,140],[610,140]]},
    ]
    result = bubbles.blocks({"bubbles":[{"kind":"outside","lines":[1,2,3,4]}]},lines)
    assert [block["lines"] for block in result] == [[1,3],[2,4]]
    assert result[0]["bbox"][2] < result[1]["bbox"][0]


def test_chunked_webtoon_bubble_analysis_preserves_page_coordinates(tmp_path):
    """تصویر بلند وب‌تون باید نواربه‌نوار تحلیل شود و مختصات صفحه‌ای را حفظ کند."""
    def shapes(draw, size):
        draw.ellipse([150, 300, 450, 600], outline=0, width=4)
        draw.rectangle([120, 6100, 480, 6400], outline=0, width=4)
    page = _page(tmp_path / "webtoon.png", shapes, size=(600, 7000))
    lines = _text_lines(300, 450, count=2) + _text_lines(300, 6250, count=1)
    result = bubbles.analyze(page, lines)
    found = [b for b in result["bubbles"] if b["kind"] != "outside"]
    assert [(b["kind"], b["lines"]) for b in found] == [("speech", [1, 2]), ("square", [3])]
    assert found[0]["bbox"][1] < 450 and found[1]["bbox"][1] > 6000


def test_is_sfx_text():
    assert bubbles.is_sfx_text("SLURP")
    assert bubbles.is_sfx_text("*SLURP*")
    assert bubbles.is_sfx_text("SLUUUURP")
    assert bubbles.is_sfx_text("cough")
    assert bubbles.is_sfx_text("Achoo!")
    assert bubbles.is_sfx_text("Haha!")
    assert bubbles.is_sfx_text("TAP TAP")
    assert bubbles.is_sfx_text("TAK")
    assert bubbles.is_sfx_text("TAK TAK")
    assert bubbles.is_sfx_text("*TAK*")
    assert bubbles.is_sfx_text("TRUDGE")
    assert bubbles.is_sfx_text("TRUDGE TRUDGE")
    assert bubbles.is_sfx_text("STAGGER")
    assert bubbles.is_sfx_text("STAGER")
    assert bubbles.is_sfx_text("SUIAGCER")
    assert bubbles.is_sfx_text("sigh...")
    assert not bubbles.is_sfx_text("DAMN! THIS IS WAY TOO BITTER.")
    assert not bubbles.is_sfx_text("WHAT TSK. WHAT A RIP OFF.")
    assert not bubbles.is_sfx_text("Hello world")
    assert not bubbles.is_sfx_text("He had to trudge through the dark.")
    assert not bubbles.is_sfx_text("He began to stagger across the room.")
    assert not bubbles.is_sfx_text("Please take your time.")


def test_sfx_outside_bubble_is_dropped_from_blocks():
    lines = [
        {"text": "SLURP", "confidence": 0.95, "quad": [[10, 10], [50, 10], [50, 30], [10, 30]]},
        {"text": "Haha!", "confidence": 0.95, "quad": [[10, 60], [50, 60], [50, 80], [10, 80]]},
        {"text": "I am fine.", "confidence": 0.95, "quad": [[10, 100], [80, 100], [80, 120], [10, 120]]},
    ]
    raw_blocks = [
        {"number": 1, "text": "SLURP", "kind": "outside", "lines": [1]},
        {"number": 2, "text": "Haha!", "kind": "speech", "lines": [2]},
        {"number": 3, "text": "I am fine.", "kind": "outside", "lines": [3]},
    ]
    filtered = bubbles.drop_junk_blocks(raw_blocks, lines)
    texts = [b["text"] for b in filtered]
    assert "SLURP" not in texts
    assert "Haha!" in texts  # در بالن صحبت باقی می‌ماند
    assert "I am fine." in texts


def test_sfx_separated_from_dialogue_in_bubble():
    lines = [
        {"text": "SMACK", "confidence": 0.96, "quad": [[10, 10], [50, 10], [50, 30], [10, 30]]},
        {"text": "HOLD ON!", "confidence": 0.90, "quad": [[10, 40], [50, 40], [50, 60], [10, 60]]},
    ]
    doc = {"bubbles": [{"id": 1, "kind": "shout", "lines": [1, 2], "bbox": [10, 10, 40, 50]}]}
    b_list = bubbles.blocks(doc, lines)
    filtered = bubbles.drop_junk_blocks(b_list, lines)
    texts = [b["text"] for b in filtered]
    assert "SMACK" not in texts
    assert "SMACK HOLD ON!" not in texts
    assert "HOLD ON!" in texts


def test_user_requested_sfx_and_signage_filters():
    # افکت‌های صوتی سر خوردن، نگاه کردن، تکان سر
    assert bubbles.is_sfx_text("SRK")
    assert bubbles.is_sfx_text("SRKS")
    assert bubbles.is_sfx_text("SRRK")
    assert bubbles.is_sfx_text("LOOK-UP")
    assert bubbles.is_sfx_text("LOOK-UP LOOK-UP")
    assert bubbles.is_sfx_text("look up look up")
    assert bubbles.is_sfx_text("NOD 000")
    assert bubbles.is_sfx_text("NOO 000")

    # تابلوها و علائم محیطی خارج از حباب
    assert bubbles.is_environmental_sign("POLICE", "outside")
    assert bubbles.is_environmental_sign("SECTION", "outside")
    assert bubbles.is_environmental_sign("SECTION B", "outside")
    assert bubbles.is_environmental_sign("POLICE", "unknown")
    # دیالوگ داخل حباب نباید فیلتر شود
    assert not bubbles.is_environmental_sign("POLICE", "speech")
    assert not bubbles.is_environmental_sign("MAKE IT TO THE POLICE STATION...", "outside")
    assert not bubbles.is_environmental_sign("I JUST HAVE TO HOLD ON.", "speech")

    # در drop_junk_blocks همهٔ این موارد فیلتر می‌شوند
    lines = [
        {"text": "POLICE", "confidence": 0.95, "quad": [[10, 10], [50, 10], [50, 30], [10, 30]]},
        {"text": "SECTION B", "confidence": 0.92, "quad": [[10, 40], [60, 40], [60, 60], [10, 60]]},
        {"text": "SRKS", "confidence": 0.90, "quad": [[10, 70], [50, 70], [50, 90], [10, 90]]},
        {"text": "NOO 000", "confidence": 0.88, "quad": [[10, 100], [50, 100], [50, 120], [10, 120]]},
        {"text": "LOOK-UP LOOK-UP", "confidence": 0.91, "quad": [[10, 130], [80, 130], [80, 150], [10, 150]]},
        {"text": "I JUST HAVE TO HOLD ON.", "confidence": 0.95, "quad": [[10, 160], [120, 160], [120, 180], [10, 180]]},
    ]
    raw_blocks = [
        {"number": 1, "text": "POLICE", "kind": "outside", "lines": [1]},
        {"number": 2, "text": "SECTION B", "kind": "outside", "lines": [2]},
        {"number": 3, "text": "SRKS", "kind": "outside", "lines": [3]},
        {"number": 4, "text": "NOO 000", "kind": "outside", "lines": [4]},
        {"number": 5, "text": "LOOK-UP LOOK-UP", "kind": "shout", "lines": [5]},
        {"number": 6, "text": "I JUST HAVE TO HOLD ON.", "kind": "speech", "lines": [6]},
    ]
    filtered = bubbles.drop_junk_blocks(raw_blocks, lines)
    texts = [b["text"] for b in filtered]
    assert "POLICE" not in texts
    assert "SECTION B" not in texts
    assert "SRKS" not in texts
    assert "NOO 000" not in texts
    assert "LOOK-UP LOOK-UP" not in texts
    assert "I JUST HAVE TO HOLD ON." in texts


def test_gulp_and_gulr_and_sfx_dropped():
    assert bubbles.is_sfx_text("GULP")
    assert bubbles.is_sfx_text("GULR")
    assert bubbles.is_sfx_text("COUGH")
    assert bubbles.is_sfx_text("SNEEZE")
    assert bubbles.is_sfx_text("CHTER")
    assert bubbles.is_sfx_text("CLATTER")
    assert bubbles.is_sfx_text("UTER ULTER")
    assert bubbles.is_promotional("VORTEXSCANS.OFG")
    assert bubbles.is_promotional("STORM AT VORTEXSCANS.ORG")
    assert bubbles.is_promotional("VICLABOR")
    assert bubbles.is_promotional("YICLABOR")

    # کانتور پیچ‌درپیچ پس‌زمینه (مثل آسمان بین برج‌ها با دندانه‌های عمیق اما circularity بسیار پایین)
    bg_features = {
        "vertices": 4, "deviation": 0.15, "solidity": 0.54, "circularity": 0.0202,
        "extent": 0.46, "deepDefects": 11, "midDefects": 0, "roughness": 2.4,
        "hasCompanion": False,
    }
    kind, _, _ = bubbles._classify(bg_features)
    assert kind == "outside"

    lines = [
        {"text": "GULP", "confidence": 0.95, "quad": [[10, 10], [50, 10], [50, 30], [10, 30]]},
        {"text": "GULR", "confidence": 0.85, "quad": [[10, 60], [50, 60], [50, 80], [10, 80]]},
        {"text": "POLICE", "confidence": 0.99, "quad": [[10, 100], [80, 100], [80, 120], [10, 120]]},
        {"text": "UTER ULTER", "confidence": 0.74, "quad": [[10, 140], [80, 140], [80, 160], [10, 160]]},
        {"text": "URGH!", "confidence": 0.96, "quad": [[10, 180], [80, 180], [80, 200], [10, 200]]},
        {"text": "TSK.", "confidence": 0.94, "quad": [[10, 220], [60, 220], [60, 240], [10, 240]]},
    ]
    raw_blocks = [
        {"number": 1, "text": "GULP", "kind": "outside", "lines": [1]},
        {"number": 2, "text": "GULR", "kind": "outside", "lines": [2]},
        {"number": 3, "text": "POLICE", "kind": "shout", "lines": [3]},
        {"number": 4, "text": "UTER ULTER", "kind": "outside", "lines": [4]},
        {"number": 5, "text": "URGH!", "kind": "shout", "lines": [5]},
        {"number": 6, "text": "TSK.", "kind": "speech", "lines": [6]},
    ]
    filtered = bubbles.drop_junk_blocks(raw_blocks, lines)
    texts = [b["text"] for b in filtered]
    assert "GULP" not in texts
    assert "GULR" not in texts
    assert "UTER ULTER" not in texts
    assert "POLICE" in texts
    assert "URGH!" in texts
    assert "TSK." in texts


def test_row_vic_labor_and_distant_signage_filtered():
    # جلوه‌های صوتی دست و پرتاب و لغزش
    assert bubbles.is_sfx_text("SHF")
    assert bubbles.is_sfx_text("FWIP")
    assert bubbles.is_sfx_text("SHFF")

    # تابلوها و علائم محیطی و نوشته‌های دوردست روی ساختمان
    assert bubbles.is_environmental_sign("ROW", "outside")
    assert bubbles.is_environmental_sign("VIC LABOR", "outside")
    assert not bubbles.is_environmental_sign("JUST...", "speech")
    assert not bubbles.is_environmental_sign("I'M STILL SLEEPY...", "speech")

    row_block = {"number": 1, "text": "ROW", "kind": "outside", "bbox": [569, 2563, 643, 2601], "lines": [1]}
    vic_block = {"number": 2, "text": "VIC LABOR", "kind": "outside", "bbox": [544, 2858, 635, 2890], "lines": [2]}
    just_block = {"number": 3, "text": "JUST...", "kind": "speech", "bbox": [332, 3119, 547, 3190], "lines": [3]}
    shf_block = {"number": 4, "text": "SHF", "kind": "outside", "bbox": [62, 2143, 197, 2269], "lines": [4]}
    fwip_block = {"number": 5, "text": "FWIP", "kind": "outside", "bbox": [611, 2894, 786, 3062], "lines": [5]}

    lines = [
        {"text": "ROW", "confidence": 0.96},
        {"text": "VIC LABOR", "confidence": 0.94},
        {"text": "JUST...", "confidence": 0.99},
        {"text": "SHF", "confidence": 0.95},
        {"text": "FWIP", "confidence": 0.97},
    ]

    kept = bubbles.drop_junk_blocks([row_block, vic_block, just_block, shf_block, fwip_block], lines)
    texts = [b["text"] for b in kept]
    assert "ROW" not in texts
    assert "VIC LABOR" not in texts
    assert "SHF" not in texts
    assert "FWIP" not in texts
    assert "JUST..." in texts


def test_watermark_and_promo_domains_never_dropped_by_junk_filters():
    """واترمارک‌ها و آدرس‌های وب مانند VORTEXSCANS.COM یا watermark.vortexscan.com نباید به عنوان نویز یا متن دوردست فیلتر شوند."""
    assert bubbles.is_promotional("VORTEXSCANS.COM")
    assert bubbles.is_promotional("watermark.vortexscan.com")
    assert bubbles.is_promotional("vortexscans .com")
    assert bubbles.is_promotional("WATERMARK")
    assert bubbles.is_promotional("ASURASCANS.COM")

    lines = [
        {"text": "VORTEXSCANS.COM", "confidence": 0.98, "quad": [[75, 4780], [227, 4780], [227, 4816], [75, 4816]]},
        {"text": "watermark.vortexscan.com", "confidence": 0.95, "quad": [[10, 10], [100, 10], [100, 30], [10, 30]]},
        {"text": "ROW", "confidence": 0.95, "quad": [[500, 500], [550, 500], [550, 520], [500, 520]]},
    ]

    vortex_block = {"number": 1, "text": "VORTEXSCANS.COM", "kind": "outside", "bbox": [75, 4780, 227, 4816], "lines": [1]}
    watermark_block = {"number": 2, "text": "watermark.vortexscan.com", "kind": "outside", "bbox": [10, 10, 100, 30], "lines": [2]}
    row_block = {"number": 3, "text": "ROW", "kind": "outside", "bbox": [500, 500, 550, 520], "lines": [3]}

    kept = bubbles.drop_junk_blocks([vortex_block, watermark_block, row_block], lines)
    texts = [b["text"] for b in kept]
    assert "VORTEXSCANS.COM" in texts
    assert "watermark.vortexscan.com" in texts
    assert "ROW" not in texts


def test_connected_multi_lobed_bubble_is_partitioned():
    """حباب‌های متصل چندبخشی با گپ عمودی بزرگ باید به بلوک‌های مجزا با کادر اختصاصی شکسته شوند."""
    lines = [
        # لوب اول
        {"text": "LINE ONE", "confidence": 0.98, "quad": [[100, 100], [300, 100], [300, 130], [100, 130]]},
        {"text": "LINE TWO", "confidence": 0.98, "quad": [[100, 138], [300, 138], [300, 168], [100, 168]]},
        # لوب دوم (فاصله ۵۲ پیکسلی = بیش از ۱٫۵ برابر ارتفاع خط)
        {"text": "LOBE TWO A", "confidence": 0.98, "quad": [[150, 220], [350, 220], [350, 250], [150, 250]]},
        {"text": "LOBE TWO B", "confidence": 0.98, "quad": [[150, 258], [350, 258], [350, 288], [150, 288]]},
    ]
    doc = {"bubbles": [{"id": 1, "kind": "speech", "lines": [1, 2, 3, 4], "bbox": [80, 80, 300, 220]}]}
    blks = bubbles.blocks(doc, lines)
    assert len(blks) == 2
    assert blks[0]["lines"] == [1, 2]
    assert blks[0]["text"] == "LINE ONE LINE TWO"
    assert blks[0]["bbox"] == [100, 100, 300, 168]
    assert blks[1]["lines"] == [3, 4]
    assert blks[1]["text"] == "LOBE TWO A LOBE TWO B"
    assert blks[1]["bbox"] == [150, 220, 350, 288]







def test_watermark_line_is_split_from_dialogue_block():
    """واترمارکی که به دیالوگ چسبیده است نباید دیالوگ را تبلیغاتی کند: دیالوگ خودش می‌ماند و واترمارک بلوک جدا می‌گیرد.

    در صفحهٔ واقعی، OCR متن بالن و آدرس سایت را در یک ناحیه می‌دهد و تا پیش از این تغییر کل بلوک با مونب جایگزین می‌شد.
    """
    lines = [
        {"text": "WERE COMPLETELY", "confidence": 0.97,
         "quad": [[88, 347], [866, 350], [866, 453], [88, 450]]},
        {"text": "WIPED OUT.", "confidence": 0.95,
         "quad": [[207, 467], [652, 488], [646, 619], [201, 598]]},
        {"text": "YOU CAN READ THE CHAPTER ON:", "confidence": 0.92,
         "quad": [[79, 829], [249, 830], [249, 843.5], [79, 843.5]]},
        {"text": "EN-THUNDERSCANS.COM", "confidence": 0.99,
         "quad": [[76, 844.5], [249, 844.5], [249, 860], [76, 860]]},
    ]
    document = {"bubbles": [{"kind": "outside", "lines": [1, 2, 3, 4], "bbox": []}]}

    blocks = bubbles.blocks(document, lines)

    assert [block["kind"] for block in blocks] == ["outside", "promo"]
    dialogue, promo = blocks
    # دیالوگ تنها دو خط اول را می‌گیرد و کادرش بالای واترمارک بسته می‌شود.
    assert dialogue["lines"] == [1, 2]
    assert dialogue["text"] == "WERE COMPLETELY WIPED OUT."
    assert dialogue["bbox"] == [88, 347, 866, 619]
    # سرنامهٔ واترمارک همراه آدرس در همان بلوک مبتلی می‌ماند.
    assert promo["lines"] == [3, 4]
    assert promo["text"] == "YOU CAN READ THE CHAPTER ON: EN-THUNDERSCANS.COM"
    assert promo["bbox"] == [76, 829, 249, 860]


def test_bare_domain_word_in_dialogue_is_not_promotional():
    """کلمهٔ تنهایی مانند TOP در دیالوگ تبلیغ نیست؛ اما پسوند چسبیده به نام (بدون نقطه) همچنان گرفته می‌شود.
    """
    assert not bubbles.is_promotional("EVEN THOUGH I FOUGHT WITH EVERYTHING I HAD TO REACH THE TOP HUNDRED...")
    assert not bubbles.is_promotional("I live here with my sister")
    assert bubbles.is_promotional("vortexscancom")
    assert bubbles.is_promotional("EN-THUNDERSCANS.COM")


def _flat_line(text, top, bottom, left=50, right=600, confidence=0.97):
    return {"text": text, "confidence": confidence,
            "quad": [[left, top], [right, top], [right, bottom], [left, bottom]]}


def test_large_caption_with_stop_word_is_not_a_sign():
    """کپشن بزرگ با کلمهٔ STOP نباید تابلوی محیطی شمرده شود (صفحهٔ ۱۹)."""
    lines = [_flat_line("HUMANITY'STOP", 2192, 2289), _flat_line("PROFESSIONALS..", 2335, 2432)]
    document = {"bubbles": [{"kind": "outside", "lines": [1, 2], "bbox": []}]}
    kept = bubbles.drop_junk_blocks(bubbles.blocks(document, lines), lines, filter_sfx=False)
    assert len(kept) == 1
    assert "HUMANITY" in kept[0]["text"]
    assert bubbles.is_environmental_sign("SECTION B", "outside", {"bbox": [0, 0, 120, 40]})
    assert not bubbles.is_environmental_sign("HUMANITY'STOP PROFESSIONALS..", "outside",
                                             {"bbox": [61, 2189, 663, 2432]})


def test_cjk_art_line_never_inflates_a_dialogue_block():
    """خط چینی/کانا با فاصلهٔ زیاد نباید با متن انگلیسی یک بلوک شود (صفحهٔ ۳۵)."""
    lines = [
        _flat_line("术", 329, 528, left=114, right=514),
        _flat_line("THE MORF IHFAL", 868, 1029, left=157, right=1116),
        _flat_line("THE STRONGER I GET!", 1084, 1255, left=63, right=1221),
    ]
    document = {"bubbles": [{"kind": "outside", "lines": [1, 2, 3], "bbox": []}]}
    kept = bubbles.drop_junk_blocks(bubbles.blocks(document, lines), lines, filter_sfx=False)
    assert len(kept) == 1
    assert "术" not in kept[0]["text"]
    assert kept[0]["bbox"][1] >= 860


def test_watermark_splits_story_into_three_independent_blocks():
    """بالای واترمارک، خود واترمارک و پایین آن سه ناحیهٔ جدا هستند (صفحهٔ ۳۸)."""
    lines = [
        _flat_line("I'LL USE", 442, 654, left=227, right=898),
        _flat_line("MY HEALING SKILLS", 737, 922, left=60, right=1222),
        _flat_line("YOU CANREADTHECHAPTERON:", 1012, 1026, left=80, right=248),
        _flat_line("EN-THUNDERSCANS.COM", 1026, 1040, left=78, right=249),
        _flat_line("TO COMPLETELY CONQUER", 1080, 1221, left=89, right=1193),
        _flat_line("THE ABYSS!", 1336, 1535, left=259, right=1028),
    ]
    document = {"bubbles": [{"kind": "outside", "lines": list(range(1, 7)), "bbox": []}]}
    kept = bubbles.drop_junk_blocks(bubbles.blocks(document, lines), lines, filter_sfx=False)
    assert [item["kind"] for item in kept] == ["outside", "promo", "outside"]
    top, promo, bottom = kept
    assert top["lines"] == [1, 2] and bottom["lines"] == [5, 6]
    assert promo["lines"] == [3, 4]
    assert top["bbox"][3] <= promo["bbox"][1]
    assert bottom["bbox"][1] >= promo["bbox"][3]
