# یادداشت تحویل کار — ویرایش دستی کادرها (فازهای ۲ تا ۵)

تاریخ: 2026-11-30 — نوشته شده برای ادامهٔ کار توسط ایجنت بعدی.

## برنامهٔ اصلی
`docs/superpowers/plans/2026-11-30-manual-box-editing.md` — فاز ۰ و ۱ (بک‌اند) از قبل کامل بود.
فازهای ۲ و ۳ اکنون «اکثراً پیاده‌شده»، فاز ۴ شروع نشده، فاز ۵ (اندازه‌گیری/مستندسازی) باقی است.

## کاری که انجام شد (کامیت نشده، در working tree)

1. **`frontend/src/RegionEditor.tsx` (جدید):** `RegionEditor` عیناً از `App.tsx` منتقل شد؛ در `App.tsx` فقط `export {RegionEditor} from './RegionEditor'` + import مانده. رفتار دست‌نخورده.
2. **`frontend/src/OcrBoxEditor.tsx` (جدید):** ویرایشگر دورنگ — کادر آبی = خط OCR (کلیک/کشیدن/دستگیره/کلید جهت‌نما ±1، Shift ±10)، کادر قرمز = بالن (کشیدنش همهٔ خطوط داخلش را با حفظ نسبت می‌برد). ذخیره: صف + debounce 400ms → یک PUT `/api/jobs/{id}/ocr-boxes` با `{lines: {n: [l,t,r,b] | null}}`؛ `null` = بازگشت به خودکار (بعدش دوباره GET). دکمه‌ها: پنهان‌کردن کادرهای آبی، بازگشت همه به خودکار، «پاک‌سازی مجدد این ناحیه» (`POST /clean {areas:[n]}`) و «درج دوبارهٔ ترجمه» (`POST /render`؛ روی 409 پاک‌سازی، اول `/clean` بعد `/render`). خواندن کادرها با IntersectionObserver فقط وقتی صفحه در دید است (`GET /ocr-boxes`). در unmount، کادرهای ذخیره‌نشده با `keepalive` PUT می‌شوند.
3. **`frontend/src/OcrBoxEditor.test.tsx` (جدید):** ۸ تست. نکتهٔ مهم jsdom: `PointerEvent` مقدار clientX را منتقل نمی‌کند → از هلپر `pointer()` با `new Event` + Object.assign استفاده کن (در فایل هست).
4. **`frontend/src/BatchPanel.tsx`:** داخل `BatchOcrModal` حالت `boxEditing` اضافه شد (دکمهٔ «ویرایش کادرهای خطوط و بالن‌ها» فقط برای kind='ocr')؛ در آن حالت هر صفحه به‌جای img با `OcrBoxEditor` روی `display/source?width=1200` رندر می‌شود. prop جدید `onGeometryDirty(jobId, dirty)`. در `BatchPanel`: state `geometryDirty`؛ در `run()` اگر فاز render نباشد و فقط=undefined و صفحات dirty موجود باشند، فقط همان‌ها پردازش می‌شوند (dirtyNote در پیام). نشان «کادر ویرایش‌شده» کنار صفحات dirty در دو لیست. بعد از موفقیت هر صفحه، dirty=false.
5. **`frontend/src/App.tsx`:** در مودال `ImagePreview` (حالت تک‌تصویری) دکمهٔ «ویرایش کادرهای خطوط و بالن‌ها» (شرط kind='ocr' && editableRegions && pageWidth>0)؛ در حالت boxEdit کل تصویر با `OcrBoxEditor` روی `source.img` جایگزین می‌شود؛ `onDirty` نسخهٔ پیش‌نمایش را bump می‌کند. متقابلاً regionEdit و boxEdit همدیگر را خاموش می‌کنند.
6. **`frontend/src/style.css`:** بلوک CSS جدید با پیشوند `.ocr-box-*` (خط آبی #38bdf8، قرمز #ff5a6e، دستگیره، تولبار شیشه‌ای) + `.batch-dirty-tag`.

## وضعیت تست‌ها (آخرین اجرا)
- `npx tsc --noEmit` → پاس.
- `npx vitest run src/OcrBoxEditor.test.tsx` → **۶ از ۸ پاس**. دو شکست:
  1. «کشیدن کادر آبی…»: timeout در انتظار PUT. مشکل احتمالاً در مسیر `RegionEditor` (drag ref یا clientX در Event دستی). با همان تکنیک لاگ موقت (console.log در `RegionEditor.move/end`) که قبلاً جواب داد، دیباگ کن. دقت: guard در `move` با NaN پاس می‌شود چون `Math.abs(NaN)<2`=false.
  2. «کلید جهت‌نما…»: timeout — PUT بعد از pointerdown(line)+keyDown نمی‌رسد؛ مسیر `nudge` → `queue`. دیباگ مشابه.
  - تست «کشیدن کادر قرمز» بعد از اصلاحِ `blockUp` (بازنگاشت از `state.start` نه از boxes زنده — یک باگ واقعی محصول بود که اصلاح شد) پاس شد.
- تست‌های BatchPanel/App بعد از این تغییرات هنوز اجرا نشده‌اند — حتماً `npx vitest run` کامل + `npx tsc --noEmit` بعد از رفع دو تست بالا.

## کارهای باقی‌مانده (به ترتیب)
1. رفع دو تست شکست‌خورده بالا؛ اجرای کامل vitest + tsc؛ اجرای تست‌های بک‌اند مرتبط: `backend\.venv\Scripts\python.exe -m pytest backend/tests/test_ocr_geometry.py backend/tests/test_clean_areas.py backend/tests/test_bubble_api.py -q`.
2. فاز ۳ باقی‌مانده: تست برای مسیر dirty در BatchPanel (اختیاری) و تست دستی: جابه‌جایی یک کادر → «پاک‌سازی مجدد این ناحیه» → «درج دوبارهٔ ترجمه».
3. فاز ۴ (اختیاری): «خواندن دوبارهٔ متن از این کادر» برای یک خط + ادغام/جداسازی خط، با هشدار کهنه‌شدن ترجمهٔ همان خط (نیاز به endpoint بک‌اند جدید دارد؛ در برنامهٔ اصلی جدا از فازهای ۱-۳ است).
4. فاز ۵: تکرار اندازه‌گیری فاز ۰ روی سرور گرم (preview.overlay, PUT, clean یک ناحیه)، مستندسازی جریان ویرایش در README (بخش OCR preview)، آپدیت جدول Progress در فایل برنامه (فاز ۲/۳ → Done)، bump نسخه فقط اگر کاربر خواست.
5. کامیت پیشنهادی: دو کامیت جدا — `feat(frontend): drag and resize OCR line and bubble boxes in the preview` و `feat(preview): rebuild only the edited page after manual box changes` (فایل‌ها: بالا + docs).

## محیط
- سرورها در پس‌زمینهٔ همین نشست بالا بودند: بک‌اند 127.0.0.1:8000 (venv: `backend/.venv`)، رابط 127.0.0.1:5174 (نه 5173 — آن پورت را نمونهٔ قدیمی پوشهٔ `t4 workspace - Copy` گرفته). برای اجرای مجدد: `T4_BACKEND_URL=http://127.0.0.1:8000 npm run dev -- --port 5174 --strictPort` در frontend و `backend/.venv/Scripts/python.exe -m uvicorn app.main:app --port 8000` در backend با `T4_DATA_DIR=%LOCALAPPDATA%\T4Translate`.
- گیت: شاخه main، همگام با origin/main تا `25fb5c4`. فایل‌های overlay-*.png و preview-step4-*.png untracked هستند و نباید کامیت شوند.
