"""اتوماسیون دسته‌ای T-4: چند عکس → متن‌ها → (ترجمهٔ شما) → عکس‌های نهایی.

مرحلهٔ ۱ (استخراج):
    python scripts/t4_batch.py extract <پوشهٔ عکس‌ها> --work <پوشهٔ کار>
  خروجی: <work>/texts.txt  (متن شماره‌دار همهٔ صفحه‌ها، با تیتر هر صفحه)

شما texts.txt را ترجمه می‌کنید (همان قالب را نگه دارید: تیترهای ``=== ... ===`` و
شماره‌های ``[n]``) و به‌صورت <work>/translations.txt ذخیره می‌کنید.

مرحلهٔ ۲ (اجرا):
    python scripts/t4_batch.py apply --work <پوشهٔ کار>
  خروجی: <work>/output/<نام-عکس>.png برای هر صفحه، و گزارش خطا برای صفحه‌های ناموفق.

سرور محلی را خودش بالا می‌آورد؛ اگر سرور دیگری (مثلاً اپ دسکتاپ) دارید با
``--server http://127.0.0.1:PORT`` به همان وصل می‌شود. داده‌ها در T4_DATA_DIR می‌مانند.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
HEADER = re.compile(r"^===\s*(\d+)\s*\|\s*(.+?)\s*===\s*$")
ROOT = Path(__file__).resolve().parents[1]


def natural_key(path: Path):
    return [int(p) if p.isdigit() else p.lower() for p in re.split(r"(\d+)", path.name)]


@contextlib.contextmanager
def server(url: str | None):
    if url:
        yield url.rstrip("/")
        return
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT / "backend") + os.pathsep + env.get("PYTHONPATH", "")
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port),
         "--log-level", "warning"], cwd=ROOT / "backend", env=env)
    base = f"http://127.0.0.1:{port}"
    try:
        for _ in range(120):
            try:
                if httpx.get(base + "/healthz", timeout=2).status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.5)
        else:
            raise SystemExit("سرور محلی بالا نیامد.")
        yield base
    finally:
        proc.terminate()
        with contextlib.suppress(Exception):
            proc.wait(timeout=15)


def check(response: httpx.Response, what: str):
    if response.status_code >= 400:
        try:
            detail = response.json().get("detail", response.text)
        except ValueError:
            detail = response.text
        raise RuntimeError(f"{what}: {detail}")
    return response


def extract(args) -> int:
    folder = Path(args.images)
    images = sorted((p for p in folder.iterdir() if p.suffix.lower() in IMAGE_EXTS), key=natural_key)
    if not images:
        raise SystemExit("عکسی در پوشه پیدا نشد.")
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    manifest, chunks, failed = [], [], []
    with server(args.server) as base, httpx.Client(base_url=base, timeout=600) as api:
        for index, image in enumerate(images, 1):
            print(f"[{index}/{len(images)}] {image.name}", flush=True)
            try:
                with image.open("rb") as handle:
                    job = check(api.post("/api/jobs", files={"file": (image.name, handle)}), "آپلود").json()
                job_id = job["jobId"]
                check(api.post(f"/api/jobs/{job_id}/ocr"), "OCR")
                source = check(api.get(f"/api/jobs/{job_id}/translation-source",
                                       params={"promo": "replace"}), "منبع ترجمه").json()
            except Exception as exc:  # noqa: BLE001 - یک صفحهٔ خراب نباید کل دسته را بخواباند
                print(f"   ✗ {exc}")
                failed.append({"page": index, "name": image.name, "error": str(exc)})
                continue
            manifest.append({"page": index, "name": image.name, "jobId": job_id,
                             "revision": source["revision"],
                             "numbers": [item["number"] for item in source["items"]]})
            body = "\n".join(f"[{item['number']}] {item['text']}" for item in source["items"])
            chunks.append(f"=== {index:03d} | {image.name} ===\n{body}\n")
    (work / "manifest.json").write_text(
        json.dumps({"pages": manifest, "failed": failed}, ensure_ascii=False, indent=2), encoding="utf-8")
    (work / "texts.txt").write_text("\n".join(chunks), encoding="utf-8")
    print(f"\n{len(manifest)} صفحه آماده است: {work / 'texts.txt'}")
    if failed:
        print(f"{len(failed)} صفحه ناموفق بود (جزئیات در manifest.json).")
    return 0


def split_pages(text: str) -> dict[int, str]:
    pages: dict[int, list[str]] = {}
    current = None
    for line in text.splitlines():
        match = HEADER.match(line.strip())
        if match:
            current = int(match.group(1))
            pages[current] = []
        elif current is not None:
            pages[current].append(line)
    return {page: "\n".join(lines).strip() for page, lines in pages.items()}


def apply(args) -> int:
    work = Path(args.work)
    data = json.loads((work / "manifest.json").read_text(encoding="utf-8"))
    translations = split_pages((work / "translations.txt").read_text(encoding="utf-8"))
    out = work / "output"
    out.mkdir(exist_ok=True)
    report = []
    with server(args.server) as base, httpx.Client(base_url=base, timeout=1800) as api:
        for entry in data["pages"]:
            page, job_id = entry["page"], entry["jobId"]
            print(f"[{page}] {entry['name']}", flush=True)
            text = translations.get(page)
            try:
                if not text:
                    raise RuntimeError("ترجمهٔ این صفحه در translations.txt نیست.")
                check(api.post(f"/api/jobs/{job_id}/translations",
                               json={"sourceRevision": entry["revision"], "text": text,
                                     "promo": "replace"}), "ذخیرهٔ ترجمه")
                check(api.post(f"/api/jobs/{job_id}/clean"), "پاک‌سازی")
                check(api.post(f"/api/jobs/{job_id}/render"), "درج ترجمه")
                image = check(api.get(f"/api/jobs/{job_id}/render"), "دریافت خروجی")
                (out / f"{Path(entry['name']).stem}.png").write_bytes(image.content)
                report.append({"page": page, "name": entry["name"], "ok": True})
            except Exception as exc:  # noqa: BLE001
                print(f"   ✗ {exc}")
                report.append({"page": page, "name": entry["name"], "ok": False, "error": str(exc)})
    (work / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    done = sum(1 for r in report if r["ok"])
    print(f"\n{done}/{len(report)} صفحه ساخته شد → {out}")
    return 0 if done == len(report) else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--server", help="آدرس سرور موجود؛ بدون آن سرور محلی جدید بالا می‌آید")
    sub = parser.add_subparsers(dest="command", required=True)
    one = sub.add_parser("extract")
    one.add_argument("images")
    one.add_argument("--work", required=True)
    two = sub.add_parser("apply")
    two.add_argument("--work", required=True)
    args = parser.parse_args()
    return extract(args) if args.command == "extract" else apply(args)


if __name__ == "__main__":
    sys.exit(main())
