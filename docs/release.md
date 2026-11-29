# انتشار نسخهٔ تازه

۱. نسخه را در همهٔ محل‌ها بالا ببرید (فقط همین فرمان؛ نسخه باید `X.Y.Z` باشد):

   ```bash
   python packaging/bump_version.py X.Y.Z
   ```

   این اسکریپت `version.json`، `frontend/package.json`، `frontend/package-lock.json`،
   `backend/pyproject.toml` و بند نسخه در README را با هم عوض می‌کند.

۲. هم‌خوانی را تأیید کنید:

   ```bash
   python -m pytest backend/tests/test_version_consistency.py
   ```

۳. تغییرها را کامیت کنید.

۴. تگ هم‌نام (`vX.Y.Z`) بسازید و push کنید:

   ```bash
   git tag -a vX.Y.Z -m "..." && git push origin refs/tags/vX.Y.Z
   ```

۵. در CI گام «Check release tag matches version.json» باید سبز شود؛ بعد از آن
   بستهٔ ZIP، مانیفست آپدیت و ریلیز منتشر می‌شود.

## تمرین با تگ نامزد انتشار (`-rc`)

تگ پایدار `vX.Y.Z` همیشه ریلیز می‌سازد، پس برای تمرین مسیر کامل تگ از تگ
نامزد انتشار استفاده کنید. این تگ‌ها بیلد و تست دود را اجرا می‌کنند و گام بررسی
تگ را هم واقعاً می‌سنجند، ولی Package/Publish را رد می‌کنند:

```bash
python packaging/bump_version.py X.Y.Z
git commit -am "chore(release): bump version to X.Y.Z"
git push origin main
git tag -a vX.Y.Z-rc.1 -m "release candidate"
git push origin refs/tags/vX.Y.Z-rc.1
```

در `check_tag.py` فقط بخش عددی تگ با `version.json` مقایسه می‌شود، بنابراین
`v0.1.37-rc.1` با نسخهٔ `0.1.37` هم‌خوان است. اگر مسیر تگ/بیلد سبز شد، تگ رسمی
`vX.Y.Z` را روی همان کامیت بزنید تا ریلیز منتشر شود. تگ rc را لازم نیست پاک
کنید؛ ریلیزی از آن ساخته نمی‌شود.

## تگ تاریخی `v0.1.36`

تگ `v0.1.36` روی کامیتی است که `version.json` آن `0.1.35` است (نسخهٔ بسته هنگام
بیلد از نام تگ نوشته شد، نه از مخزن). این تگ دست‌نخورده می‌ماند: حرکت دادنش
force-push روی تگ منتشرشده لازم دارد. بعد از افزودن گام بررسی تگ، هر اجرای
تازه روی این ref عمداً با پیام «تگ … نسخهٔ 0.1.36 را اعلام می‌کند ولی version.json
نسخهٔ 0.1.35 است» متوقف می‌شود — همین رفتار جلوی تکرار drift را می‌گیرد.

## اجرای آزمایشی بدون انتشار

با `workflow_dispatch` و ورودی `dry_run=true` بیلد و تست دود انجام می‌شود ولی
Package/Publish رد می‌شوند. روی ref یک تگ، همین اجرا گام بررسی تگ را هم واقعاً
اجرا می‌کند:

```bash
gh workflow run ci.yml --ref vX.Y.Z -f dry_run=true
```

## خطای «نسخهٔ تگ با version.json نمی‌خواند»

یعنی تگ و نسخهٔ مخزن یکی نیستند: یا bump/کامیت فراموش شده، یا تگ اشتباه زده شده.
فایل‌های نام‌برده در پیام خطا را یکدست کنید و تگ را اصلاح کنید؛ بررسی تگ عمداً
پیش از بیلد متوقف می‌شود تا بسته‌ای با نسخهٔ ثبت‌نشده منتشر نشود.

## بازگردانی

حذف تگ یا ریلیز منتشرشده فقط با تأیید صریح انجام می‌شود:

```bash
gh release delete vX.Y.Z --yes
git push --delete origin vX.Y.Z
```

اگر بسته منتشر شده باشد، کاربرانی که آن را گرفته‌اند تا ریلیز بعدی آپدیت نمی‌گیرند.
