import {fontFamilyKey, persianFamilyName, persianFontName, type FontLike} from './fontName';

/**
 * گروه‌بندی فهرست فونت برای انتخاب‌گر.
 *
 * بستهٔ همراه برنامه ۹۰ فایل فونت دارد؛ فهرست یکدستِ آن طولانی و گیج‌کننده است.
 * هر گروه یک خانواده است («وزیرمتن» با ۹ وزن، «فرناز» با سه نسخه) و نسخه‌های
 * هم‌نام داخل یک خانواده یکی می‌شوند؛ پس فهرست کوتاه‌تر و قابل‌مرور می‌شود.
 */

export type FontChoice = FontLike & {id: string};

export type FontGroup = {
  /** شناسهٔ خانواده؛ کلید باز/بسته بودن گروه در رابط. */
  key: string;
  /** نام فارسی خانواده. */
  label: string;
  /** فونت‌های همین خانواده، مرتب بر اساس نام. */
  fonts: FontChoice[];
};

const collator = new Intl.Collator('fa');

/**
 * خانواده‌هایی که در فهرست انتخاب فونت نمی‌آیند.
 *
 * وزیرمتن فونتِ خودِ برنامه است: رابط کاربری با آن نوشته می‌شود و رندرِ بک‌اند هم
 * وقتی فونت پیشنهادی نصب نباشد به آن برمی‌گردد. پس فایل‌هایش می‌مانند، ولی ۹ وزنش
 * در فهرست انتخاب فونت به کار نمی‌آید و فقط فهرست را شلوغ می‌کند؛ همان گزینهٔ
 * «خودکار» این فونت را می‌دهد.
 */
const HIDDEN_FAMILIES = new Set(['vazirmatn']);

/** فونت‌هایی که در فهرست انتخاب دیده می‌شوند (بدون خانواده‌های پنهان). */
export function visibleFonts(fonts: FontChoice[]): FontChoice[] {
  return fonts.filter(font => !HIDDEN_FAMILIES.has(fontFamilyKey(font)));
}

export function groupFonts(fonts: FontChoice[]): FontGroup[] {
  const groups = new Map<string, FontGroup>();
  const names = new Map<string, Set<string>>();
  for (const font of fonts) {
    if (!font.id) continue;
    const key = fontFamilyKey(font) || font.id;
    const name = persianFontName(font);
    const seen = names.get(key) ?? new Set<string>();
    if (seen.has(name)) continue;   // «0 Farnaz» و «B Farnaz» و «IRFarnaz» یک فونت‌اند
    seen.add(name);
    names.set(key, seen);
    const group = groups.get(key) ?? {key, label: persianFamilyName(font), fonts: []};
    group.fonts.push(font);
    groups.set(key, group);
  }
  const list = [...groups.values()];
  for (const group of list) {
    group.fonts.sort((left, right) => collator.compare(persianFontName(left), persianFontName(right)));
  }
  return list.sort((left, right) => collator.compare(left.label, right.label));
}

export default groupFonts;
