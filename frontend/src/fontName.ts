/**
 * نام فارسی فونت‌های همراه برنامه و شناسهٔ خانوادهٔ آن‌ها.
 *
 * فایل‌های فونت با نام لاتین می‌آیند («0 Farnaz»، «B Morvarid_0»، «Koodak Bold»…) و
 * همین باعث می‌شد در فهرست فونت ندانیم کدام فونت کدام است. این ماژول نام لاتین را به
 * نام فارسی همان خانواده برمی‌گرداند تا در فهرست، نام با خودِ فونت نوشته شود.
 *
 * مراحل تطبیق:
 * ۱. یکدست‌سازی ({@link latinFontKey}): حروف کوچک، بدون فاصله/نقطه/خط تیره، بدون
 *    شمارهٔ ابتدای نام و پسوند تکرار آرشیو («0 »، «_0»).
 * ۲. جداکردن سبک‌های چسبیده به نام («koodakbold» → «koodak» + «bold»).
 * ۳. برداشتن پیشوند ناشر («b»/«ir»/«far»/«mj») اگر نام کامل شناخته نشد.
 */

/** خانواده‌های فونت همراه برنامه و معادل فارسی‌شان. */
const PERSIAN_NAMES: Record<string, string> = {
  farnaz: 'فرناز',
  khodkar: 'خودکار',
  koodak: 'کودک',
  koodk: 'کودک',
  lotus: 'لوتوس',
  mahsa: 'مهسا',
  majid: 'مجید',
  mashhad: 'مشهد',
  mehr: 'مهر',
  narm: 'نرم',
  roya: 'رؤیا',
  soroosh: 'سروش',
  tannaz: 'تناز',
  tehran: 'تهران',
  titr: 'تیتر',
  traffic: 'ترافیک',
  yekan: 'یکان',
  akordi: 'آ کُردی',
  afsaneh: 'افسانه',
  arefi: 'عارفی',
  arefgraffiti: 'عارف گرافیتی',
  aseman: 'آسمان',
  elham: 'الهام',
  elm: 'علم',
  elmborder: 'علم حاشیه‌دار',
  esfehan: 'اصفهان',
  haleh: 'هاله',
  helal: 'هلال',
  homa: 'هما',
  kourosh: 'کوروش',
  kourush: 'کوروش',
  mitra: 'میترا',
  moj: 'موج',
  morvarid: 'مروارید',
  setareh: 'ستاره',
  siavash: 'سیاوش',
  sina: 'سینا',
  decotypenaskhvariants: 'نسخ دیکوتایپ',
  dimablue: 'دیما آبی',
  dimaabdi: 'دیما عبدی',
  farjohar: 'جوهر',
  faramina: 'آمینا',
  amina: 'آمینا',
  beirut: 'بیروت',
  dastnevis: 'دست‌نویس',
  gamazad: 'گام آزاد',
  hayat: 'حیات',
  davat: 'داوات',
  kamran: 'کامران',
  irannastaliq: 'نستعلیق',
  kaghaz: 'کاغذ',
  kaghazalef: 'کاغذ الف',
  lalezar: 'لاله‌زار',
  mjliner: 'لاینر',
  mjlinerprintout: 'لاینر چاپی',
  mjlinerscreen: 'لاینر نمایشگر',
  mjlinerscreenbd: 'لاینر نمایشگر بولد',
  mjlinerxl: 'لاینر XL',
  mjlinerxxl: 'لاینر XXL',
  parand: 'پرند',
  ramollah: 'رام‌الله',
  ramolah: 'رام‌الله',   // تایپوی نام فایل در بستهٔ فونت
  moshfegh: 'مشفق',
  mjmoshfegh: 'مشفق',
  negaar: 'نگار',
  persianjadidpc: 'جدید',
  jadid: 'جدید',
  vazircode: 'وزیر کد',
  vazirmatn: 'وزیرمتن',
  vazir: 'وزیر',
  zangar: 'زنگار',
};

/** سبک فونت به فارسی؛ «معمولی» در نام نمی‌آید تا نام کوتاه بماند. */
const STYLE_LABELS: Record<string, string> = {
  regular: 'معمولی',
  normal: 'معمولی',
  bold: 'بولد',
  extrabold: 'فوق بولد',
  ultrabold: 'فوق بولد',
  semibold: 'نیم‌بولد',
  demibold: 'نیم‌بولد',
  medium: 'متوسط',
  light: 'نازک',
  extralight: 'فوق نازک',
  ultralight: 'فوق نازک',
  thin: 'نازک',
  italic: 'ایتالیک',
  oblique: 'ایتالیک',
  black: 'سیاه',
  heavy: 'سیاه',
  outline: 'توخالی',
  shadow: 'سایه‌دار',
};

/** پسوندهای سبک که در خودِ نام خانواده هم می‌آیند («Koodak Bold»، «Lotus Outline»). */
const STYLE_SUFFIXES = [
  'extrabold', 'extralight', 'ultrabold', 'ultralight', 'semibold', 'demibold', 'regular',
  'outline', 'shadow', 'italic', 'oblique', 'medium', 'black', 'heavy', 'light', 'thin', 'bold',
];

/** پیشوندهای ناشر که در بعضی نام فایل‌ها آمده‌اند («B Morvarid»، «IRKamran»). */
const PUBLISHER_PREFIXES = ['ir', 'far', 'mj', 'b'];

export type FontLike = {
  id?: string | null;
  name?: string | null;
  family?: string | null;
  style?: string | null;
  file?: string | null;
};

/** کلید مقایسهٔ نام فونت: «0 Farnaz» و «B Morvarid_0» → «farnaz» و «bmorvarid». */
export function latinFontKey(value: string): string {
  return value
    .replace(/^\s*\d+\s+/, '')   // «0 Koodak Bold» (نتیجهٔ استخراج RAR)
    .replace(/_\d+$/, '')        // «B Morvarid_0»
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** جداکردن پسوندهای سبک از انتهای نام: «koodakbold» → «koodak» + «bold». */
function stripStyles(key: string): {base: string; styles: string[]} {
  let base = key;
  const styles: string[] = [];
  let changed = true;
  while (changed && base) {
    changed = false;
    for (const suffix of STYLE_SUFFIXES) {
      if (base.length > suffix.length && base.endsWith(suffix)) {
        base = base.slice(0, -suffix.length);
        styles.unshift(suffix);
        changed = true;
        break;
      }
    }
  }
  return {base, styles};
}

/** کلید خانواده، با برداشتن پیشوند ناشر اگر همان نام در واژه‌نامه باشد. */
function baseFamilyKey(key: string): string {
  const {base} = stripStyles(key);
  if (!base || PERSIAN_NAMES[base]) return base;
  for (const prefix of PUBLISHER_PREFIXES) {
    if (!base.startsWith(prefix)) continue;
    const trimmed = base.slice(prefix.length);
    if (PERSIAN_NAMES[trimmed]) return trimmed;
  }
  return base;
}

/** نام‌های ممکن فونت که خانواده از آن‌ها خوانده می‌شود، به ترتیب اعتبار. */
function familyCandidates(font: FontLike): string[] {
  return [font.family, font.name, font.id, font.file]
    .filter((value): value is string => Boolean(value))
    .map(value => baseFamilyKey(latinFontKey(value)))
    .filter(Boolean);
}

/** شناسهٔ خانوادهٔ فونت؛ پایهٔ گروه‌بندی فهرست و تطبیق نام فارسی. */
export function fontFamilyKey(font: FontLike): string {
  const keys = familyCandidates(font);
  return keys.find(key => PERSIAN_NAMES[key]) ?? keys[0] ?? '';
}

/** نام خانواده بدون سبک («وزیرمتن» برای «وزیرمتن بولد»). */
export function persianFamilyName(font: FontLike): string {
  const label = PERSIAN_NAMES[fontFamilyKey(font)];
  return label ?? (font.family || font.name || font.id || 'فونت');
}

/** فارسی‌کردن سبک‌ها، بدون تکرار و بدون «معمولی». */
function styleLabels(styles: string[]): string[] {
  const labels = styles
    .map(style => STYLE_LABELS[style.toLowerCase().replace(/[^a-z]/g, '')] ?? '')
    .filter(label => label && label !== 'معمولی');
  return [...new Set(labels)];
}

/**
 * نام کامل فارسی فونت («وزیرمتن فوق بولد»).
 *
 * اگر خانواده در واژه‌نامه نباشد (فونت نصب‌شدهٔ کاربر) همان نام لاتین برگردانده
 * می‌شود تا هیچ فونتی بی‌نام نماند.
 */
export function persianFontName(font: FontLike): string {
  const family = PERSIAN_NAMES[fontFamilyKey(font)];
  if (!family) return font.name || font.family || font.id || 'فونت';
  const raw = latinFontKey(font.family || font.name || font.id || font.file || '');
  const field = (font.style ?? '').trim();
  const labels = styleLabels([...(field ? [field] : []), ...stripStyles(raw).styles]);
  return labels.length ? `${family} ${labels.join(' ')}` : family;
}

export default persianFontName;
