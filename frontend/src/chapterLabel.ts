const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

export function toFaDigits(value: number | string): string {
  return String(value).replace(/\d/g, d => FA_DIGITS[Number(d)]);
}

/** نام نمایشی یک چپتر؛ همهٔ مراحل و پنل‌ها همان برچسب یکسان را نشان می‌دهند. */
export function chapterLabel(chapter: {chapterNumber?: number; name?: string} | null | undefined): string {
  if (!chapter) return 'چپتر جاری';
  const num = chapter.chapterNumber;
  if (typeof num === 'number') return num === 0 ? 'چپتر ۰ (پرولوگ)' : `چپتر ${toFaDigits(num)}`;
  return chapter.name || 'چپتر جاری';
}
