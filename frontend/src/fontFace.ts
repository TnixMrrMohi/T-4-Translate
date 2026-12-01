import {useEffect, useMemo} from 'react';

/**
 * بارگذاری فونت‌های سرور در مرورگر.
 *
 * برای اینکه نام هر فونت با خودِ همان فونت نوشته شود، فایل هر فونت یک بار از
 * `/api/fonts/{id}/file` خوانده و به‌عنوان FontFace ثبت می‌شود؛ سپس هر جا
 * `fontCssFamily(id)` استفاده شود، متن با آن فونت رندر می‌شود.
 */

const requests = new Map<string, Promise<boolean>>();

type FontFaceSetLike = {add: (face: FontFace) => void};

/** نام خانوادگی CSS همان فونتی که با شناسهٔ API بارگذاری می‌شود. */
export function fontCssFamily(id: string): string {
  return `t4-font-${id}`;
}

/** ثبت فونت در مرورگر؛ نتیجهٔ تکراری از کش می‌آید و دوباره دانلود نمی‌شود. */
export function loadFont(id: string): Promise<boolean> {
  if (!id) return Promise.resolve(false);
  const cached = requests.get(id);
  if (cached) return cached;
  if (typeof window === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return Promise.resolve(false);
  }
  const task = new FontFace(fontCssFamily(id), `url("/api/fonts/${encodeURIComponent(id)}/file")`)
    .load()
    .then(face => {
      // تایپ‌اسکریپت قدیمی add را روی FontFaceSet نمی‌شناسد ولی مرورگر دارد.
      (document.fonts as unknown as FontFaceSetLike).add(face);
      return true;
    })
    .catch(() => {
      requests.delete(id);   // فونت پیدا نشد؛ دفعهٔ بعد دوباره تلاش شود.
      return false;
    });
  requests.set(id, task);
  return task;
}

/** بارگذاری گروهی فونت‌ها؛ با `enabled=false` کاری نمی‌کند (مثلاً تا باز شدن فهرست). */
export function useFontFaces(fonts: Array<{id?: string | null}>, enabled = true): void {
  const signature = useMemo(
    () => fonts.map(font => font.id).filter(Boolean).join('|'),
    [fonts],
  );
  useEffect(() => {
    if (!enabled || !signature) return;
    for (const id of signature.split('|')) void loadFont(id);
  }, [signature, enabled]);
}
