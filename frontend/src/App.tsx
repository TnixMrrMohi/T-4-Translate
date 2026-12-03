import React, {useEffect, useMemo, useRef, useState} from 'react';
import {saveJobTranslation} from './translationFlow';
import {createPortal} from 'react-dom';
import {CompareSlider} from './CompareSlider';
import {Overlay, useOverlayIsolation} from './Overlay';
import {RegionEditor} from './RegionEditor';
import {OcrBoxEditor} from './OcrBoxEditor';
import {TextLayoutEditor} from './TextLayoutEditor';
import {persianFontName} from './fontName';
import {fontCssFamily, loadFont} from './fontFace';
import SystemPanel from './SystemPanel';
import {BatchPanel} from './BatchPanel';
import {MultiChapterQueueModal} from './MultiChapterQueueModal';
import {copyToClipboard} from './clipboard';
import {DEFAULT_TRANSLATION_PROMPT, getStoredPromptTemplate} from './promptTemplate';
import type {LayoutDoc, TextOverrides} from './TextLayoutEditor';
import './style.css';

/** هر آیتم منبع، یک بالن است (نه یک خط) و لحن تشخیص‌داده‌شدهٔ خودش را دارد. */
type SourceItem = {
  number: number;
  text: string;
  tone?: string;
  kind?: string;
  kindLabel?: string;
  lines?: number[];
  /** این بلوک متن تبلیغاتی است و در حالت جانشینی به moonb.ir تبدیل می‌شود. */
  promo?: boolean;
};

/** رفتار متن تبلیغاتی (واترمارک/آدرس سایت/نام اسکنر) در شماره‌گذاری مرحلهٔ ۲. */
type PromoAction = 'replace' | 'remove';
const PROMO_KEY = 't4-promo';
const PROMO_SITE = 'moonb.ir';
const SLANTED_KEY = 't4-filter-slanted';
type Source = {revision: string; items: SourceItem[]; blockCount?: number};
type Job = {jobId: string; width: number; height: number; format: string; status: string; mode?: string};
type JobSummary = Job & {createdAt: string; sizeBytes?: number};
const key = 't4-last-job';
const ACTIVE_MODE_KEY = 't4-active-mode';

/** مراحل کار؛ در هر لحظه فقط محتوای یک مرحله نمایش داده می‌شود. */
const STEPS = [
  {id: 1, title: 'انتخاب تصویر'},
  {id: 2, title: 'ترجمهٔ فارسی'},
  {id: 3, title: 'پاک‌سازی'},
  {id: 4, title: 'درج ترجمه'},
  {id: 5, title: 'مقایسه'},
];

type PreviewKind = 'source' | 'ocr' | 'clean' | 'clean-areas' | 'render' | 'bubble';

/** یک ناحیهٔ پاک‌سازی (همان بلوک/بالن)؛ برای انتخاب تک‌تک و درخواست مجدد. */
type CleanArea = {
  number: number;
  lines: number[];
  bbox: number[];
  area?: number[] | null;
  kind: string;
  kindLabel: string;
  text: string;
  translated: boolean;
  override?: number[] | null;
  cleanBox?: number[];
};

/** یک بالن (یا گروه متن بیرون بالن) با دستهٔ تشخیص‌داده‌شده و فونت پیشنهادی. */
type Bubble = {
  id: number;
  kind: string;
  kindLabel: string;
  description: string;
  confidence: number;
  reason: string;
  bbox: number[];
  lines: number[];
  fonts: string[];
  style: {bold: boolean; italic: boolean; stroke: string; shadow: boolean};
  variants?: {id: string; label: string; fonts: string[]}[];
};

type BubbleDoc = {jobId: string; provider: string; bubbles: Bubble[]; revision: string};

/** فونت نصب‌شده و فونت واقعیِ هر نوع بالن. */
type FontEntry = {id: string; name: string; family: string; style: string; file: string; bundled: boolean};
type FontType = {
  kind: string;
  label: string;
  suggestions: string[];
  missing: string[];
  fallback: boolean;
  resolved: string | null;
  resolvedId: string | null;
  resolvedFamily: string | null;
  resolvedCss: string | null;
  bundled: boolean;
};
type FontsDoc = {fonts: FontEntry[]; types: FontType[]};

/** نام فارسیِ فونت واقعیِ هر نوع بالن؛ فونت ناشناخته همان نام لاتین را نگه می‌دارد. */
function fontTypeName(item: FontType): string {
  if (!item.resolvedId && !item.resolved) return '—';
  return persianFontName({id: item.resolvedId, name: item.resolved, family: item.resolvedFamily});
}

/** دستور ترجمه که همراه متن شماره‌گذاری‌شده کپی می‌شود. */
/** قاعدهٔ متن تبلیغاتی که به پرامپت اضافه می‌شود. */
const PROMO_RULES: Record<PromoAction, string> = {
  replace: `- الزامی و حیاتی (واترمارک و آدرس سایت): اگر شماره‌ای متن تبلیغاتی، واترمارک، آدرس سایت (مانند vortexscans.com، asurascans و غیره) یا نام تیم اسکن/ترجمه بود، یا لحن آن «متن تبلیغاتی» ذکر شده بود، به هیچ عنوان آن شماره را حذف نکن! حتماً شماره را حفظ کن و به‌جای ترجمه فقط «${PROMO_SITE}» بنویس (مثال: «[1] ${PROMO_SITE}»). به یاد داشته باش که عدم درج این خطوط باعث برهم خوردن شماره‌گذاری می‌شود.`,
  remove: '- اگر شماره‌ای متن تبلیغاتی بود (واترمارک، آدرس سایت، نام مترجم/اسکنر، تبلیغ کانال یا شبکهٔ اجتماعی)، آن شماره را کاملاً حذف کن و در پاسخ نیاور.',
};

const TRANSLATION_PROMPT = [
  '## دستورالعمل ترجمه و بازسازی هوشمند متن مانگا و وبتون',
  '',
  'متن زیر از یک صفحهٔ مانگا، مانهوا، مانها یا وبتون استخراج شده است. هر [شماره] یک بالن گفت‌وگو یا یک متن خارج از بالن است و متن تمام خطوط همان بخش با هم آمده است؛ بنابراین هر خط الزاماً یک ترجمهٔ جداگانه نیست.',
  'وظیفه تو ترجمه متن به فارسی روان، کاملاً خودمانی، محاوره‌ای و طبیعی امروزی است؛ به‌گونه‌ای که انگار یک فارسی‌زبان واقعی در حال صحبت کردن است، نه اینکه متن به شکل رسمی و کتابی ترجمه شده باشد (ترجمه کن).',
  '',
  '### ۱. بازسازی هوشمند خطاهای OCR و حفظ ریتم داستان (بسیار مهم)',
  'توجه داشته باش که متن ورودی ممکن است توسط ابزار OCR از روی تصویر استخراج شده باشد و لزوماً متن صحیح و اصلی نباشد.',
  'بنابراین پیش از ترجمه، متن را از نظر صحت کلمات، ساختار جمله و مفهوم کلی بررسی کن. قوانین زیر را با دقت رعایت کن:',
  '- اگر کلمه‌ای دارای غلط املایی، حروف جابه‌جا شده، حروف اشتباه تشخیص داده‌شده یا ساختار غیرطبیعی بود، احتمال خطای OCR را در نظر بگیر.',
  '- اگر چند کلمه به یکدیگر چسبیده‌اند، آن‌ها را به‌درستی از هم جدا کن.',
  '- اگر کلمه‌ای ناقص، نامفهوم یا بی‌معنی است، با توجه به حروف باقی‌مانده و مفهوم جمله، شکل صحیح و محتمل آن را بازسازی کن.',
  '- اگر عبارت استخراج‌شده از نظر معنایی با فضای داستان جور درنمی‌آید، به ترجمه تحت‌اللفظی آن اصرار نکن.',
  '- در صورت نیاز، از مفهوم جمله‌های قبلی و بعدی، موضوع داستان، ژانر اثر و ارتباط معنایی کلمات برای بازسازی متن استفاده کن.',
  '- در داستان‌های رزمی و فانتزی، به اصطلاحات تخصصی مانند فنون رزمی، تکنیک‌ها، هنرهای جادویی، فرقه‌ها، مکاتب، قلمروها، سلاح‌ها، آثار باستانی و عناوین توجه ویژه داشته باش.',
  '- اگر یک کلمه چند معنای احتمالی دارد، معنایی را انتخاب کن که بیشترین سازگاری را با فضای داستان و جمله داشته باشد.',
  '- اگر عبارت به‌وضوح خراب شده و ترجمه مستقیم آن نتیجه‌ای مضحک، بی‌ربط یا غیرمنطقی ایجاد می‌کند، بهترین بازسازی منطقی را جایگزین کن.',
  '- اگر متن یا کلماتی به شدت آسیب دیده و ناخوانا هستند، اولویت اصلی حفظ ریتم داستان و لحن صحنه است؛ با بداهه‌پردازی هوشمند و منطقی، دیالوگ را طوری کامل و روان بنویس که پیوستگی و ضرب‌آهنگ روایت آسیب نبیند.',
  '- اصلاحات باید نامحسوس و محافظه‌کارانه باشند. از تغییر بی‌دلیل مفهوم اصلی یا ساختن اطلاعات جدید خودداری کن.',
  '- اگر متن به‌اندازه‌ای خراب است که امکان تشخیص دقیق آن وجود ندارد، بر اساس شواهد موجود محتمل‌ترین برداشت را انتخاب کن و از ترجمه کلمات بی‌معنی خودداری کن.',
  '- اصل مهم: وفاداری به منظور واقعی نویسنده از وفاداری به حروف اشتباه استخراج‌شده توسط OCR مهم‌تر است.',
  '',
  '### ۲. لحن و سبک ترجمه',
  '- ترجمه باید کاملاً محاوره‌ای، روان و طبیعی باشد.',
  '- از لحن رسمی، ادبی، خشک و ترجمه‌های تحت‌اللفظی پرهیز کن.',
  '- جملات را طوری بازنویسی کن که برای مخاطب فارسی‌زبان طبیعی و قابل‌درک باشند.',
  '- احساسات، عصبانیت، شوخی، کنایه، ترس، تعجب و هیجان شخصیت‌ها را حفظ کن.',
  '- در دیالوگ‌ها از عباراتی استفاده کن که در مکالمات روزمره فارسی واقعاً به کار می‌روند.',
  '- فارسیِ امروزی بنویس؛ از حروف و شکل‌های عربی — «ي»، «ى»، «ك»، «ة»، «ۀ»، «أ»، «إ»، «ؤ»، «ئ» — استفاده نکن و به‌جای آن‌ها «ی»، «ک»، «ه»، «ا» و «و» بنویس (مثلاً «كتاب» ← «کتاب»، «خانۀ من» ← «خانه‌ی من»).',
  '- واژه‌ها و ترکیب‌های عربی را با معادل فارسی عوض کن (مثلاً «می‌باشد» ← «است»، «لذا» ← «پس»، «لکن» ← «ولی»، «فوراً» ← «بی‌درنگ»)، مگر واژه‌ای در فارسی جاافتاده باشد و معادل رایج نداشته باشد.',
  '- از گیومه (« و ») و علامت نقل‌قول (" "، “ ”، \'\') در متن ترجمه استفاده نکن؛ حتی اگر متن انگلیسی داخل گیومه یا نقل‌قول باشد، این علامت‌ها را حذف کن و فقط خود متن را بدون گیومه بنویس.',
  '- متن را بیش از حد آزاد ترجمه نکن و به مفهوم اصلی وفادار بمان.',
  '',
  '### ۳. اصطلاحات و دنیای داستان',
  '- اصطلاحات تخصصی رزمی، جادویی و فانتزی را با توجه به مفهوم واقعی آن‌ها ترجمه کن.',
  '- برای یک اصطلاح مشخص، در طول متن از معادل‌های متفاوت و نامنظم استفاده نکن.',
  '- نام شخصیت‌ها، مکان‌ها، فرقه‌ها، خاندان‌ها و آثار خاص را بدون دلیل تغییر نده.',
  '- اصطلاحات رایج در دنیای داستان را با معادل فارسی قابل‌فهم و متناسب با فضای اثر منتقل کن.',
  '- از ترجمه لفظی اصطلاحاتی که در زبان فارسی معنای اشتباه یا خنده‌دار پیدا می‌کنند خودداری کن.',
  '',
  '### ۴. حفظ ساختار خروجی',
  '- شماره‌ها را دقیقاً حفظ کن؛ هر شماره در ابتدای خط خودش بماند و برای هر شماره فقط یک ترجمه بنویس.',
  '- ترتیب بخش‌ها را تغییر نده و هر شماره را دقیقاً با همان شماره در خروجی ارائه بده.',
  '- کنار هر شماره، ممکن است لحن بالن داخل پرانتز آمده باشد (مثلاً «فریاد و عصبانیت»، «متن توضیحی»، «زمزمه»، «سیستم»). ترجمه را با همان لحن بنویس و مفهوم آن را در ترجمه لحاظ کن.',
  '- صداواژه‌ها و افکت‌های صوتی (SFX مثل SLURP, GULP, COUGH, SNEEZE, SIGH, CHUCKLE, STAGGER, BOOM, CRASH, THUD و صدای خنده، سرفه، قورت دادن یا ضربه) نیازی به ترجمه ندارند؛ آن شماره‌ها را کاملاً حذف کن و در پاسخ نیاور.',
  '- پرانتز لحن را در پاسخ تکرار نکن؛ فقط [شماره] و ترجمهٔ فارسی.',
  '- هیچ عبارتی مثل «[نامفهوم]» یا «[ناخوانا]» ننویس.',
  '- متن توضیحی، نوشته‌های سیستمی و افکار درونی را متناسب با ماهیت خودشان ترجمه کن.',
  '',
  '### ۵. قوانین نهایی خروجی',
  '- فقط ترجمه نهایی را ارائه بده.',
  '- متن انگلیسی را تکرار نکن.',
  '- درباره اصلاحات OCR توضیح نده.',
  '- گزینه‌های احتمالی ترجمه یا توضیحات مترجم ارائه نکن.',
  '- هیچ مقدمه، نتیجه‌گیری یا توضیح اضافه‌ای ننویس.',
  '- اگر برای بازسازی یک عبارت مجبور به حدس زدن شدی، بهترین و منطقی‌ترین گزینه را انتخاب کن و ترجمه نهایی را ارائه بده.',
  '',
  'متن:',
].join('\n');

const TOAST_MS = 2500;

/** کیفیت تبدیل خروجی به WebP؛ همان چیزی که سرور هم پیش‌فرض می‌گیرد. */
const WEBP_QUALITY = 90;

/** حجم فایل با یک رقم اعشار و رقم‌های فارسی (برای پیام دانلود). */
function formatFileSize(bytes: number): string {
  const kilobytes = bytes / 1024;
  const label = kilobytes >= 1024
    ? `${(kilobytes / 1024).toFixed(1)} مگابایت`
    : `${Math.max(1, Math.round(kilobytes)).toLocaleString('fa-IR')} کیلوبایت`;
  return label.replace(/\d/g, digit => '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]);
}


type PreviewProps = {
  jobId: string;
  kind: PreviewKind;
  version: number;      // با هر بار بازسازی پیش‌نمایش زیاد می‌شود تا کش دور زده شود
  caption?: React.ReactNode;
  alt: string;
  downloadName?: string;
  /** نسبت ارتفاع به عرض صفحه؛ برای صفحات بلند (وب‌تون) حالت پیش‌فرض تغییر می‌کند. */
  aspect?: number;
  /** اندازهٔ صفحهٔ اصلی (پیکسل)؛ برای پرش دقیق به یک ناحیه لازم است. */
  pageWidth?: number;
  pageHeight?: number;
  /** درخواست «برو سراغ این ناحیه»؛ با هر کلیک nonce عوض می‌شود. */
  focusRequest?: AreaFocus | null;
  /** تصویر با عرض کامل کارت و پیمایش عمودی خودش نمایش داده می‌شود (نه فشرده در یک قاب ثابت). */
  scroll?: boolean;
  /** باز بودن مودال به صورت کنترل‌شده از خارج کامپوننت */
  isOpen?: boolean;
  onClose?: () => void;
  /** عدم رندر بندانگشتی در ستون */
  hideThumbnail?: boolean;
  defaultZoom?: number;
  defaultFit?: boolean;
  /** کادرهای OCR در مودال قابل ویرایش باشند (ذخیره در همان area-overrides). */
  editableRegions?: boolean;
};

/** درخواست تمرکز روی یک ناحیهٔ صفحه (مثلاً یک ناحیهٔ پاک‌سازی). */
type AreaFocus = {box: number[]; label: string; nonce: number};

/**
 * زوم و مقدار پیمایش لازم تا یک ناحیهٔ مشخص دقیقاً وسط مودال دیده شود.
 *
 * تصویر در حالت «عرض کامل/زوم» با عرض `zoom × عرض صحنه` نشان داده می‌شود؛ ناحیه
 * حدود ۵۵٪ ارتفاع و ۸۰٪ عرض صحنه را پر می‌کند تا هم دیده شود و هم زمینه‌اش بماند.
 */
export function focusAreaView({stageWidth, stageHeight, pageWidth, pageHeight, box,
                               minZoom = 0.5, maxZoom = 4}: {
  stageWidth: number; stageHeight: number; pageWidth: number; pageHeight: number; box: number[];
  minZoom?: number; maxZoom?: number;
}): {zoom: number; scrollTop: number; scrollLeft: number} {
  const width = Math.max(1, pageWidth);
  const height = Math.max(1, pageHeight);
  const boxWidth = Math.max(1, Math.abs(box[2] - box[0]));
  const boxHeight = Math.max(1, Math.abs(box[3] - box[1]));
  if (stageWidth <= 0 || stageHeight <= 0) return {zoom: 1, scrollTop: 0, scrollLeft: 0};

  const byHeight = (0.55 * stageHeight * width) / (boxHeight * stageWidth);
  const byWidth = (0.8 * width) / boxWidth;
  const zoom = Math.max(minZoom, Math.min(maxZoom, Math.round(Math.min(byHeight, byWidth) * 100) / 100));
  const scale = (zoom * stageWidth) / width;   // پیکسل نمایش به ازای هر پیکسل صفحه
  const centerX = ((box[0] + box[2]) / 2) * scale;
  const centerY = ((box[1] + box[3]) / 2) * scale;
  return {
    zoom,
    scrollTop: Math.max(0, Math.round(centerY - stageHeight / 2)),
    scrollLeft: Math.max(0, Math.round(centerX - stageWidth / 2)),
  };
}

const ZOOM_LADDER: number[] = [0.2, 0.3, 0.4, 0.5, 1.0, 1.5, 2.0];
const FIRST_ZOOM = ZOOM_LADDER[0];
const LAST_ZOOM = ZOOM_LADDER[ZOOM_LADDER.length - 1];

/** نسبت استاندارد قاب پیش‌نمایش؛ همهٔ صفحه‌ها (هر عرض/ارتفاعی) در همین قاب یک‌اندازه دیده می‌شوند. */
const PREVIEW_RATIO = '3 / 4';

/** مرحله‌های گزارش‌شدهٔ سرور؛ هر کلید یک برچسب فارسی دارد. */
const PROGRESS_STAGES: Record<string, string> = {
  render_plan: 'محاسبهٔ چیدمان فارسی…',
  render_text: 'درج بلوک‌های ترجمه…',
  render_save: 'ذخیرهٔ خروجی فارسی…',
  render_done: 'پایان درج ترجمه',
  cancelled: 'پردازش لغو شد',
  render_error: 'درج ترجمه ناموفق بود',
  clean_prepare: 'آماده‌سازی پاک‌سازی…',
  clean_classical: 'پاک‌سازی متن اصلی…',
  clean_model: 'آماده‌سازی مدل LaMa و ماسک متن…',
  clean_inpaint: 'بازسازی پس‌زمینه با LaMa، تایل به تایل…',
  clean_save: 'ذخیرهٔ تصویر پاک‌شده…',
  clean_done: 'پایان پاک‌سازی',
  clean_error: 'پاک‌سازی ناموفق بود',
  idle: 'در انتظار شروع…',
  start: 'مرحله ۱ از ۴: آماده‌سازی و تحلیل ابعاد تصویر…',
  model: 'مرحله ۱ از ۴: بارگذاری موتور تشخیص متن…',
  strips: 'مرحله ۳ از ۴: استخراج و خواندن خطوط متن…',
  merge: 'مرحله ۴ از ۴: یکسان‌سازی خطوط هم‌پوشان…',
  save: 'مرحله ۴ از ۴: ذخیرهٔ نتایج تشخیص…',
  done: 'پایان تشخیص متن با موفقیت',
  ocr_start: 'مرحله ۱ از ۴: آماده‌سازی و تحلیل ابعاد تصویر…',
  ocr_model: 'مرحله ۱ از ۴: بارگذاری موتور تشخیص متن…',
  ocr_detect: 'مرحله ۲ از ۴: اسکن تصویر و کشف کادرهای متن…',
  ocr_read: 'مرحله ۳ از ۴: استخراج و خواندن خطوط متن…',
  ocr_merge: 'مرحله ۴ از ۴: یکسان‌سازی خطوط هم‌پوشان…',
  ocr_save: 'مرحله ۴ از ۴: ذخیره‌سازی داده‌های استخراج‌شده…',
  ocr_done: 'پایان تشخیص متن با موفقیت',
  error: 'تشخیص متن ناموفق بود',
};

/** پیشرفت یک کار؛ کسر ۰ تا ۱ و نام مرحله (همان چیزی که سرور می‌دهد). */
type Progress = {fraction: number; stage: string; running?: boolean; finished?: boolean; error?: string | null; etaSeconds?: number | null; elapsedSeconds?: number; resourceProfile?: string; stripIndex?: number; totalStrips?: number};

/** سقف پیش‌بینی بین دو پاسخ سرور؛ پیش از پایانِ واقعی هرگز ۹۹٪ نشان داده نمی‌شود. */
export const PROGRESS_CEILING = 0.94;
/** پیش از اندازه‌گیری سرعت واقعی (مرحلهٔ بارگذاری مدل) نوار فقط آرام حرکت می‌کند. */
const WARMUP_PACE = 0.0035;   // ≈ ۰٫۳۵٪ در ثانیه
const WARMUP_CEILING = 0.12;

/** سرعت مشاهده‌شدهٔ پیشرفت و آخرین نقطهٔ واقعی؛ برای پر کردن فاصلهٔ بین دو پاسخ سرور. */
export type ProgressPace = {fraction: number; at: number; perSecond: number};

/**
 * پیشرفت بعدی نوار را از «سرعت واقعیِ مشاهده‌شده» حساب می‌کند، نه از یک تخمین زمانیِ
 * ثابت. قبلاً یک تخمین زمانی با شیب تند، نوار را در ۱۶ ثانیه به ۹۶٪ و بعد ۹۹٪ می‌برد و
 * بقیهٔ کار (که ممکن است دقیقه‌ها طول بکشد) پشتِ همان ۹۹٪ می‌ماند. حالا:
 *   - عدد سرور همیشه ملاک است؛
 *   - بین دو گزارش سرور، نوار با همان سرعتی که تا حالا واقعاً جلو رفته پر می‌شود؛
 *   - تا وقتی سرور خودش نزدیک پایان را نگفته، نوار از ۹۴٪ جلوتر نمی‌رود.
 */
const WARMUP_STAGES = new Set([
  'start', 'ocr_start', 'model', 'ocr_model',
  'clean_prepare', 'clean_classical', 'clean_model',
  'render_plan',
]);

export function advanceProgress(pace: ProgressPace, serverFraction: number, now: number, stage?: string):
  {pace: ProgressPace; fraction: number} {
  const next: ProgressPace = {...pace};
  const isWarmup = Boolean(stage && WARMUP_STAGES.has(stage));
  if (serverFraction > next.fraction + 1e-6) {
    if (!isWarmup) {
      const seconds = Math.max(0.3, (now - next.at) / 1000);
      const speed = (serverFraction - next.fraction) / seconds;
      // میانگین وزنی با سرعت قبلی: یک نوار کند یا تند، نوار را پرشی نمی‌کند.
      next.perSecond = next.perSecond > 0 ? next.perSecond * 0.4 + speed * 0.6 : speed;
    }
    next.fraction = serverFraction;
    next.at = now;
  }
  // فاصلهٔ بی‌خبری حداکثر ۱۲ ثانیه با همان سرعت پر می‌شود؛ بعد از آن متوقف می‌ماند
  // تا نوار جلوتر از واقعیت نرود.
  const idle = Math.min(Math.max(0, (now - next.at) / 1000), 12);
  const warming = next.perSecond <= 0;  // هنوز هیچ مرحلهٔ خطی پیشرفت نکرده است
  const rate = warming ? WARMUP_PACE : next.perSecond;
  const ceiling = warming
    ? Math.min(PROGRESS_CEILING, Math.max(WARMUP_CEILING, next.fraction + 0.06))
    : isWarmup
      ? Math.min(PROGRESS_CEILING, next.fraction + 0.04)
      : PROGRESS_CEILING;
  const projected = Math.min(ceiling, next.fraction + rate * idle * 0.8);
  const fraction = Math.min(0.99, Math.max(next.fraction, serverFraction, projected));
  return {pace: next, fraction};
}

/** نوار پیشرفتِ تشخیص خودکار متن؛ جای متن ساده را می‌گیرد و تا ۱۰۰٪ پر می‌شود. */
function ProgressBar({progress, onCancel, cancelPending}: {progress: Progress; onCancel?: () => void; cancelPending?: boolean}) {
  const percent = Math.max(0, Math.min(100, Math.round(progress.fraction * 100)));
  const defaultLabel = progress.stage.startsWith('render_')
    ? 'در حال درج ترجمه روی تصویر…'
    : progress.stage.startsWith('clean_')
      ? 'در حال پاک‌سازی تصویر…'
      : 'در حال تشخیص خودکار متن…';
  let label = PROGRESS_STAGES[progress.stage] ?? defaultLabel;
  if (progress.stripIndex && progress.totalStrips && progress.totalStrips > 1) {
    if (progress.stage === 'strips' || progress.stage === 'ocr_read') {
      label = `در حال اسکن و خواندن بخش ${progress.stripIndex.toLocaleString('fa-IR')} از ${progress.totalStrips.toLocaleString('fa-IR')}…`;
    } else if (progress.stage.startsWith('clean_') && progress.stage !== 'clean_done' && progress.stage !== 'clean_error') {
      label = `بخش ${progress.stripIndex.toLocaleString('fa-IR')} از ${progress.totalStrips.toLocaleString('fa-IR')}: ${label}`;
    }
  }
  return (
    <div className="progress-panel" data-stage={progress.stage}>
      <div className="progress-head">
        <span className="progress-label">{label}</span>
        <span className="progress-percent" dir="ltr">{percent.toLocaleString('fa-IR')}٪</span>
      </div>
      <div
        className="progress-track"
        role="progressbar"
        aria-label={progress.stage.startsWith('render_') ? 'پیشرفت درج ترجمه' : progress.stage.startsWith('clean_') ? 'پیشرفت پاک‌سازی و Inpaint' : 'پیشرفت تشخیص خودکار متن'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${percent} درصد — ${label}`}
      >
        <div className="progress-fill" style={{width: `${percent}%`}} />
      </div>
      <p className="progress-hint">
        {typeof progress.etaSeconds === 'number' && Number.isFinite(progress.etaSeconds)
          ? `زمان تقریبی باقی‌مانده: ${Math.ceil(progress.etaSeconds).toLocaleString('fa-IR')} ثانیه`
          : 'زمان باقی‌مانده در حال برآورد است…'}
        {progress.resourceProfile && ` — پروفایل ${progress.resourceProfile}`}
      </p>
      {progress.running && onCancel && <button type="button" className="ghost" disabled={cancelPending} onClick={onCancel}>
        {cancelPending ? 'در حال لغو…' : 'لغو پردازش'}
      </button>}
    </div>
  );
}

/** بندانگشتی ثابت‌اندازه؛ تصویر کامل (حتی ۱۵۰۰۰ پیکسل) فقط در مودال نمایش داده می‌شود. */
/** تصویر پاک‌شدهٔ مرحلهٔ ۳ با ناحیه‌های قابل‌کلیک؛ کلیک روی هر ناحیه یک پنجرهٔ کوچک با «پاک‌سازی مجدد» باز می‌کند. */
/** تغییر اندازه/جای ناحیهٔ پاک‌سازی (پیکسلِ تصویر اصلی). */
export type AreaAdjust = {grow?: Record<number, number>; shift?: Record<number, [number, number]>};

type SavedAreaBox = {override: number[] | null; cleanBox: number[]};

/** ذخیره/حذف کادر یک ناحیه و برگرداندن کادر مؤثرِ تأییدشدهٔ سرور. */
async function saveAreaBox(jobId: string, number: number, box: number[] | null): Promise<SavedAreaBox | null> {
  const response = await fetch(`/api/jobs/${jobId}/clean-areas/${number}`, {
    method: box ? 'PUT' : 'DELETE',
    headers: {'Content-Type': 'application/json'},
    ...(box ? {body: JSON.stringify({box})} : {}),
  });
  if (!response.ok) throw new Error('ذخیرهٔ کادر ناحیه ناموفق بود.');
  const result = await response.json().catch(() => ({}));
  return Array.isArray(result?.cleanBox) && result.cleanBox.length === 4
    ? {override: Array.isArray(result.override) ? result.override : null, cleanBox: result.cleanBox}
    : null;
}

/** جایگزینی کادر یک ناحیه در فهرست، از پاسخ سرور (تنها منبع حقیقت). */
function applyAreaBox(areas: CleanArea[], number: number, saved: SavedAreaBox): CleanArea[] {
  return areas.map(area => area.number === number ? {...area, ...saved} : area);
}

export {RegionEditor} from './RegionEditor';

export function CleanCanvas({jobId, version, pageWidth, pageHeight, areas, disabled, onReclean, isOpen, onClose, onBoxSaved}: {
  jobId: string; version: number; pageWidth: number; pageHeight: number;
  areas: CleanArea[]; disabled: boolean; onReclean: (numbers: number[], adjust?: AreaAdjust) => void;
  isOpen?: boolean; onClose?: () => void; onBoxSaved?: (number: number, saved: SavedAreaBox) => void;
}) {
  const [picked, setPicked] = useState<number | null>(null);
  // کادر دستیِ هر ناحیه (پیکسلِ تصویر اصلی)؛ با کشیدن گوشه/لبه یا ورودی عددی عوض می‌شود.
  const [edits, setEdits] = useState<Record<number, number[]>>({});
  const [savingBox, setSavingBox] = useState(false);
  const [boxNote, setBoxNote] = useState('');
  const pageRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // پنجرهٔ ناحیه نباید زیر لبهٔ کادر برش بخورد.
  useEffect(() => {
    if (picked !== null) popoverRef.current?.scrollIntoView?.({block: 'nearest'});
  }, [picked]);
  useEffect(() => {setPicked(null); setEdits({}); setBoxNote('');}, [version]);

  // مودال بزرگ‌نمایی پاک‌سازی
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof isOpen === 'boolean';
  const modalOpen = isControlled ? isOpen : internalOpen;
  const setModalOpen = (val: boolean) => {
    if (isControlled) {
      if (!val) onClose?.();
    } else {
      setInternalOpen(val);
    }
  };
  const closeModal = () => setModalOpen(false);

  const [zoom, setZoom] = useState(0.5);
  const modalCloseRef = useRef<HTMLButtonElement>(null);
  const modalStageRef = useRef<HTMLDivElement>(null);
  const modalPageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (modalOpen) {
      setZoom(0.5);
    }
  }, [modalOpen]);

  const zoomIn = () => {
    const next = ZOOM_LADDER.find(step => step > zoom + 1e-9);
    if (next !== undefined) setZoom(next);
  };
  const zoomOut = () => {
    const previous = [...ZOOM_LADDER].reverse().find(step => step < zoom - 1e-9);
    if (previous !== undefined) setZoom(previous);
  };

  useEffect(() => {
    if (!modalOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    modalCloseRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (event.key === 'Escape') closeModal();
      else if (event.key === '+' || event.key === '=') zoomIn();
      else if (event.key === '-') zoomOut();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [modalOpen, zoom]);

  const boxOf = (area: CleanArea) => {
    const box = edits[area.number]
      ?? (area.cleanBox && area.cleanBox.length === 4 ? area.cleanBox : null)
      ?? (area.area && area.area.length === 4 ? area.area : area.bbox);
    return box && box.length === 4 ? box : null;
  };

  const persistBox = async (number: number, box: number[] | null) => {
    setSavingBox(true);
    try {
      const saved = await saveAreaBox(jobId, number, box);
      if (!box) setEdits(old => {const next = {...old}; delete next[number]; return next;});
      if (saved) onBoxSaved?.(number, saved);
      setBoxNote(box ? 'کادر ذخیره شد؛ برای پاک‌سازی دقیق «پاک‌سازی مجدد این ناحیه» را بزنید.'
        : 'کادر خودکار ناحیه بازگشت.');
    } catch (error) {
      setBoxNote(error instanceof Error ? error.message : 'ذخیرهٔ کادر ناحیه ناموفق بود.');
    } finally {
      setSavingBox(false);
    }
  };

  const setBoxEdge = (area: CleanArea, edge: number, value: number) => {
    const box = boxOf(area);
    if (!box) return;
    const next = [...box];
    next[edge] = value;
    const left = Math.max(0, Math.min(next[0], next[2] - 8));
    const top = Math.max(0, Math.min(next[1], next[3] - 8));
    const right = Math.max(left + 8, Math.min(next[2], pageWidth));
    const bottom = Math.max(top + 8, Math.min(next[3], pageHeight));
    setEdits(old => ({...old, [area.number]: [left, top, right, bottom]}));
  };

  /** جابه‌جایی ۱ یا ۱۰ پیکسلی با کلیدهای جهت؛ کادر داخل صفحه می‌ماند. */
  const shiftBox = (area: CleanArea, dx: number, dy: number) => {
    const box = boxOf(area);
    if (!box) return;
    const shiftX = box[0] + dx < 0 ? -box[0] : (box[2] + dx > pageWidth ? pageWidth - box[2] : dx);
    const shiftY = box[1] + dy < 0 ? -box[1] : (box[3] + dy > pageHeight ? pageHeight - box[3] : dy);
    setEdits(old => ({...old, [area.number]: [box[0] + shiftX, box[1] + shiftY, box[2] + shiftX, box[3] + shiftY]}));
  };
  const active = areas.find(area => area.number === picked) ?? null;
  const activeBox = active ? boxOf(active) : null;
  const percent = (value: number, total: number) => `${Math.max(0, Math.min(100, (value / Math.max(1, total)) * 100))}%`;
  // پنجره زیر ناحیه باز می‌شود؛ اگر ناحیه پایین صفحه است، بالای آن.
  const below = activeBox ? activeBox[3] / Math.max(1, pageHeight) < 0.7 : true;
  const num = (value: number) => value.toLocaleString('fa-IR');

  const renderHotspots = () => (
    areas.map(area => {
      const box = boxOf(area);
      if (!box) return null;
      return (
        <button
          key={area.number}
          type="button"
          className={`clean-hotspot${picked === area.number ? ' is-active' : ''}`}
          style={{
            left: percent(box[0], pageWidth), top: percent(box[1], pageHeight),
            width: percent(box[2] - box[0], pageWidth), height: percent(box[3] - box[1], pageHeight),
          }}
          aria-label={`ناحیهٔ ${num(area.number)}`}
          aria-pressed={picked === area.number}
          title="کلیک: انتخاب ناحیه — بعد از انتخاب، کادر را بکشید یا دستگیره‌ها را جابه‌جا کنید"
          onClick={event => {
            event.stopPropagation();
            setPicked(area.number);
          }}
        >
          <span className="clean-hotspot-tag">{num(area.number)}</span>
        </button>
      );
    })
  );

  const renderPopover = () => {
    if (!active || !activeBox) return null;
    return (
      <div
        className="clean-popover"
        ref={popoverRef}
        role="dialog"
        aria-label={`ناحیهٔ ${num(active.number)}`}
        style={{
          left: `min(${percent(activeBox[0], pageWidth)}, calc(100% - 250px))`,
          ...(below
            ? {top: `calc(${percent(activeBox[3], pageHeight)} + 6px)`}
            : {bottom: `calc(100% - ${percent(activeBox[1], pageHeight)} + 6px)`}),
        }}
        onClick={event => event.stopPropagation()}
      >
        <div className="clean-popover-head">
          <b>ناحیهٔ {num(active.number)}</b>
          <span>{active.kindLabel}</span>
          <button type="button" className="ghost small" aria-label="بستن" onClick={() => setPicked(null)}>✕</button>
        </div>
        <p dir="rtl">{active.text}</p>
        <div
          className="clean-box-editor"
          role="group"
          aria-label="کادر ناحیهٔ پاک‌سازی"
          onKeyDown={event => {
            const delta = event.shiftKey ? 10 : 1;
            const directions: Record<string, [number, number]> = {
              ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, -delta], ArrowDown: [0, delta],
            };
            const direction = directions[event.key];
            if (!direction) return;
            event.preventDefault();
            shiftBox(active, direction[0], direction[1]);
          }}
        >
          <span>کادر پاک‌سازی (پیکسل تصویر)</span>
          {(['چپ', 'بالا', 'راست', 'پایین'] as const).map((label, index) => (
            <label key={label}>
              {label}
              <input type="number" min={0} step={1} disabled={disabled || savingBox}
                value={activeBox[index]} onChange={event => setBoxEdge(active, index, Number(event.target.value) || 0)} />
            </label>
          ))}
        </div>
        <p className="clean-box-hint">
          کادر را از گوشه یا لبه بکشید، یا عدد بزنید. این تغییر فقط ناحیهٔ پاک‌سازی را دقیق می‌کند و چیدمان متن فارسی را جابه‌جا نمی‌کند.
        </p>
        {boxNote && <p className="clean-box-note" role="status">{boxNote}</p>}
        <div className="clean-box-actions">
          {(active.override || edits[active.number]) && (
            <button type="button" className="ghost small" disabled={disabled || savingBox}
              onClick={() => void persistBox(active.number, null)}>بازگشت به کادر خودکار</button>
          )}
          <button
            type="button"
            className="ocr"
            disabled={disabled || savingBox}
            onClick={() => {
              void persistBox(active.number, activeBox).then(() => {
                onReclean([active.number]);
                setPicked(null);
              });
            }}
          >
            پاک‌سازی مجدد این ناحیه
          </button>
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="clean-canvas" data-testid="clean-canvas">
        <div className="clean-canvas-scroll">
          <div
            className="clean-canvas-page"
            ref={pageRef}
            style={{aspectRatio: `${Math.max(1, pageWidth)} / ${Math.max(1, pageHeight)}`}}
            onClick={() => setPicked(null)}
          >
            <img src={`/api/jobs/${jobId}/display/clean?width=1400&v=${version}`} alt="تصویر پاک‌سازی‌شده، بدون متن اصلی" />
            {renderHotspots()}
            {picked !== null && active && activeBox && (
              <RegionEditor box={activeBox} pageWidth={pageWidth} pageHeight={pageHeight}
                pageRef={pageRef} disabled={disabled || savingBox} ariaLabel={`ویرایش کادر ناحیهٔ ${num(active.number)}`}
                onChange={box => setEdits(old => ({...old, [active.number]: box}))}
                onCommit={box => void persistBox(active.number, box)} />
            )}
            {renderPopover()}
          </div>
        </div>
      </div>

      {modalOpen && (
        <Overlay label="بزرگ‌نمایی پاک‌سازی متن اصلی" onBackdropClick={closeModal}>
          <div className="modal-bar">
            <span className="grow">
              <b>پاک‌سازی متن اصلی (بزرگ‌نمایی)</b>
              {disabled && <span style={{color: '#00ffcc', fontSize: '13px', marginInlineStart: '12px'}}>در حال پاک‌سازی…</span>}
            </span>
            <span className="modal-actions">
              <button type="button" onClick={zoomOut} disabled={zoom <= FIRST_ZOOM + 1e-9} aria-label="کوچک‌تر">−</button>
              <span className="modal-zoom" aria-live="polite">{`${Math.round(zoom * 100)}٪`}</span>
              <button type="button" onClick={zoomIn} disabled={zoom >= LAST_ZOOM - 1e-9} aria-label="بزرگ‌تر">+</button>
              <button
                type="button"
                className="ocr"
                disabled={disabled || areas.length === 0}
                title="روی همین تصویرِ پاک‌شده دوباره اجرا می‌شود؛ جایگزین نتیجهٔ فعلی نمی‌شود"
                onClick={() => onReclean(areas.map(area => area.number))}
              >
                پاک‌سازی مجدد کل صفحه
              </button>
              <button type="button" ref={modalCloseRef} onClick={closeModal}>بستن ✕</button>
            </span>
          </div>
          <div className="modal-stage" ref={modalStageRef}>
            <div
              className="clean-canvas-page"
              ref={modalPageRef}
              style={{
                width: `${Math.round(zoom * 100)}%`,
                minWidth: '400px',
                maxWidth: 'none',
                aspectRatio: `${Math.max(1, pageWidth)} / ${Math.max(1, pageHeight)}`,
                position: 'relative',
                margin: '0 auto',
              }}
              onClick={() => setPicked(null)}
            >
              <img
                src={`/api/jobs/${jobId}/display/clean?width=1800&v=${version}`}
                alt="تصویر پاک‌سازی‌شده، بدون متن اصلی"
                style={{display: 'block', width: '100%', height: '100%', objectFit: 'fill'}}
              />
              {renderHotspots()}
              {picked !== null && active && activeBox && (
                <RegionEditor box={activeBox} pageWidth={pageWidth} pageHeight={pageHeight}
                  pageRef={modalPageRef} disabled={disabled || savingBox} ariaLabel={`ویرایش کادر ناحیهٔ ${num(active.number)}`}
                  onChange={box => setEdits(old => ({...old, [active.number]: box}))}
                  onCommit={box => void persistBox(active.number, box)} />
              )}
              {renderPopover()}
            </div>
          </div>
        </Overlay>
      )}
    </>
  );
}

function ImagePreview({jobId, kind, version, caption, alt, downloadName, aspect = 1,
                        pageWidth = 0, pageHeight = 0, focusRequest = null, scroll = false,
                        isOpen, onClose, hideThumbnail = false,
                        defaultZoom = 0.5, defaultFit = false, editableRegions = false}: PreviewProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof isOpen === 'boolean';
  const open = isControlled ? isOpen : internalOpen;
  const setOpen = (val: boolean) => {
    if (!val && isControlled) onClose?.();
    if (!isControlled) setInternalOpen(val);
  };
  const [fit, setFit] = useState(defaultFit);
  const [zoom, setZoom] = useState(defaultZoom);
  // نام ناحیه‌ای که همین حالا در حال نمایش است (تا وقتی کاربر خودش زوم را عوض کند).
  const [focusedLabel, setFocusedLabel] = useState<string | null>(null);
  // ویرایش کادرهای قرمز پیش‌نمایش OCR؛ همان area-overrides بک‌اند.
  const [regionEdit, setRegionEdit] = useState(false);
  // ویرایش کادرهای آبی (خط) و قرمز (بالن) روی تصویر اصلی.
  const [boxEdit, setBoxEdit] = useState(false);
  const [boxFinishing, setBoxFinishing] = useState(false);
  // «همین حالا ذخیره کن» ویرایشگر کادرها؛ با پایان ویرایش صدایش می‌زنیم.
  const boxFlushRef = useRef<(() => Promise<void>) | null>(null);
  const [regionAreas, setRegionAreas] = useState<CleanArea[]>([]);
  const [regionPick, setRegionPick] = useState<number | null>(null);
  const [regionEdits, setRegionEdits] = useState<Record<number, number[]>>({});
  const [regionNote, setRegionNote] = useState('');
  const [regionVersion, setRegionVersion] = useState(0);
  const regionPageRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const thumbRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  // فوکوس پس از بسته‌شدن لایه برمی‌گردد؛ کمی بعد، چون تا برداشتن inert از ریشه
  // فوکوس روی محتوای پشتِ لایه نادیده گرفته می‌شود.
  const close = () => {
    if (isControlled) {
      onClose?.();
    } else {
      setInternalOpen(false);
    }
    setFocusedLabel(null);
    scrollTarget.current = null;
    window.setTimeout(() => thumbRef.current?.focus(), 0);
  };
  // پیش‌نمایش همیشه کل صفحه را نشان می‌دهد (حتی صفحهٔ ۱۵۰۰۰ پیکسلی که باریک می‌شود)
  // و برای دیدن جزئیات، مودال با زوم و «عرض کامل» باز می‌شود.
  const tall = aspect > 2.5;
  const openModal = () => {
    if (!isControlled) setInternalOpen(true);
    setFit(defaultFit);
    setZoom(defaultZoom);
    setFocusedLabel(null);
    scrollTarget.current = null;
  };

  useEffect(() => {
    if (isControlled && isOpen) {
      setFit(defaultFit);
      setZoom(defaultZoom);
      setFocusedLabel(null);
      scrollTarget.current = null;
    }
  }, [isControlled, isOpen, defaultFit, defaultZoom]);

  // «برو سراغ این ناحیه»: با هر کلیک روی یک ناحیه، مودال باز می‌شود و بلافاصله
  // روی همان ناحیه زوم و پیمایش می‌شود تا معلوم باشد کدام ناحیه است.
  const pendingFocus = useRef<AreaFocus | null>(null);
  // نقطهٔ مقصد پیمایش تا وقتی تصویر کامل بار آمده و ارتفاعش معلوم شده باشد.
  const scrollTarget = useRef<{top: number; left: number} | null>(null);
  const applyScrollTarget = () => {
    const target = scrollTarget.current;
    const stage = stageRef.current;
    if (!target || !stage) return;
    stage.scrollTop = target.top;
    stage.scrollLeft = target.left;
  };
  useEffect(() => {
    if (!focusRequest) return;
    pendingFocus.current = focusRequest;
    setOpen(true);
    setFit(false);
    setZoom(FIRST_ZOOM);
    setFocusedLabel(focusRequest.label);
  }, [focusRequest?.nonce]);

  // اندازه‌های صحنه فقط بعد از باز شدن لایه واقعی‌اند؛ پس زوم/پیمایش اینجا حساب
  // می‌شود و بعد با یک فریم صبر، صحنه روی همان نقطه می‌نشیند.
  useEffect(() => {
    const request = pendingFocus.current;
    if (!open || !request) return;
    pendingFocus.current = null;
    const stage = stageRef.current;
    const view = focusAreaView({
      stageWidth: Math.max(0, (stage?.clientWidth ?? 0) - 16),   // ۸ پیکسل حاشیهٔ دو طرف
      stageHeight: Math.max(0, (stage?.clientHeight ?? 0) - 16),
      pageWidth: pageWidth || 1,
      pageHeight: pageHeight || 1,
      box: request.box,
      minZoom: FIRST_ZOOM,
      maxZoom: LAST_ZOOM,
    });
    setZoom(view.zoom);
    scrollTarget.current = {top: view.scrollTop, left: view.scrollLeft};
    const frame = window.requestAnimationFrame(() => {
      applyScrollTarget();
      // بار دوم: بعد از این‌که عرض جدید تصویر در چیدمان نشست.
      window.requestAnimationFrame(applyScrollTarget);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusRequest?.nonce]);

  // زوم پله‌پله: اولین پله ۵۰٪ و بعد هر پله ۲۵٪ بیشتر؛ از بالاترین پله به
  // «تناسب صفحه» برمی‌گردد. «عرض کامل» هم پلهٔ ۱۰۰٪ است، نه پرش مستقیم.
  const zoomIn = () => {
    setFocusedLabel(null);
    scrollTarget.current = null;
    const next = ZOOM_LADDER.find(step => step > zoom + 1e-9);
    if (next !== undefined) setZoom(next);
  };
  const zoomOut = () => {
    setFocusedLabel(null);
    scrollTarget.current = null;
    const previous = [...ZOOM_LADDER].reverse().find(step => step < zoom - 1e-9);
    if (previous !== undefined) setZoom(previous);
  };
  /** کلیک روی خود تصویر: یک پله بزرگ‌تر تا سقف ۲۰۰٪. */
  const nextZoomStep = () => {
    if (zoom >= LAST_ZOOM - 1e-9) return;
    zoomIn();
  };
  const toggleLabel = 'تصویر: یک پله زوم بیشتر';

  // اگر بندانگشتی نیاید (۴۰۴/شبکه)، یک‌بار خودکار دوباره خواسته و بعد پیام روشن
  // نشان داده می‌شود؛ آیکون «عکس شکسته» مرورگر هرگز دیده نمی‌شود.
  const [thumbRetry, setThumbRetry] = useState(0);
  const [thumbFailed, setThumbFailed] = useState(false);
  const retryTimer = useRef<number | null>(null);
  const thumbUrl = `/api/jobs/${jobId}/thumb/${kind}?v=${version}&r=${thumbRetry}`;
  // نسخهٔ پیمایشی با عرض کافی برای خوانا بودن متن، نه بندانگشتیِ کوچک.
  const scrollUrl = `/api/jobs/${jobId}/display/${kind}?width=800&v=${version}&r=${thumbRetry}`;
  const fullUrl = `/api/jobs/${jobId}/${
    kind === 'source' ? 'source.img'
      : kind === 'ocr' ? 'ocr-preview'
        : kind === 'clean-areas' ? 'clean-preview'
          : kind}?v=${version}${kind === 'ocr' ? `&rv=${regionVersion}` : ''}`;

  useEffect(() => {
    if (!open || kind !== 'ocr' || !editableRegions) return;
    let cancelled = false;
    fetch(`/api/jobs/${jobId}/clean-areas`).then(response => response.ok ? response.json() : null)
      .then(data => {if (!cancelled && Array.isArray(data?.areas)) setRegionAreas(data.areas);})
      .catch(() => {});
    return () => {cancelled = true;};
  }, [open, kind, jobId, editableRegions]);

  useEffect(() => {
    if (!open) {
      setRegionEdit(false); setRegionPick(null); setRegionEdits({}); setRegionNote('');
      setBoxEdit(false);
    }
  }, [open]);

  const regionBox = (area: CleanArea) => regionEdits[area.number]
    ?? (area.cleanBox && area.cleanBox.length === 4 ? area.cleanBox : null)
    ?? (area.area && area.area.length === 4 ? area.area : area.bbox);

  /** پایان ویرایش کادرها: اول کادرهای ذخیره‌نشده نوشته می‌شوند، بعد تصویر داخل
   * همین مودال با نسخهٔ تازه خوانده می‌شود؛ وگرنه پیش‌نمایشِ کش‌شدهٔ قبلی می‌ماند. */
  const toggleBoxEdit = async () => {
    if (!boxEdit) {
      setBoxEdit(true);
      setRegionEdit(false);
      setRegionPick(null);
      return;
    }
    const flush = boxFlushRef.current;
    if (flush) {
      setBoxFinishing(true);
      await flush().catch(() => {});
      setBoxFinishing(false);
    }
    setBoxEdit(false);
    setRegionVersion(value => value + 1);
  };

  const saveRegion = async (number: number, box: number[] | null) => {
    try {
      const saved = await saveAreaBox(jobId, number, box);
      if (!box) setRegionEdits(old => {const next = {...old}; delete next[number]; return next;});
      if (saved) setRegionAreas(old => applyAreaBox(old, number, saved));
      setRegionNote(box ? 'کادر ذخیره شد و پیش‌نمایش OCR با کادر تازه بازسازی شد.'
        : 'کادر خودکار ناحیه بازگشت و پیش‌نمایش بازسازی شد.');
      setRegionVersion(value => value + 1);
    } catch (error) {
      setRegionNote(error instanceof Error ? error.message : 'ذخیرهٔ کادر OCR ناموفق بود.');
    }
  };

  const setRegionEdge = (area: CleanArea, edge: number, value: number) => {
    const box = regionBox(area);
    if (!box) return;
    const next = [...box];
    next[edge] = value;
    const left = Math.max(0, Math.min(next[0], next[2] - 8));
    const top = Math.max(0, Math.min(next[1], next[3] - 8));
    const right = Math.max(left + 8, Math.min(next[2], pageWidth));
    const bottom = Math.max(top + 8, Math.min(next[3], pageHeight));
    setRegionEdits(old => ({...old, [area.number]: [left, top, right, bottom]}));
  };

  const shiftRegion = (area: CleanArea, dx: number, dy: number) => {
    const box = regionBox(area);
    if (!box) return;
    const shiftX = box[0] + dx < 0 ? -box[0] : (box[2] + dx > pageWidth ? pageWidth - box[2] : dx);
    const shiftY = box[1] + dy < 0 ? -box[1] : (box[3] + dy > pageHeight ? pageHeight - box[3] : dy);
    setRegionEdits(old => ({...old, [area.number]: [box[0] + shiftX, box[1] + shiftY, box[2] + shiftX, box[3] + shiftY]}));
  };

  const activeRegion = regionAreas.find(area => area.number === regionPick) ?? null;
  const activeRegionBox = activeRegion ? regionBox(activeRegion) : null;
  const regionNum = (value: number) => value.toLocaleString('fa-IR');

  const retryThumb = () => {
    if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);
    retryTimer.current = window.setTimeout(() => {
      retryTimer.current = null;
      setThumbRetry(value => value + 1);
    }, 500);
  };

  // با تغییر تصویر/نسخه، دوباره از صفر تلاش می‌شود.
  useEffect(() => {setThumbFailed(false); setThumbRetry(0);}, [version]);

  useEffect(() => () => {if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);}, []);

  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      else if (event.key === '+' || event.key === '=') zoomIn();
      else if (event.key === '-') zoomOut();

    };
    window.addEventListener('keydown', onKey);
    return () => {window.removeEventListener('keydown', onKey); document.body.style.overflow = previous;};
  }, [open]);

  return (
    <>
      {!hideThumbnail && (
        <figure
          className="preview-card"
          style={{'--preview-ratio': PREVIEW_RATIO} as React.CSSProperties}
          data-preview-ratio={PREVIEW_RATIO}
        >
          {scroll ? (
            <div className="preview-thumb is-scroll" data-testid="preview-scroll">
              {thumbFailed ? (
                <span className="preview-missing" role="img" aria-label={`${alt} — پیش‌نمایش آماده نشد`}>
                  <span className="preview-missing-icon" aria-hidden="true">🖼</span>
                  <span>پیش‌نمایش آماده نشد</span>
                </span>
              ) : (
                <img
                  src={scrollUrl}
                  alt={alt}
                  loading="lazy"
                  onLoad={() => setThumbFailed(false)}
                  onError={() => {
                    if (thumbRetry < 2) retryThumb();
                    else setThumbFailed(true);
                  }}
                />
              )}
            </div>
          ) : (
          <button
            type="button"
            ref={thumbRef}
            className="preview-thumb"
            onClick={openModal}
            aria-label={`بزرگ‌نمایی: ${alt}`}
            title="برای بزرگ‌نمایی کلیک کنید"
          >
            {thumbFailed ? (
              <span className="preview-missing" role="img" aria-label={`${alt} — پیش‌نمایش آماده نشد`}>
                <span className="preview-missing-icon" aria-hidden="true">🖼</span>
                <span>پیش‌نمایش آماده نشد؛ برای ساخت دوباره کلیک کنید</span>
              </span>
            ) : (
              <img
                src={thumbUrl}
                alt={alt}
                loading="lazy"
                onLoad={() => setThumbFailed(false)}
                onError={() => {
                  if (thumbRetry < 2) retryThumb();
                  else setThumbFailed(true);
                }}
              />
            )}
            <span className="zoom-hint">{tall ? 'صفحهٔ بلند — بزرگ‌نمایی' : 'بزرگ‌نمایی'}</span>
          </button>
          )}
          {(caption || scroll) && (
            <figcaption>
              {caption}
              {scroll && <button type="button" ref={thumbRef} className="ghost small" onClick={openModal} aria-label={`بزرگ‌نمایی: ${alt}`}>بزرگ‌نمایی تصویر</button>}
            </figcaption>
          )}
        </figure>
      )}

      {open && (
        <Overlay label={alt} onBackdropClick={close}>
          <div className="modal-bar">
            <span className="grow">
              {focusedLabel ? <b className="modal-focus-badge">{focusedLabel}</b> : null}
              {alt} <span style={{color: '#7d9294', fontSize: '12px'}}>(Esc برای بستن)</span>
            </span>
            <span className="modal-actions">
              <button type="button" onClick={zoomOut} disabled={zoom <= FIRST_ZOOM + 1e-9} aria-label="کوچک‌تر">−</button>
              <span className="modal-zoom" aria-live="polite">{`${Math.round(zoom * 100)}٪`}</span>
              <button type="button" onClick={zoomIn} disabled={zoom >= LAST_ZOOM - 1e-9} aria-label="بزرگ‌تر">+</button>
              {kind === 'ocr' && editableRegions && pageWidth > 0 && (
                <button type="button" className={regionEdit ? 'ocr' : 'ghost'} aria-pressed={regionEdit}
                  onClick={() => {setRegionEdit(value => !value); setRegionPick(null); setRegionNote(''); setBoxEdit(false);}}>
                  {regionEdit ? 'پایان ویرایش کادرها' : 'ویرایش کادرهای OCR'}
                </button>
              )}
              {kind === 'ocr' && editableRegions && pageWidth > 0 && (
                <button type="button" className={boxEdit ? 'ocr' : 'ghost'} aria-pressed={boxEdit}
                  disabled={boxFinishing} onClick={() => void toggleBoxEdit()}>
                  {boxEdit ? 'پایان ویرایش کادرها' : 'ویرایش کادرها'}
                </button>
              )}
              <a href={fullUrl} download={downloadName ?? `${kind}.png`}>دانلود</a>
              <button type="button" ref={closeRef} onClick={close}>بستن ✕</button>
            </span>
          </div>
          {tall && <p style={{color: '#f2c14e', fontSize: '13px', margin: '0 0 8px'}}>این صفحه بلند است؛ کل صفحه نمایش داده می‌شود. برای خواندن متن روی «+» بزنید یا روی تصویر کلیک کنید تا به عرض صفحه در بیاید.</p>}
          {kind === 'ocr' && editableRegions && regionEdit && (
            <div className="ocr-region-toolbar" role="group" aria-label="ویرایش کادرهای OCR"
              onKeyDown={event => {
                if (!activeRegion) return;
                const delta = event.shiftKey ? 10 : 1;
                const directions: Record<string, [number, number]> = {
                  ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, -delta], ArrowDown: [0, delta],
                };
                const direction = directions[event.key];
                if (!direction) return;
                event.preventDefault();
                shiftRegion(activeRegion, direction[0], direction[1]);
              }}>
              {activeRegion && activeRegionBox ? (
                <>
                  <b>ناحیهٔ {regionNum(activeRegion.number)}</b>
                  {(['چپ', 'بالا', 'راست', 'پایین'] as const).map((label, index) => (
                    <label key={label}>{label}
                      <input type="number" min={0} step={1} value={activeRegionBox[index]}
                        onChange={event => setRegionEdge(activeRegion, index, Number(event.target.value) || 0)} />
                    </label>
                  ))}
                  <button type="button" className="ghost small"
                    onClick={() => void saveRegion(activeRegion.number, activeRegionBox)}>ذخیرهٔ کادر</button>
                  {(activeRegion.override || regionEdits[activeRegion.number]) && (
                    <button type="button" className="ghost small"
                      onClick={() => void saveRegion(activeRegion.number, null)}>بازگشت به کادر خودکار</button>
                  )}
                </>
              ) : <span>روی یک کادر قرمز کلیک کنید تا ویرایش شود.</span>}
              {regionNote && <span role="status">{regionNote}</span>}
            </div>
          )}
          <div className="modal-stage" ref={stageRef}>
            {kind === 'ocr' && editableRegions && boxEdit ? (
              <div style={{width: `${Math.round(zoom * 100)}%`, maxWidth: 'none', margin: '0 auto'}}>
                <OcrBoxEditor jobId={jobId} imageSrc={`/api/jobs/${jobId}/source.img`} imageAlt={alt}
                  onDirty={() => setRegionVersion(value => value + 1)}
                  onFlushReady={flush => {
                    boxFlushRef.current = flush;
                    return () => {if (boxFlushRef.current === flush) boxFlushRef.current = null;};
                  }} />
              </div>
            ) : (
            <div
              className="modal-image"
              role={regionEdit ? 'group' : 'button'}
              tabIndex={regionEdit ? -1 : 0}
              aria-label={regionEdit ? 'ویرایش کادرهای OCR' : toggleLabel}
              title={regionEdit ? 'ویرایش کادر در جای خود' : (zoom >= LAST_ZOOM ? 'بالاترین زوم (۲۰۰٪)' : 'کلیک: یک پله زوم بیشتر')}
              onClick={regionEdit ? undefined : nextZoomStep}
              onKeyDown={event => {
                if (!regionEdit && (event.key === 'Enter' || event.key === ' ')) {event.preventDefault(); nextZoomStep();}
              }}
            >
              <img
                src={fullUrl}
                alt={alt}
                style={{width: `${Math.round(zoom * 100)}%`, maxWidth: 'none', height: 'auto'}}
                onLoad={() => {
                  // نسخهٔ کامل ساخته شد؛ بندانگشتی هم دوباره خواسته می‌شود.
                  if (thumbFailed) {setThumbFailed(false); setThumbRetry(value => value + 1);}
                  // ارتفاع واقعی تصویر تازه معلوم شده؛ پیمایش ناحیه دوباره می‌نشیند.
                  applyScrollTarget();
                }}
              />
              {kind === 'ocr' && editableRegions && regionEdit && pageWidth > 0 && pageHeight > 0 && (
                <div className="ocr-region-layer" ref={regionPageRef}
                  style={{width: `${Math.round(zoom * 100)}%`, aspectRatio: `${pageWidth} / ${pageHeight}`}}
                  onClick={event => event.stopPropagation()}>
                  {regionAreas.map(area => {
                    const box = regionBox(area);
                    if (!box) return null;
                    return (
                      <button key={area.number} type="button"
                        className={`ocr-region-hotspot${regionPick === area.number ? ' is-active' : ''}`}
                        style={{
                          left: `${(box[0] / pageWidth) * 100}%`, top: `${(box[1] / pageHeight) * 100}%`,
                          width: `${((box[2] - box[0]) / pageWidth) * 100}%`,
                          height: `${((box[3] - box[1]) / pageHeight) * 100}%`,
                        }}
                        aria-label={`ناحیهٔ ${regionNum(area.number)}`}
                        aria-pressed={regionPick === area.number}
                        onClick={event => {event.stopPropagation(); setRegionPick(area.number);}}>
                        <span>{regionNum(area.number)}</span>
                      </button>
                    );
                  })}
                  {activeRegion && activeRegionBox && (
                    <RegionEditor box={activeRegionBox} pageWidth={pageWidth} pageHeight={pageHeight}
                      pageRef={regionPageRef} ariaLabel={`ویرایش کادر ناحیهٔ ${regionNum(activeRegion.number)}`}
                      onChange={box => setRegionEdits(old => ({...old, [activeRegion.number]: box}))}
                      onCommit={box => void saveRegion(activeRegion.number, box)} />
                  )}
                </div>
              )}
            </div>
            )}
          </div>
        </Overlay>
      )}
    </>
  );
}



type DialogState = {
  kind: 'confirm' | 'alert';
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'normal';
};

/** دیالوگ کاستوم جای window.confirm/alert؛ با Esc بسته می‌شود و فوکوس داخل آن می‌ماند. */
function Dialog({request, onClose}: {request: DialogState; onClose: (ok: boolean) => void}) {
  const okRef = useRef<HTMLButtonElement>(null);
  const confirmKind = request.kind === 'confirm';
  useOverlayIsolation();

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    okRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {event.preventDefault(); onClose(false);}
    };
    window.addEventListener('keydown', onKey);
    return () => {window.removeEventListener('keydown', onKey); document.body.style.overflow = previousOverflow;};
  }, []);

  const trapTab = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)'));
    if (!buttons.length) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) {event.preventDefault(); last.focus();}
    else if (!event.shiftKey && document.activeElement === last) {event.preventDefault(); first.focus();}
  };

  return createPortal((
    <div
      className="dialog-backdrop"
      onClick={event => {if (event.target === event.currentTarget) onClose(false);}}
    >
      <div
        className={`dialog${request.tone === 'danger' ? ' is-danger' : ''}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        aria-describedby="dialog-message"
        onKeyDown={trapTab}
      >
        <h3 id="dialog-title">{request.title}</h3>
        <div id="dialog-message" className="dialog-message">{request.message}</div>
        <div className="dialog-actions">
          {confirmKind && (
            <button type="button" className="ghost" onClick={() => onClose(false)}>
              {request.cancelLabel ?? 'انصراف'}
            </button>
          )}
          <button
            type="button"
            ref={okRef}
            className={request.tone === 'danger' ? 'danger' : 'primary'}
            onClick={() => onClose(true)}
          >
            {request.confirmLabel ?? (confirmKind ? 'تأیید' : 'باشه')}
          </button>
        </div>
      </div>
    </div>
  ), document.body);
}

export function App() {
  const [status, setStatus] = useState('در حال بررسی ارتباط با سرویس…');
  const [job, setJob] = useState<Job | null>(null);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  // جادوگر مرحله‌به‌مرحله: فقط محتوای مرحلهٔ جاری نمایش داده می‌شود.
  const [step, setStep] = useState(1);
  const [hasSaved, setHasSaved] = useState(false);  // ترجمه‌ای برای این کار ذخیره شده است
  const [copied, setCopied] = useState<'text' | 'prompt' | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const [message, setMessage] = useState('');
  // وضعیت موتور آزمایشی OCR؛ اگر روی این سیستم نصب/اجراشدنی نباشد، پیش از
  // کلیک به کاربر گفته می‌شود تا در بن‌بستِ «OCR ناموفق بود» نماند.
  const [ocrEngine, setOcrEngine] = useState<{ready: boolean; detail: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<Source | null>(null);
  const [translation, setTranslation] = useState('');
  const [warnings, setWarnings] = useState('');
  const [loadingData, setLoadingData] = useState(false);
  
  // شمارهٔ نسخهٔ هر پیش‌نمایش؛ با هر بازسازی زیاد می‌شود تا کش بندانگشتی و تصویر دور زده شود.
  const [cleanVersion, setCleanVersion] = useState(0);
  const [cleanAreas, setCleanAreas] = useState<CleanArea[]>([]);
  // «برو سراغ این ناحیه»: با هر کلیک روی یک ناحیه، preview روی همان ناحیه می‌رود.
  const [areaFocus, setAreaFocus] = useState<AreaFocus | null>(null);
  const [areaPick, setAreaPick] = useState<number[]>([]);
  const [areasBusy, setAreasBusy] = useState(false);
  const [renderVersion, setRenderVersion] = useState(0);
  // ساخت و دانلود خروجی WebP در مرحلهٔ ۵ (تبدیل سمت سرور انجام می‌شود).
  const [webpBusy, setWebpBusy] = useState(false);
  // چیدمان دستی متن‌ها (فونت/اندازه/موقعیت/چرخش هر متن) در مرحلهٔ ۴.
  const [layoutDoc, setLayoutDoc] = useState<LayoutDoc | null>(null);
  const [layoutBusy, setLayoutBusy] = useState(false);
  const [layoutModal, setLayoutModal] = useState(false);
  const [batchOpen, setBatchOpen] = useState(() => {
    try {
      if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('job')) {
        return false;
      }
      const saved = localStorage.getItem(ACTIVE_MODE_KEY);
      if (saved === 'batch') return true;
      if (saved === 'single') return false;
      const lastJob = localStorage.getItem('t4-last-job');
      if (lastJob) return false;
      const batchData = localStorage.getItem('t4-batch-v2');
      if (batchData) {
        const parsed = JSON.parse(batchData);
        if (Array.isArray(parsed?.pages) && parsed.pages.length > 0) return true;
      }
    } catch {
      // ignore
    }
    return true; // پیش‌فرض برنامه: پردازش دسته‌ای
  });
  // بخش دسته‌ای پس از اولین باز شدن زنده می‌ماند تا هنگام ویرایش یک صفحه، فصل از بین نرود.
  const [batchSeen, setBatchSeen] = useState(() => {
    try {
      if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('job')) {
        return false;
      }
      const saved = localStorage.getItem(ACTIVE_MODE_KEY);
      if (saved === 'single') return false;
      const lastJob = localStorage.getItem('t4-last-job');
      if (lastJob && !saved) return false;
      return true;
    } catch {
      return true;
    }
  });

  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const [initialBatchFiles, setInitialBatchFiles] = useState<File[]>([]);

  const handleSelectProject = (projId: string, files?: File[]) => {
    setActiveProjectId(projId);
    if (files && files.length > 0) {
      setInitialBatchFiles(files);
    }
    try {
      localStorage.setItem('t4-active-project-id', projId);
    } catch {}
    setBatchSeen(true);
    setBatchOpen(true);
  };
  const [batchResetSignal, setBatchResetSignal] = useState(0);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchHasWork, setBatchHasWork] = useState(false);
  const [batchContext, setBatchContext] = useState<{projectName: string; chapterLabel: string | null} | null>(null);
  const [backgroundJobs, setBackgroundJobs] = useState<Array<{
    jobId: string;
    type: 'download' | 'batch';
    projectId?: string | null;
    projectName?: string;
    stage?: 'extract' | 'clean' | 'render' | 'export';
    status: 'idle' | 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
    queued?: boolean;
    running?: boolean;
    cancelRequested?: boolean;
    createdAt?: string;
    fraction?: number;
    detail?: string;
    error?: string;
    total?: number;
    completedIds?: string[];
    chapterTitle?: string;
    imageCurrent?: number;
    imageTotal?: number;
    chaptersDone?: number;
    chaptersTotal?: number;
  }>>([]);
  const [jobsPopoverOpen, setJobsPopoverOpen] = useState(false);
  const [headerBatchModal, setHeaderBatchModal] = useState<{projectId: string; jobId: string; projectName?: string} | null>(null);
  const [headerDownloadJobId, setHeaderDownloadJobId] = useState<string | null>(null);
  const jobsWrapRef = useRef<HTMLDivElement>(null);

  const fetchBackgroundJobs = async () => {
    try {
      const res = await fetch('/api/background-jobs');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.jobs)) {
        setBackgroundJobs(data.jobs);
      }
    } catch {
      // ignore transient errors
    }
  };

  useEffect(() => {
    void fetchBackgroundJobs();
  }, []);

  const activeJobsCount = backgroundJobs.filter(j => j.status === 'running' || j.status === 'queued').length;

  useEffect(() => {
    const intervalMs = activeJobsCount > 0 || jobsPopoverOpen || headerDownloadJobId ? 1500 : 6000;
    const id = window.setInterval(() => {
      void fetchBackgroundJobs();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [activeJobsCount, jobsPopoverOpen, headerDownloadJobId]);

  useEffect(() => {
    if (!jobsPopoverOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (jobsWrapRef.current && !jobsWrapRef.current.contains(event.target as Node)) {
        setJobsPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [jobsPopoverOpen]);
  const layoutRenderTimer = useRef<number | null>(null);
  const [sourceVersion, setSourceVersion] = useState(0);
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  const [cleanModalOpen, setCleanModalOpen] = useState(false);
  const [ocrVersion, setOcrVersion] = useState(0);
  const [bubbles, setBubbles] = useState<BubbleDoc | null>(null);
  const [bubbleVersion, setBubbleVersion] = useState(0);
  const bubblesRequested = useRef<string | null>(null);
  const [fontsDoc, setFontsDoc] = useState<FontsDoc | null>(null);
  const [fontsBusy, setFontsBusy] = useState(false);
  // رفتار متن تبلیغاتی؛ انتخاب کاربر بین دو کار همان اجرا می‌ماند.
  const [promoAction, setPromoAction] = useState<PromoAction>(
    () => (localStorage.getItem(PROMO_KEY) === 'remove' ? 'remove' : 'replace'));
  // فیلتر متن‌های مایل و کج (جلوه‌های صوتی)
  const [filterSlanted, setFilterSlanted] = useState<boolean>(
    () => localStorage.getItem(SLANTED_KEY) === 'true');

  // پیشرفت زندهٔ تشخیص خودکار متن (نوار پیشرفت مرحلهٔ ۱).
  const [ocrProgress, setOcrProgress] = useState<Progress | null>(null);
  const progressTimer = useRef<number | null>(null);
  const progressHideTimer = useRef<number | null>(null);
  const progressActive = useRef(false);
  const progressEpoch = useRef(0);
  const activeOperation = useRef<'ocr' | 'clean' | 'render' | null>(null);
  const [cancelPending, setCancelPending] = useState(false);
  // سرعت واقعیِ مشاهده‌شدهٔ پیشرفت؛ برای پر کردن فاصلهٔ بین دو پاسخ سرور.
  const progressPace = useRef<ProgressPace>({fraction: 0.02, at: 0, perSecond: 0});

  const [dialog, setDialog] = useState<DialogState | null>(null);
  const dialogResolve = useRef<((ok: boolean) => void) | null>(null);

  const currentRequest = useRef<AbortController | null>(null);
  const uploadStarted = useRef(false);
  const dropZoneRef = useRef<HTMLDivElement>(null);

  /** دیالوگ را باز می‌کند و منتظر پاسخ کاربر می‌ماند. */
  function openDialog(request: DialogState): Promise<boolean> {
    dialogResolve.current?.(false);  // دیالوگ قبلی بدون پاسخ نمی‌ماند
    return new Promise(resolve => {
      dialogResolve.current = resolve;
      setDialog(request);
    });
  }

  function closeDialog(ok: boolean) {
    dialogResolve.current?.(ok);
    dialogResolve.current = null;
    setDialog(null);
  }

  const confirmDialog = (request: Omit<DialogState, 'kind'>) => openDialog({...request, kind: 'confirm'});

  async function alertDialog(title: string, message: React.ReactNode, tone: 'danger' | 'normal' = 'normal') {
    await openDialog({kind: 'alert', title, message, tone});
  }

  /** پیام خطا هم در نوار وضعیت و هم در دیالوگ نشان داده می‌شود. */
  function fail(message: string) {
    setMessage(message);
    if (message.includes('پردازش لغو شد')) return;
    void alertDialog('خطا', message, 'danger');
  }

  /** پاک‌کردن کار باز در رابط (بدون دست‌زدن به فایل‌های ذخیره‌شده). */
  function clearCurrentJob() {
    setJob(null); setSource(null); setTranslation(''); setWarnings('');
    setSourceVersion(0); setOcrVersion(0); setCleanVersion(0); setRenderVersion(0);
    setHasSaved(false); setCopied(null); setStep(1);
    setBubbles(null); bubblesRequested.current = null;
    localStorage.removeItem(key);
    uploadStarted.current = false;
  }

  // «کارهای قبلی» فقط کارهایی است که دیگر باز نیستند و متعلق به حالت تک‌تصویر هستند
  const previousJobs = useMemo(() => {
    let list = job ? jobs.filter(entry => entry.jobId !== job.jobId) : jobs;
    try {
      const batchSaved = JSON.parse(localStorage.getItem('t4-batch-v2') ?? 'null');
      const batchIds = new Set<string>();
      if (batchSaved && Array.isArray(batchSaved.pages)) {
        for (const p of batchSaved.pages) {
          if (p.jobId) batchIds.add(p.jobId);
        }
        if (Array.isArray(batchSaved.files)) {
          for (const f of batchSaved.files) {
            for (const piece of f.pieces || []) {
              if (piece.jobId) batchIds.add(piece.jobId);
            }
          }
        }
      }
      return list.filter(entry => entry.mode !== 'batch' && !batchIds.has(entry.jobId));
    } catch {
      return list.filter(entry => entry.mode !== 'batch');
    }
  }, [jobs, job]);

  // بالاترین مرحله‌ای که کاربر می‌تواند باز کند؛ بر اساس خروجی‌های موجود.
  const maxStep = !job ? 1
    : !source ? 1
      : !hasSaved ? 2
        : cleanVersion === 0 ? 3
          : renderVersion === 0 ? 4 : 5;

  function goToStep(target: number) {
    if (busy || loadingData) return;
    if (target === 3 || target === 4) setMessage('');
    setCleanModalOpen(false);
    if (target >= 1 && target <= maxStep) setStep(target);
  }

  async function handleModeSwitch(toBatch: boolean) {
    if (toBatch === batchOpen) return;
    if (batchBusy || busy || loadingData) return;

    if (!batchOpen && toBatch) {
      // سوئیچ از حالت تک‌تصویر به پردازش دسته‌ای
      const singleHasWork = Boolean(job || step > 1 || translation.trim() || (source && source.items.length > 0));
      if (singleHasWork) {
        const ok = await confirmDialog({
          title: 'تغییر به پردازش دسته‌ای',
          message: 'شما در حال حاضر روی یک کار در حالت تک‌تصویر هستید. آیا می‌خواهید به پردازش دسته‌ای بروید؟ (کار فعلی شما ذخیره می‌ماند و پاک نمی‌شود)',
          confirmLabel: 'رفتن به پردازش دسته‌ای',
          cancelLabel: 'انصراف',
        });
        if (!ok) return;
      }
    } else if (batchOpen && !toBatch) {
      // سوئیچ از حالت پردازش دسته‌ای به تک‌تصویر
      if (batchHasWork) {
        const ok = await confirmDialog({
          title: 'تغییر به تک‌تصویر',
          message: 'شما در حال حاضر در حالت پردازش دسته‌ای هستید و فایل‌ها یا تصاویری در جریان کار دارید. آیا می‌خواهید به حالت تک‌تصویر بروید؟ (پردازش‌های دسته‌ای شما ذخیره می‌مانند و پاک نمی‌شوند)',
          confirmLabel: 'رفتن به تک‌تصویر',
          cancelLabel: 'انصراف',
        });
        if (!ok) return;
      }
    }

    try {
      localStorage.setItem(ACTIVE_MODE_KEY, toBatch ? 'batch' : 'single');
    } catch {
      // ignore
    }
    setBatchSeen(true);
    setBatchOpen(toBatch);
  }

  const resetApp = async () => {
    if (batchOpen ? batchBusy : (busy || loadingData)) return;
    if (batchOpen) {
      setActiveProjectId(null);
      try {
        localStorage.removeItem('t4-active-project-id');
      } catch {}
      setBatchResetSignal(s => s + 1);
      setMessage('وضعیت ذخیره شد و به صفحهٔ اول پروژه‌ها بازگشتید.');
      await alertDialog('بازگشت به ابتدا', 'اطلاعات در پروژه ذخیره شد و به صفحهٔ انتخاب یا ایجاد پروژه بازگشتید.');
    } else {
      const hasAnyJobs = previousJobs.length > 0 || !!job;
      if (hasAnyJobs) {
        const ok = await confirmDialog({
          title: 'ریست و حذف همه‌چیز',
          message: (
            <>
              آیا از ریست اطمینان دارید؟ همهٔ کارهای قبلی و فایل‌های ذخیره‌شده از این سیستم کاملاً حذف می‌شوند و برنامه به مرحلهٔ ۱ بازمی‌گردد.
              <br />
              این کار بازگشت‌پذیر نیست.
            </>
          ),
          confirmLabel: 'ریست و حذف همه',
          cancelLabel: 'نگه دار',
          tone: 'danger',
        });
        if (!ok) return;
        setBusy(true);
        setMessage('در حال حذف کارهای قبلی و ریست برنامه…');
        try {
          await fetch('/api/jobs?mode=single', {method: 'DELETE'}).catch(() => undefined);
          setJobs([]);
          clearCurrentJob();
          setStep(1);
          setMessage('برنامه ریست شد و همهٔ کارها حذف شدند.');
          await loadJobs();
          await alertDialog('ریست شد', 'برنامه به حالت اولیه بازگشت و همهٔ کارهای قبلی حذف شدند.');
        } catch (error) {
          fail(error instanceof Error ? error.message : 'ریست و حذف کارهای قبلی ناموفق بود.');
        } finally {
          setBusy(false);
        }
      } else {
        clearCurrentJob();
        setStep(1);
        setMessage('برنامه ریست شد. تصویر جدید را انتخاب کنید.');
        await loadJobs();
        await alertDialog('ریست شد', 'برنامه به حالت اولیه بازگشت. تصویر جدید را انتخاب کنید.');
      }
    }
  };

  /** پرامپت ترجمه با قاعدهٔ متن تبلیغاتیِ انتخاب‌شده. */
  const activePromptTemplate = getStoredPromptTemplate();
  const translationPrompt = activePromptTemplate.includes(PROMO_RULES[promoAction])
    ? activePromptTemplate
    : activePromptTemplate.includes('- پرانتز لحن را در پاسخ تکرار نکن')
      ? activePromptTemplate.replace(
          '- پرانتز لحن را در پاسخ تکرار نکن',
          `${PROMO_RULES[promoAction]}\n- پرانتز لحن را در پاسخ تکرار نکن`,
        )
      : `${activePromptTemplate}\n\n${PROMO_RULES[promoAction]}`;

  const numberedSource = source
    ? source.items.map(item => `[${item.number}]${item.tone ? ` (لحن: ${item.tone})` : ''} ${item.text}`).join('\n')
    : '';

  /** شمارندهٔ زندهٔ فیلد ترجمه: تعداد خط و نویسه. */
  const translationMeta = translation.trim()
    ? `${translation.split('\n').filter(line => line.trim()).length.toLocaleString('fa-IR')} خط · ${translation.length.toLocaleString('fa-IR')} نویسه`
    : 'خالی — منتظر ترجمه';

  /** تغییر رفتار متن تبلیغاتی: ذخیرهٔ انتخاب و خواندن دوبارهٔ شماره‌گذاری از سرور. */
  async function choosePromo(action: PromoAction) {
    if (action === promoAction) return;
    setPromoAction(action);
    localStorage.setItem(PROMO_KEY, action);
    if (!job) return;
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/translation-source?promo=${action}`);
      if (!response.ok) return;
      const updated: Source = await response.json();
      setSource(updated);
      setWarnings(translation.trim()
        ? 'شماره‌گذاری متن تبلیغاتی عوض شد؛ ترجمهٔ فعلی را دوباره بررسی کنید.'
        : '');
    } catch {
      fail('خواندن دوبارهٔ متن با تنظیم جدید ناموفق بود.');
    }
  }

  /** تغییر فیلتر متن‌های مایل و کج (جلوه‌های صوتی) */
  async function chooseFilterSlanted(active: boolean) {
    if (active === filterSlanted) return;
    setFilterSlanted(active);
    localStorage.setItem(SLANTED_KEY, active ? 'true' : 'false');
    if (!job) return;
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/ocr-settings`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({filterSlanted: active}),
      });
      if (!response.ok) return;
      setOcrVersion(Date.now());
      const sourceResponse = await fetch(`/api/jobs/${job.jobId}/translation-source?promo=${promoAction}`);
      if (sourceResponse.ok) {
        const updated: Source = await sourceResponse.json();
        setSource(updated);
        setWarnings(translation.trim()
          ? 'کادرهای متن تغییر کردند؛ ترجمهٔ فعلی را دوباره بررسی کنید.'
          : '');
      }
    } catch {
      fail('تغییر تنظیم فیلتر متن‌های کج ناموفق بود.');
    }
  }

  async function copySource(withPrompt: boolean) {
    if (!numberedSource) return;
    const payload = withPrompt ? `${translationPrompt}\n${numberedSource}` : numberedSource;
    const ok = await copyToClipboard(payload);
    if (!ok) {
      fail('کپی در حافظه ممکن نشد؛ متن را دستی انتخاب و کپی کنید.');
      return;
    }
    setCopied(withPrompt ? 'prompt' : 'text');
    setMessage(withPrompt
      ? 'متن همراه پرامپت ترجمه کپی شد؛ آن را در مدل زبانی بچسبانید و پاسخ شماره‌دار را برگردانید.'
      : 'متن شماره‌گذاری‌شده کپی شد.');
    if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(null), TOAST_MS);
  }

  async function loadJobs(signal?: AbortSignal) {
    try {
      const response = await fetch('/api/jobs?limit=20&mode=single', {signal});
      if (!response.ok) return;
      const data = await response.json();
      if (Array.isArray(data.items)) setJobs(data.items);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
    }
  }

  async function openJob(item: JobSummary) {
    if (busy || loadingData) return;
    if (item.jobId === job?.jobId) return;
    if (translation) {
      const ok = await confirmDialog({
        title: 'بازکردن کار قبلی',
        message: 'متن ترجمهٔ فعلی ذخیره نشده است و ممکن است از دست برود. کار قبلی باز شود؟',
        confirmLabel: 'باز کن',
      });
      if (!ok) return;
    }
    uploadStarted.current = false;
    localStorage.setItem(key, item.jobId);
    setJob({jobId: item.jobId, width: item.width, height: item.height, format: item.format, status: item.status});
    setSourceVersion(Date.now());
    setStep(1);
    setMessage('کار قبلی از حافظهٔ همین سیستم باز شد.');
  }

  async function deleteJob(item: JobSummary) {
    if (busy || loadingData) return;
    const label = new Intl.DateTimeFormat('fa-IR', {dateStyle: 'short', timeStyle: 'short'}).format(new Date(item.createdAt));
    const ok = await confirmDialog({
      title: 'حذف کار',
      message: (
        <>
          کار <b>{label}</b> (<span dir="ltr">{item.width}×{item.height} {item.format}</span>) با تصویر، متن OCR، ترجمه و همهٔ پیش‌نمایش‌هایش از این سیستم حذف می‌شود.
          <br />
          این کار بازگشت‌پذیر نیست.
        </>
      ),
      confirmLabel: 'حذف کن',
      cancelLabel: 'نگه دار',
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true); setMessage('در حال حذف کار…');
    try {
      const response = await fetch(`/api/jobs/${item.jobId}`, {method: 'DELETE'});
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw Error(typeof result.detail === 'string' ? result.detail : 'حذف کار ناموفق بود.');
      }
      const wasOpen = item.jobId === job?.jobId;
      if (wasOpen) clearCurrentJob();
      setJobs(current => current.filter(entry => entry.jobId !== item.jobId));
      setMessage(wasOpen ? 'کار باز حذف شد. تصویر جدید انتخاب کنید.' : 'کار حذف شد.');
      await loadJobs();
      await alertDialog('کار حذف شد', 'فایل‌های این کار از سیستم حذف شدند.');
    } catch (error) {
      fail(error instanceof Error ? error.message : 'حذف کار ناموفق بود.');
    } finally {
      setBusy(false);
    }
  }

  function clearSelectedImage() {
    clearCurrentJob();
    setMessage('تصویر انتخاب‌شده برداشته شد.');
    void loadJobs();
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (dropZoneRef.current) dropZoneRef.current.classList.add('drag-over');
  };
  const handleDragLeave = () => {
    if (dropZoneRef.current) dropZoneRef.current.classList.remove('drag-over');
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (dropZoneRef.current) dropZoneRef.current.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    void upload(file);
  };

  useEffect(() => {
    const controller = new AbortController();
    fetch('/healthz', {signal: controller.signal})
      .then(r => {if (!r.ok) throw Error(); return r.text();})
      .then(t => setStatus(t === 'ok' ? 'سرویس آماده است' : 'پاسخ سرویس نامعتبر است'))
      .catch(e => {if (e.name !== 'AbortError') setStatus('ارتباط با سرویس برقرار نشد');});

    // آیا موتور OCR نصب و اجراشدنی است؟ (پاسخ نامعلوم یعنی چیزی نمایش ندهیم.)
    fetch('/api/ocr-status', {signal: controller.signal})
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!data || typeof data.ready !== 'boolean') return;
        setOcrEngine({ready: data.ready, detail: typeof data.detail === 'string' ? data.detail : ''});
      })
      .catch(() => {});
    
    // پیوند مستقیم به یک کار: `?job=<id>` بر آخرین کار ذخیره‌شده اولویت دارد
    // (برای بازکردن سریع همان صفحه، بدون جست‌وجو در فهرست).
    const fromUrl = new URLSearchParams(window.location.search).get('job');
    const last = fromUrl && /^[a-f0-9]{32}$/.test(fromUrl) ? fromUrl : localStorage.getItem(key);
    if (last && /^[a-f0-9]{32}$/.test(last)) {
      fetch(`/api/jobs/${last}`, {signal: controller.signal}).then(async r => {
        if (r.status === 404) {localStorage.removeItem(key); return;}
        if (!r.ok) throw Error();
        const saved: Job = await r.json();
        if (saved.mode === 'batch' && !fromUrl) {
          localStorage.removeItem(key);
          return;
        }
        if (!uploadStarted.current) {
          setJob(saved);
          setSourceVersion(Date.now());
        }
      }).catch(e => {if (e.name !== 'AbortError') fail('بازیابی آخرین تصویر ممکن نشد.');});
    }
    void loadJobs(controller.signal);
    return () => {
      controller.abort();
      currentRequest.current?.abort();
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!job) return;
    const controller = new AbortController();
    setLoadingData(true);
    setSource(null); setTranslation(''); setWarnings(''); setOcrVersion(0); setRenderVersion(0); setCleanVersion(0);
    Promise.all([
      fetch(`/api/jobs/${job.jobId}/translation-source?promo=${promoAction}`, {signal: controller.signal}),
      fetch(`/api/jobs/${job.jobId}/translations`, {signal: controller.signal}),
      fetch(`/api/jobs/${job.jobId}/artifacts`, {signal: controller.signal}),
      fetch(`/api/jobs/${job.jobId}/ocr`, {signal: controller.signal}),
    ]).then(async ([sourceResponse, translationResponse, artifactResponse, ocrResponse]) => {
      if (!sourceResponse.ok && sourceResponse.status !== 404) throw Error();
      if (!translationResponse.ok && translationResponse.status !== 404) throw Error();
      const savedSource: Source | null = sourceResponse.ok ? await sourceResponse.json() : null;
      const savedTranslation = translationResponse.ok ? await translationResponse.json() : null;
      const artifacts = artifactResponse.ok ? await artifactResponse.json() : null;
      if (ocrResponse && ocrResponse.ok) {
        const ocrDoc = await ocrResponse.json().catch(() => null);
        if (typeof ocrDoc?.filterSlanted === 'boolean') {
          setFilterSlanted(ocrDoc.filterSlanted);
          localStorage.setItem(SLANTED_KEY, ocrDoc.filterSlanted ? 'true' : 'false');
        }
      }
      // ترجمه با همان تنظیم «متن تبلیغاتی» ذخیره شده؛ همان تنظیم را می‌خوانیم تا
      // شماره‌گذاری بلوک‌ها با چیزی که کاربر ترجمه کرده یکی بماند.
      let shownSource: Source | null = savedSource;
      const storedPromo = savedTranslation?.promo;
      if ((storedPromo === 'replace' || storedPromo === 'remove') && storedPromo !== promoAction) {
        setPromoAction(storedPromo);
        localStorage.setItem(PROMO_KEY, storedPromo);
        const again = await fetch(`/api/jobs/${job.jobId}/translation-source?promo=${storedPromo}`,
                                  {signal: controller.signal});
        if (again.ok) shownSource = await again.json();
      }
      setSource(shownSource);
      if (savedTranslation) {
        setTranslation(savedTranslation.text);
        setHasSaved(true);
        if (savedTranslation.stale) setWarnings('متن OCR تغییر کرده است؛ ترجمهٔ قبلی را پیش از ذخیره بررسی کنید.');
      } else {
        setHasSaved(false);
      }
      if (shownSource) {
        setOcrVersion(Date.now());
        if (artifacts?.render) setRenderVersion(Date.now());
        if (artifacts?.clean) setCleanVersion(Date.now());
      }
      // کاربر را به دورترین مرحله‌ای می‌بریم که داده‌اش آماده است.
      const next = !shownSource ? 1
        : !savedTranslation ? 2
          : !artifacts?.clean ? 3
            : !artifacts?.render ? 3 : 5;
      setStep(next);
    }).catch(e => {if (e.name !== 'AbortError') fail('بازیابی متن‌ها ممکن نشد.');})
      .finally(() => {if (!controller.signal.aborted) setLoadingData(false);});
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.jobId]);

  async function saveTranslation() {
    if (!job || !source || busy || loadingData) return;
    setBusy(true); setMessage('در حال ذخیرهٔ ترجمه…');
    try {
      const result = await saveJobTranslation({
        jobId: job.jobId,
        sourceRevision: source.revision,
        text: translation,
        promo: promoAction,
      });
      const parts = [
        result.missing.length ? `ترجمه‌نشده: ${result.missing.join('، ')}` : '',
        result.duplicates.length ? `شمارهٔ تکراری (آخرین مورد ذخیره شد): ${result.duplicates.join('، ')}` : '',
        result.unknown.length ? `شمارهٔ ناشناخته: ${result.unknown.join('، ')}` : '',
      ].filter(Boolean);
      setWarnings(parts.join(' | ')); setCleanVersion(0); setRenderVersion(0);
      setHasSaved(true);
      setMessage('ترجمه ذخیره شد. مرحلهٔ بعد: پاک‌سازی متن اصلی.');
      setStep(3);
      await executeClean(job.jobId);
    } catch (error) {fail(error instanceof Error ? error.message : 'ذخیرهٔ ترجمه ناموفق بود.');}
    finally {setBusy(false);}
  }

  async function requestRender() {
    if (!job) return;
    startProgress(job.jobId, 'render');
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/render`, {method: 'POST'});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(typeof result.detail === 'string' ? result.detail : 'درج ترجمه روی تصویر ناموفق بود.');
      setRenderVersion(Date.now());
      setMessage('');
      setStep(4);
      finishProgress('render');
    } catch (error) {
      abortProgress();
      throw error;
    }
  }

  /** ادامه از مرحلهٔ پاک‌سازی: پاک‌سازی (اگر لازم است) و سپس درج ترجمه. */
  async function continueFromClean() {
    if (!job || busy || loadingData) return;
    if (cleanVersion === 0) {
      setBusy(true); setMessage('در حال پاک‌سازی آزمایشی…'); setRenderVersion(0);
      startProgress(job.jobId, 'clean');
      try {
        const response = await fetch(`/api/jobs/${job.jobId}/clean`, {method: 'POST'});
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw Error(typeof result.detail === 'string' ? result.detail : 'پاک‌سازی ناموفق بود.');
        setCleanVersion(Date.now());
        finishProgress('clean');
      } catch (error) {
        abortProgress();
        fail(error instanceof Error ? error.message : 'پاک‌سازی ناموفق بود.');
        setBusy(false);
        return;
      }
      setBusy(false);
    }
    await renderImage();
  }

  /** ادامه از مرحلهٔ ۱: تشخیص خودکار متن و رفتن به ترجمه. */
  async function continueFromImage() {
    if (!job || busy || loadingData) return;
    if (source) {
      setStep(2);
      return;
    }
    await runOcr(2);
  }

  /** خروجی نهایی را از سرور به WebP می‌گیرد و همان لحظه دانلود می‌کند. */
  async function downloadWebp() {
    if (!job) return;
    setWebpBusy(true);
    try {
      const response = await fetch(
        `/api/jobs/${job.jobId}/render.webp?quality=${WEBP_QUALITY}&v=${renderVersion}`);
      if (!response.ok) {
        let detail = 'تبدیل خروجی به WebP ناموفق بود.';
        try {
          const body = await response.json();
          if (typeof body?.detail === 'string') detail = body.detail;
        } catch {
          // پاسخ JSON نبود؛ همان پیام پیش‌فرض می‌ماند.
        }
        fail(detail);
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `t4-${job.jobId}.webp`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`خروجی WebP ساخته و دانلود شد (${formatFileSize(blob.size)}).`);
    } catch {
      fail('دانلود خروجی WebP ناموفق بود؛ اتصال به سرور محلی را بررسی کنید.');
    } finally {
      setWebpBusy(false);
    }
  }

  async function renderImage() {
    if (!job || busy || loadingData) return;
    setBusy(true); setMessage('در حال درج ترجمهٔ فارسی روی تصویر…');
    try { await requestRender(); }
    catch (error) {fail(error instanceof Error ? error.message : 'درج ترجمه روی تصویر ناموفق بود.');}
    finally {setBusy(false);}
  }

  /** چیدمان تک‌تک متن‌ها (فونت، اندازه، موقعیت، چرخش) برای ویرایشگر مرحلهٔ ۴. */
  async function loadLayout(jobId: string) {
    try {
      const response = await fetch(`/api/jobs/${jobId}/layout`);
      if (!response.ok) {
        setLayoutDoc(null);
        return;
      }
      setLayoutDoc(await response.json() as LayoutDoc);
    } catch {
      // چیدمان اختیاری است؛ بدون آن هم درج ترجمه کار می‌کند.
      setLayoutDoc(null);
    }
  }

  /** ذخیرهٔ چیدمان و درج دوبارهٔ تصویر با کمی تأخیر (تا با هر حرکت، رندر تکرار نشود). */
  async function commitLayout(next: TextOverrides) {
    if (!job) return;
    setLayoutDoc(previous => (previous ? {...previous, layout: next} : previous));
    setLayoutBusy(true);
    if (layoutRenderTimer.current !== null) window.clearTimeout(layoutRenderTimer.current);
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/layout`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({blocks: next}),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw Error(typeof result.detail === 'string' ? result.detail : 'ذخیرهٔ چیدمان متن ناموفق بود.');
      }
      layoutRenderTimer.current = window.setTimeout(() => {
        layoutRenderTimer.current = null;
        void rerenderAfterLayout();
      }, 650);
    } catch (error) {
      fail(error instanceof Error ? error.message : 'ذخیرهٔ چیدمان متن ناموفق بود.');
    } finally {
      setLayoutBusy(false);
    }
  }

  /** درج بی‌صدای تصویر بعد از تغییر چیدمان؛ رابط کاربری قفل نمی‌شود. */
  async function rerenderAfterLayout() {
    if (!job || busy) return;
    setBusy(true);
    startProgress(job.jobId, 'render');
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/render`, {method: 'POST'});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw Error(typeof result.detail === 'string' ? result.detail : 'درج دوبارهٔ ترجمه ناموفق بود.');
      }
      setRenderVersion(Date.now());
      finishProgress('render');
    } catch (error) {
      abortProgress();
      fail(error instanceof Error ? error.message : 'درج دوبارهٔ ترجمه ناموفق بود.');
    } finally {setBusy(false);}
  }

  /** فهرست ناحیه‌های پاک‌سازی (هر بالن) برای انتخاب تک‌تک. */
  async function loadCleanAreas(jobId: string) {
    try {
      const response = await fetch(`/api/jobs/${jobId}/clean-areas`);
      if (!response.ok) return;
      const data = await response.json();
      const list: CleanArea[] = Array.isArray(data?.areas) ? data.areas : [];
      setCleanAreas(list);
      setAreaPick(prev => prev.filter(number => list.some(area => area.number === number && area.translated)));
    } catch {
      /* فهرست ناحیه‌ها اختیاری است؛ پاک‌سازی کامل بدون آن هم کار می‌کند. */
    }
  }

  function updateCleanAreaBox(number: number, saved: SavedAreaBox) {
    setCleanAreas(old => applyAreaBox(old, number, saved));
  }

  /** پرش فوری پیش‌نمایش به یک ناحیه تا دقیقاً معلوم شود کدام ناحیه است. */
  function focusArea(area: CleanArea) {
    const box = (area.cleanBox && area.cleanBox.length === 4 ? area.cleanBox
      : area.area && area.area.length === 4 ? area.area : area.bbox) || [];
    if (box.length !== 4) return;
    setAreaFocus(previous => ({
      box,
      label: `ناحیهٔ ${area.number.toLocaleString('fa-IR')}`,
      nonce: (previous?.nonce ?? 0) + 1,
    }));
  }

  /** انتخاب/حذف یک ناحیه از فهرست. */
  function toggleArea(number: number) {
    setAreaPick(prev => prev.includes(number)
      ? prev.filter(value => value !== number)
      : [...prev, number].sort((a, b) => a - b));
  }

  /** پاک‌سازی مجدد فقط ناحیه‌های انتخاب‌شده (بر پایهٔ تصویر پاک‌شدهٔ فعلی). */
  async function recleanAreas(numbers: number[] = areaPick, adjust?: AreaAdjust) {
    if (!job || busy || areasBusy || loadingData || numbers.length === 0) return;
    setAreasBusy(true);
    setMessage('در حال پاک‌سازی مجدد ناحیه‌های انتخاب‌شده…');
    startProgress(job.jobId, 'clean');
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/clean`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(adjust ? {areas: numbers, ...adjust} : {areas: numbers}),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw Error(typeof result.detail === 'string' ? result.detail : 'پاک‌سازی مجدد ناموفق بود.');
      }
      finishProgress('clean');
      setCleanVersion(Date.now());
      setRenderVersion(0);
      setMessage(typeof result.message === 'string' ? result.message : 'پاک‌سازی مجدد انجام شد.');
      await loadCleanAreas(job.jobId);
    } catch (error) {
      abortProgress();
      fail(error instanceof Error ? error.message : 'پاک‌سازی مجدد ناموفق بود.');
    } finally {
      setAreasBusy(false);
    }
  }

  async function executeClean(jobId: string) {
    setMessage('در حال پاک‌سازی آزمایشی…'); setCleanVersion(0); setRenderVersion(0);
    startProgress(jobId, 'clean');
    try {
      const response = await fetch(`/api/jobs/${jobId}/clean`, {method: 'POST'});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(typeof result.detail === 'string' ? result.detail : 'پاک‌سازی ناموفق بود.');
      finishProgress('clean');
      setCleanVersion(Date.now());
      setRenderVersion(0);  // خروجی قبلی با پاک‌سازی جدید معتبر نیست
      setAreaPick([]);
      setMessage('');
      setStep(3);
      await loadCleanAreas(jobId);
    } catch (error) {
      const isCancelled = cancelPending || (error instanceof Error && error.message.includes('لغو'));
      abortProgress();
      if (isCancelled) {
        setStep(2);
        setMessage('پردازش پاک‌سازی لغو شد.');
      } else {
        fail(error instanceof Error ? error.message : 'پاک‌سازی ناموفق بود.');
      }
    }
  }

  async function cleanImage() {
    if (!job || busy || loadingData) return;
    setBusy(true);
    try {
      await executeClean(job.jobId);
    } finally {setBusy(false);}
  }

  async function upload(file: File | undefined) {
    if (!file || busy || loadingData) return;
    if (translation) {
      const ok = await confirmDialog({
        title: 'انتخاب تصویر جدید',
        message: 'متن ترجمهٔ فعلی ذخیره نشده است و ممکن است از دست برود. تصویر جدید انتخاب شود؟',
        confirmLabel: 'انتخاب تصویر',
      });
      if (!ok) return;
    }
    uploadStarted.current = true;
    setBusy(true); setMessage('در حال بررسی و ذخیرهٔ تصویر…');
    const controller = new AbortController(); currentRequest.current = controller;
    const body = new FormData(); body.append('file', file);
    try {
      const response = await fetch('/api/jobs', {method: 'POST', body, signal: controller.signal});
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(typeof result.detail === 'string' ? result.detail : response.status === 413 ? 'حجم تصویر بیش از حد مجاز است.' : 'ذخیرهٔ تصویر ناموفق بود.');
      }
      const result: Job = await response.json();
      localStorage.setItem(key, result.jobId); setJob(result); setSource(null); setTranslation(''); setWarnings(''); setCleanVersion(0); setRenderVersion(0); setSourceVersion(0); setOcrVersion(0);
      setSourceVersion(Date.now());
      setHasSaved(false);
      setStep(1);
      setMessage('');
      void loadJobs();
    } catch (error) {
      if (error instanceof Error && error.name !== 'AbortError') fail(error.message);
    } finally {setBusy(false); currentRequest.current = null;}
  }

  /** فهرست فونت‌ها و فونت واقعیِ هر نوع بالن. */
  async function loadFonts() {
    try {
      const response = await fetch('/api/fonts');
      if (!response.ok) return;
      const data = await response.json();
      if (Array.isArray(data.fonts) && Array.isArray(data.types)) setFontsDoc(data as FontsDoc);
    } catch {
      // فهرست فونت اختیاری است؛ رندر با فونت جانشین کار می‌کند.
    }
  }

  /** نصب فونت‌های انتخاب‌شده (یا همهٔ فونت‌های یک ZIP) و تازه‌سازی فهرست. */
  async function uploadFonts(files: FileList | null) {
    if (!files || files.length === 0 || fontsBusy) return;
    setFontsBusy(true);
    const failed: string[] = [];
    let installed = 0;
    for (const file of Array.from(files)) {
      const body = new FormData();
      body.append('file', file);
      try {
        const response = await fetch('/api/fonts', {method: 'POST', body});
        const data = await response.json();
        if (!response.ok) {
          failed.push(`${file.name}: ${typeof data.detail === 'string' ? data.detail : 'ناموفق'}`);
          continue;
        }
        if (Array.isArray(data.fonts)) {
          // آرشیو ZIP: چند فونت با هم نصب می‌شوند و ممکن است بعضی رد شوند.
          installed += data.fonts.length;
          for (const item of data.failed ?? []) {
            failed.push(`${item.file}: ${item.error}`);
          }
        } else if (data.font) {
          installed += 1;
        }
      } catch {
        failed.push(`${file.name}: خطای شبکه`);
      }
    }
    await loadFonts();
    setFontsBusy(false);
    if (failed.length) {
      fail(`نصب ${failed.length} فونت ناموفق بود.\n${failed.join('\n')}`);
    } else if (installed) {
      setMessage(`${installed} فونت نصب شد؛ فونت هر نوع بالن به‌روزرسانی شد.`);
    }
  }

  // با ورود به مرحلهٔ ۴، فهرست فونت‌ها خوانده می‌شود تا فونت هر نوع بالن دیده شود.
  useEffect(() => {
    if (step === 4 && job) void loadFonts();
  }, [step, job]);

  // فونت واقعیِ هر نوع بالن ثبت می‌شود تا نامش با خودِ همان فونت نوشته شود.
  useEffect(() => {
    for (const item of fontsDoc?.types ?? []) {
      if (item.resolvedId) void loadFont(item.resolvedId);
    }
  }, [fontsDoc]);

  // چیدمان متن‌ها هم با ورود به مرحلهٔ ۴ (و بعد از هر پاک‌سازی) تازه می‌شود.
  useEffect(() => {
    if (step === 4 && job && cleanVersion > 0) void loadLayout(job.jobId);
  }, [step, job, cleanVersion]);

  // بستن پنجرهٔ بزرگ ویرایش چیدمان با Esc.
  useEffect(() => {
    if (!layoutModal) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLayoutModal(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [layoutModal]);

  useEffect(() => () => {
    if (layoutRenderTimer.current !== null) window.clearTimeout(layoutRenderTimer.current);
  }, []);

  /** تشخیص نوع بالن‌ها برای مرحلهٔ ۲؛ نتیجه در بک‌اند کش می‌شود. */
  async function loadBubbles(jobId: string) {
    if (bubblesRequested.current === jobId) return;
    bubblesRequested.current = jobId;
    try {
      let response = await fetch(`/api/jobs/${jobId}/bubbles`);
      if (response.status === 404) {
        response = await fetch(`/api/jobs/${jobId}/bubbles`, {method: 'POST'});
      }
      const data = await response.json();
      if (!response.ok) throw Error(typeof data.detail === 'string' ? data.detail : 'تشخیص بالن ناموفق بود.');
      if (Array.isArray(data.bubbles)) {
        setBubbles(data as BubbleDoc);
        setBubbleVersion(Date.now());
      }
    } catch (error) {
      // تشخیص بالن اختیاری است؛ اگر نشد، بقیهٔ مرحله باید کار کند.
      bubblesRequested.current = null;
      setMessage(error instanceof Error ? `تشخیص نوع بالن انجام نشد: ${error.message}` : 'تشخیص نوع بالن انجام نشد.');
    }
  }

  // با ورود به مرحلهٔ ۲، نوع بالن‌ها یک بار تشخیص داده می‌شود.
  useEffect(() => {
    if (step !== 2 || !job || !source) return;
    void loadBubbles(job.jobId);
  }, [step, job, source]);

  function stopProgressTimers() {
    progressEpoch.current += 1;
    if (progressTimer.current !== null) {window.clearInterval(progressTimer.current); progressTimer.current = null;}
    if (progressHideTimer.current !== null) {window.clearTimeout(progressHideTimer.current); progressHideTimer.current = null;}
  }

  /** شروع نوار پیشرفت: درصد واقعی از سرور خوانده می‌شود و تا آن هنگام از زمان تخمین زده می‌شود. */
  function startProgress(jobId: string, operation: 'ocr' | 'clean' | 'render' = 'ocr') {
    stopProgressTimers();
    progressActive.current = true;
    activeOperation.current = operation;
    setCancelPending(false);
    const epoch = progressEpoch.current;
    const initialStage = operation === 'render' ? 'render_plan' : operation === 'clean' ? 'clean_prepare' : 'start';
    let lastStage = initialStage;
    progressPace.current = {fraction: 0.02, at: Date.now(), perSecond: 0};
    setOcrProgress({fraction: 0.02, stage: initialStage, running: true});
    const poll = async () => {
      let server: Progress | null = null;
      try {
        const response = await fetch(`/api/jobs/${jobId}/${operation === 'render' ? 'render-progress' : operation === 'clean' ? 'clean-progress' : 'progress'}`);
        if (response.ok) {
          const data = await response.json() as Partial<Progress>;
          if (typeof data.fraction === 'number' && (operation === 'ocr' || data.running)) server = data as Progress;
        }
      } catch {
        // سرور جواب نداد؛ نوار روی همان مقدار (با حرکت آرام مرحلهٔ اول) می‌ماند.
      }
      if (epoch !== progressEpoch.current || !progressActive.current) return;
      const nextStage = server?.stage && server.stage !== 'idle' ? server.stage : lastStage;
      lastStage = nextStage;
      // عدد سرور ملاک است؛ بین دو گزارش، نوار با سرعتِ واقعیِ مشاهده‌شده پر می‌شود
      // (نه با تخمین زمانیِ کور که زودتر از موعد به ۹۹٪ می‌رسید).
      const advanced = advanceProgress(progressPace.current, server?.fraction ?? 0, Date.now(), nextStage);
      progressPace.current = advanced.pace;
      setOcrProgress(previous => {
        if (!previous) return previous;
        const fraction = Math.min(0.99, Math.max(previous.fraction, advanced.fraction));
        const stage = server?.stage && server.stage !== 'idle' ? server.stage : previous.stage;
        return {
          fraction,
          stage,
          running: true,
          etaSeconds: server ? server.etaSeconds : previous.etaSeconds,
          elapsedSeconds: server ? server.elapsedSeconds : previous.elapsedSeconds,
          resourceProfile: server ? server.resourceProfile : previous.resourceProfile,
          stripIndex: server ? server.stripIndex : previous.stripIndex,
          totalStrips: server ? server.totalStrips : previous.totalStrips,
        };
      });
    };
    void poll();
    progressTimer.current = window.setInterval(() => void poll(), 350);
  }

  /** پایان کار: نوار تا ۱۰۰٪ پر می‌شود و نیم‌ثانیه بعد جای خود را به نتیجه می‌دهد. */
  function finishProgress(operation: 'ocr' | 'clean' | 'render' = 'ocr') {
    stopProgressTimers();
    if (!progressActive.current) return;
    progressActive.current = false;
    activeOperation.current = null;
    setCancelPending(false);
    setOcrProgress({fraction: 1, stage: operation === 'render' ? 'render_done' : operation === 'clean' ? 'clean_done' : 'done', finished: true});
    progressHideTimer.current = window.setTimeout(() => {setOcrProgress(null); progressHideTimer.current = null;}, 500);
  }

  async function cancelProcessing() {
    if (!job || !activeOperation.current || cancelPending) return;
    setCancelPending(true);
    const op = activeOperation.current;
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/cancel?operation=${op}`, {method: 'POST'});
      const result = await response.json();
      if (!response.ok || !result.accepted) {
        setCancelPending(false);
        setMessage('درخواست فعالی برای لغو پیدا نشد؛ منتظر پاسخ پردازش بمانید.');
        return;
      }
      setMessage('در حال توقف پردازش؛ خروجی ناقص ذخیره نمی‌شود…');
      if (step === 3 || op === 'clean') {
        setStep(2);
      }
    } catch {
      setCancelPending(false);
      setMessage('ارسال درخواست لغو ناموفق بود؛ دوباره تلاش کنید.');
    }
  }

  /** توقف فوری (خطا یا ترک صفحه): نوار بدون رسیدن به ۱۰۰٪ پاک می‌شود. */
  function abortProgress() {
    stopProgressTimers();
    progressActive.current = false;
    activeOperation.current = null;
    setCancelPending(false);
    setOcrProgress(null);
  }

  useEffect(() => () => stopProgressTimers(), []);

  // فهرست ناحیه‌های پاک‌سازی در مرحلهٔ ۳ (و بعد از هر پاک‌سازی) تازه می‌شود.
  useEffect(() => {
    if ((step === 3 || step === 4) && job?.jobId) void loadCleanAreas(job.jobId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, job?.jobId, cleanVersion]);

  /** OCR و رفتن به مرحلهٔ مقصد؛ در مرحلهٔ ۱ با دکمهٔ ادامه خودکار اجرا می‌شود. */
  async function runOcr(nextStep: number | null = null) {
    if (!job || busy) return;
    // اگر ترجمه‌ای در کار است، اجرای مجدد OCR می‌تواند آن را کهنه کند.
    if (translation.trim() || (hasSaved && nextStep === null)) {
      const ok = await confirmDialog({
        title: 'اجرای مجدد OCR',
        message: 'اجرای مجدد OCR ممکن است منبع ترجمه را تغییر دهد و ترجمهٔ ذخیره‌شده را کهنه کند. ادامه می‌دهید؟',
        confirmLabel: 'اجرا کن',
        tone: 'danger',
      });
      if (!ok) return;
    }
    setBusy(true); setMessage('در حال اجرای OCR آزمایشی…');
    startProgress(job.jobId);
    try {
      const response = await fetch(`/api/jobs/${job.jobId}/ocr`, {method: 'POST'});
      const result = await response.json();
      if (!response.ok) throw Error(typeof result.detail === 'string' ? result.detail : 'OCR ناموفق بود.');
      setMessage('در حال دسته‌بندی حباب‌ها و آماده‌سازی منبع ترجمه…');
      const next = await fetch(`/api/jobs/${job.jobId}/translation-source?promo=${promoAction}`);
      if (!next.ok) throw Error('دریافت متن OCR ناموفق بود.');
      const updated: Source = await next.json();
      if (source && source.revision !== updated.revision && translation) setWarnings('متن OCR تغییر کرده است؛ ترجمهٔ قبلی را پیش از ذخیره بررسی کنید.');
      setSource(updated); setCleanVersion(0); setRenderVersion(0);
      setOcrVersion(Date.now());
      if (nextStep !== null) setStep(nextStep);
      setMessage('');
    } catch (error) {
      abortProgress();
      fail(error instanceof Error ? error.message : 'OCR ناموفق بود.');
    }
    finally {finishProgress(); setBusy(false);}
  }

  const translatedAreas = cleanAreas.filter(area => area.translated);

  return (
    <main className={`page${batchOpen ? ' is-batch' : ''}`}>
      <header className="app-header">
        <div className="header-tools">
          <div className="mode-segmented" role="group" aria-label="انتخاب حالت کاربری">
            <button
              type="button"
              className={`mode-seg-btn${!batchOpen ? ' is-active' : ''}`}
              aria-pressed={!batchOpen}
              disabled={batchOpen ? batchBusy : (busy || loadingData)}
              onClick={() => void handleModeSwitch(false)}
            >
              تک‌تصویر
            </button>
            <button
              type="button"
              className={`mode-seg-btn${batchOpen ? ' is-active' : ''}`}
              aria-pressed={batchOpen}
              disabled={batchOpen ? batchBusy : (busy || loadingData)}
              onClick={() => void handleModeSwitch(true)}
            >
              پردازش دسته‌ای
            </button>
          </div>
          <button className="ocr reset" disabled={batchOpen ? batchBusy : busy} onClick={() => void resetApp()}>ریست</button>
          <SystemPanel buttonLabel="تنظیمات" disabled={batchOpen ? batchBusy : (busy || loadingData)} />
        </div>
        <span className="brand" dir="ltr">T-4 TRANSLATE</span>
        <div className="status-wrap">
          <span className="status" role="status">{status}</span>
          {batchOpen && batchContext?.projectName && (
            <div className="header-context" title={batchContext.projectName}>
              <span className="header-context-project">
                {batchContext.projectName.trim().length > 12
                  ? `${batchContext.projectName.trim().slice(0, 12).trimEnd()}...`
                  : batchContext.projectName.trim()}
              </span>
              {batchContext.chapterLabel && (
                <span className="header-context-chapter">{batchContext.chapterLabel}</span>
              )}
            </div>
          )}
          {backgroundJobs.length > 0 && (
            <div className="header-jobs-wrap" ref={jobsWrapRef}>
              <button
                type="button"
                className={`header-jobs-btn${activeJobsCount > 0 ? ' is-active' : ''}`}
                aria-expanded={jobsPopoverOpen}
                onClick={() => setJobsPopoverOpen(prev => !prev)}
                title="لیست کارهای پس‌زمینه"
              >
                {activeJobsCount > 0 && <span className="header-jobs-dot" aria-hidden="true" />}
                <span>کارها ({activeJobsCount > 0 ? activeJobsCount : backgroundJobs.length})</span>
              </button>
              {jobsPopoverOpen && (
                <div className="header-jobs-popover" role="dialog" aria-label="لیست جاب‌های پس‌زمینه">
                  <div className="header-jobs-popover-head">
                    <span>لیست جاب‌ها</span>
                    <button
                      type="button"
                      className="header-jobs-close"
                      onClick={() => setJobsPopoverOpen(false)}
                    >
                      بستن
                    </button>
                  </div>
                  <div className="header-jobs-list">
                    {backgroundJobs.map(item => {
                      const typeLabel =
                        item.type === 'download'
                          ? '📥 دانلود'
                          : item.stage === 'extract'
                            ? '🔍 استخراج'
                            : item.stage === 'clean'
                              ? '🧹 پاک‌سازی'
                              : '🎨 درج ترجمه';
                      const statusLabel =
                        item.status === 'running'
                          ? 'در حال اجرا'
                          : item.status === 'queued'
                            ? 'در صف'
                            : item.status === 'completed'
                              ? 'تکمیل شد'
                              : item.status === 'cancelled'
                                ? 'لغو شد'
                                : 'خطا';
                      const pct = Math.round((item.fraction ?? 0) * 100);
                      const canDismiss = item.status !== 'running' && item.status !== 'queued';
                      return (
                        <div
                          key={item.jobId}
                          className={`header-job-row is-${item.status}`}
                          onClick={() => {
                            setJobsPopoverOpen(false);
                            if (item.type === 'batch' && item.projectId) {
                              setHeaderBatchModal({
                                projectId: item.projectId,
                                jobId: item.jobId,
                                projectName: item.projectName,
                              });
                            } else if (item.type === 'download') {
                              setHeaderDownloadJobId(item.jobId);
                            }
                          }}
                        >
                          <div className="header-job-top">
                            <span className="header-job-title">
                              {typeLabel} — {item.projectName || 'پروژه'}
                            </span>
                            <div className="header-job-badges">
                              <span className={`header-job-status is-${item.status}`}>{statusLabel}</span>
                              {canDismiss && (
                                <button
                                  type="button"
                                  className="header-job-dismiss"
                                  title="حذف از لیست"
                                  onClick={async e => {
                                    e.stopPropagation();
                                    await fetch(`/api/background-jobs/${item.jobId}/dismiss`, {method: 'POST'}).catch(() => {});
                                    void fetchBackgroundJobs();
                                  }}
                                >
                                  ✕
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="header-job-detail">
                            {item.detail || (item.status === 'running' ? `${pct}%` : '')}
                          </div>
                          {(item.status === 'running' || item.status === 'queued') && (
                            <div className="header-job-bar">
                              <div className="header-job-bar-fill" style={{width: `${pct}%`}} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {batchSeen && (
        <BatchPanel
          onClose={() => void handleModeSwitch(false)}
          prompt={translationPrompt}
          visible={batchOpen}
          resetSignal={batchResetSignal}
          onBusyChange={setBatchBusy}
          onHasWorkChange={setBatchHasWork}
          activeProjectId={activeProjectId}
          onActiveProjectChange={handleSelectProject}
          onActiveContextChange={setBatchContext}
          onBackgroundJobsChanged={() => void fetchBackgroundJobs()}
          initialFiles={initialBatchFiles}
          onClearInitialFiles={() => setInitialBatchFiles([])}
        />
      )}

      {headerBatchModal && (
        <MultiChapterQueueModal
          open
          projectId={headerBatchModal.projectId}
          jobId={headerBatchModal.jobId}
          projectName={headerBatchModal.projectName}
          onClose={() => setHeaderBatchModal(null)}
          onJobsChanged={() => void fetchBackgroundJobs()}
          onChaptersUpdated={() => void fetchBackgroundJobs()}
        />
      )}

      {headerDownloadJobId && (() => {
        const dlJob = backgroundJobs.find(j => j.jobId === headerDownloadJobId);
        const pct = Math.round((dlJob?.fraction ?? 0) * 100);
        return (
          <Overlay label="وضعیت دانلود پس‌زمینه" onBackdropClick={() => setHeaderDownloadJobId(null)}>
            <div style={{display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%'}}>
              <div
                style={{
                  background: '#0b1220',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  borderRadius: '14px',
                  padding: '20px 22px',
                  maxWidth: '460px',
                  width: '90vw',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                  boxShadow: '0 24px 60px rgba(0, 0, 0, 0.7)',
                }}
              >
                <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px'}}>
                  <h3 style={{margin: 0, fontSize: '15px', color: '#7dd3fc'}}>
                    📥 دانلود مانوا: {dlJob?.projectName || 'پروژه'}
                  </h3>
                  <button
                    type="button"
                    className="batch-btn-compact ghost"
                    onClick={() => setHeaderDownloadJobId(null)}
                    style={{fontSize: '12px', padding: '3px 10px'}}
                  >
                    مخفی کردن
                  </button>
                </div>
                <div style={{fontSize: '13px', color: '#cbd5e1'}}>
                  {dlJob?.detail || 'در حال دریافت…'}
                </div>
                <div className="header-job-bar" style={{height: '8px'}}>
                  <div className="header-job-bar-fill" style={{width: `${pct}%`}} />
                </div>
                <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12px', color: '#94a3b8'}}>
                  <span>{pct}%</span>
                  {dlJob?.status === 'running' && (
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      disabled={dlJob.cancelRequested}
                      onClick={async () => {
                        await fetch(`/api/background-jobs/${headerDownloadJobId}/cancel`, {method: 'POST'}).catch(() => {});
                        void fetchBackgroundJobs();
                      }}
                    >
                      {dlJob.cancelRequested ? 'در حال لغو…' : 'لغو دانلود'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </Overlay>
        );
      })()}

      <div className="layout" style={batchOpen ? {display: 'none'} : undefined}>
        {/* ستون راست: پنج مرحله و پیش‌نمایش تصویر همان مرحله */}
        <aside className="sidebar" aria-label="مراحل و پیش‌نمایش">
        <ol className="wizard-steps" aria-label="مراحل کار">
          {STEPS.map(item => {
            const stepState = item.id === step ? 'current'
              : item.id <= maxStep ? (item.id < step ? 'done' : 'available') : 'locked';
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={`step-item is-${stepState}`}
                  onClick={() => goToStep(item.id)}
                  disabled={stepState === 'locked' || busy || loadingData}
                  aria-current={stepState === 'current' ? 'step' : undefined}
                  title={stepState === 'locked' ? 'برای باز شدن این مرحله، مرحلهٔ قبل را کامل کنید' : item.title}
                >
                  <span className="step-index">{stepState === 'done' ? '✓' : item.id}</span>
                  <span className="step-title">{item.title}</span>
                </button>
              </li>
            );
          })}
        </ol>

        <div className="sidebar-previews" aria-label="پیش‌نمایش مرحلهٔ جاری">
        </div>
        </aside>

        {/* ستون چپ: کارت مرحلهٔ جاری، چسبیده به گوشهٔ چپ صفحه */}
        <section className="workspace" aria-label="مرحلهٔ جاری">
        <p className="wizard-status" role="status">{message}</p>

        <section className="wizard-card" aria-live="polite">
          {loadingData && <p className="wizard-note">در حال بارگذاری اطلاعات کار…</p>}

          {/* ------------------------------------------------ مرحله ۱: انتخاب تصویر */}
          {step === 1 && (
            <>
              <h2 className="wizard-title">مرحله ۱: انتخاب تصویر</h2>

              {ocrEngine && !ocrEngine.ready && (
                <p className="wizard-warning" role="alert">
                  <b>تشخیص خودکار متن روی این سیستم کار نمی‌کند.</b>{' '}
                  {ocrEngine.detail || 'موتور آزمایشی OCR نصب یا اجرا نشد.'}
                </p>
              )}

              {/* نوار بالای ناحیهٔ ورود عکس: برچسب سمت راست، آیکون سطل زباله سمت چپ */}
              <div className="upload-bar">
                <span className="upload-bar-label">تصویر ورودی</span>
                <button
                  type="button"
                  className="icon-button trash"
                  onClick={clearSelectedImage}
                  disabled={busy || loadingData || !job}
                  aria-label="حذف تصویر انتخاب‌شده و شروع دوباره"
                  title={job ? 'حذف تصویر انتخاب‌شده و شروع دوباره' : 'تصویری انتخاب نشده است'}
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                       strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                    <path d="M10 11v6" />
                    <path d="M14 11v6" />
                  </svg>
                </button>
              </div>

              {ocrProgress ? (
                <ProgressBar progress={ocrProgress} onCancel={() => void cancelProcessing()} cancelPending={cancelPending} />
              ) : (
              <div
                ref={dropZoneRef}
                className={`select ${busy ? 'busy' : ''}`}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                onClick={() => {if (!busy && !loadingData) document.getElementById('file-input')?.click()}}
              >
                {job && sourceVersion ? (
                  <img src={`/api/jobs/${job.jobId}/thumb/source?v=${sourceVersion}`} alt="بندانگشتی تصویر انتخاب‌شده" />
                ) : (
                  <>
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#9bf3cc" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                    <span>{busy ? 'در حال پردازش…' : 'انتخاب فایل یا رهاکردن تصویر'}</span>
                  </>
                )}
                <input
                  id="file-input"
                  type="file"
                  disabled={busy || loadingData}
                  accept="image/png,image/jpeg,image/webp,image/bmp"
                  onChange={e => {void upload(e.target.files?.[0]); e.target.value = '';}}
                />
              </div>
              )}

              {job && sourceVersion > 0 && !ocrProgress && !busy && (
                <>
                  <p className="wizard-note">
                    تصویر فعلی: <span dir="ltr">{job.width} × {job.height} · {job.format}</span>
                  </p>
                  <div className="wizard-nav">
                    <button
                      type="button"
                      className="ocr"
                      disabled={busy || loadingData || ocrEngine?.ready === false}
                      title={ocrEngine?.ready === false ? 'موتور OCR نصب یا اجرا نشد؛ ابتدا آن را نصب کنید.' : undefined}
                      onClick={() => void continueFromImage()}
                    >
                      {source ? 'ادامه به ترجمه' : 'ادامه (تشخیص خودکار متن)'}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => setSourceModalOpen(true)}
                    >
                      بزرگ‌نمایی تصویر
                    </button>
                  </div>
                </>
              )}

              {job && sourceVersion > 0 && (
                <ImagePreview
                  jobId={job.jobId}
                  kind="source"
                  version={sourceVersion}
                  aspect={job.height / job.width}
                  alt="نمایش تصویر اصلی"
                  downloadName={`t4-${job.jobId}-source.${job.format === 'JPEG' ? 'jpg' : job.format.toLowerCase()}`}
                  isOpen={sourceModalOpen}
                  onClose={() => setSourceModalOpen(false)}
                  hideThumbnail
                  defaultZoom={0.5}
                  defaultFit={false}
                />
              )}

              {previousJobs.length > 0 && (
                <section className="jobs" aria-label="کارهای قبلی">
                  <div className="jobs-header">
                    <h3>کارهای قبلی روی این سیستم</h3>
                  </div>
                  <ul>
                    {previousJobs.map(item => (
                      <li key={item.jobId}>
                        <span className="jobs-meta">
                          {new Intl.DateTimeFormat('fa-IR', {dateStyle: 'short', timeStyle: 'short'}).format(new Date(item.createdAt))}
                          {' · '}
                          <span dir="ltr">{item.width}×{item.height} {item.format}</span>
                        </span>
                        <span className="jobs-actions">
                          <button
                            type="button"
                            className="ocr"
                            disabled={busy || loadingData}
                            onClick={() => void openJob(item)}
                          >
                            بازکردن
                          </button>
                          <button
                            type="button"
                            className="ocr danger"
                            disabled={busy || loadingData}
                            onClick={() => void deleteJob(item)}
                            aria-label={`حذف کار ${new Intl.DateTimeFormat('fa-IR', {dateStyle: 'short', timeStyle: 'short'}).format(new Date(item.createdAt))}`}
                            title="حذف این کار و فایل‌هایش"
                          >
                            حذف
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}

          {/* ------------------------------------------------ مرحله ۲: ترجمه */}
          {step === 2 && (
            <>
              <h2 className="wizard-title">مرحله ۲: ترجمهٔ فارسی</h2>
              {ocrProgress && <ProgressBar progress={ocrProgress} onCancel={() => void cancelProcessing()} cancelPending={cancelPending} />}
              {!source ? (
                <p className="wizard-help">برای این کار هنوز متنی تشخیص داده نشده است؛ ابتدا OCR را اجرا کنید.</p>
              ) : (
                <>
                  {/* اعلام و تنظیم رفتار متن تبلیغاتی؛ همراه شماره‌گذاری انجام می‌شود */}
                  <div className="promo-setting" role="group" aria-label="رفتار متن تبلیغاتی">
                    <div className="promo-setting-header">
                      <div className="promo-setting-info">
                        <span className="promo-setting-title">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{display: 'inline-block', verticalAlign: 'text-bottom', marginInlineEnd: '6px'}}>
                            <path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/>
                            <path d="M7 7h.01"/>
                          </svg>
                          مدیریت واترمارک و متن‌های تبلیغاتی
                        </span>
                      </div>
                      <div className="promo-options">
                        <button
                          type="button"
                          className={promoAction === 'remove' ? 'is-active' : ''}
                          aria-pressed={promoAction === 'remove'}
                          onClick={() => void choosePromo('remove')}
                        >
                          حذف کامل
                        </button>
                        <button
                          type="button"
                          className={promoAction === 'replace' ? 'is-active' : ''}
                          aria-pressed={promoAction === 'replace'}
                          onClick={() => void choosePromo('replace')}
                        >
                          جایگزینی با {PROMO_SITE}
                        </button>
                      </div>
                    </div>
                    <details className="promo-details">
                      <summary>توضیحات</summary>
                      <p className="promo-setting-desc">
                        اگر در تصویر آدرس سایت قبلی، نام تیم اسکنر یا واترمارک باشد:
                      </p>
                      <div className="promo-hint">
                        {promoAction === 'remove' ? (
                          <span>
                            <strong>حالت فعال:</strong> واترمارک‌ها و آدرس‌های سایت قبلی از متن شماره‌گذاری‌شده حذف می‌شوند.
                          </span>
                        ) : (
                          <span>
                            <strong>حالت فعال:</strong> به‌جای متن‌های تبلیغاتی شناسایی‌شده، آدرس <code>{PROMO_SITE}</code> قرار می‌گیرد تا به‌عنوان واترمارک شما در تصویر درج شود.
                          </span>
                        )}
                      </div>
                    </details>
                  </div>
                  {/* فیلتر متن‌های مایل و کج (جلوه‌های صوتی) */}
                  <div className="promo-setting" role="group" aria-label="فیلتر متن‌های مایل و کج">
                    <div className="promo-setting-header">
                      <div className="promo-setting-info">
                        <span className="promo-setting-title">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{display: 'inline-block', verticalAlign: 'text-bottom', marginInlineEnd: '6px'}}>
                            <circle cx="12" cy="12" r="10"/>
                            <path d="m4.93 4.93 14.14 14.14"/>
                          </svg>
                          فیلتر جلوه‌های صوتی مایل (کج)
                        </span>
                      </div>
                      <div className="promo-options">
                        <button
                          type="button"
                          className={filterSlanted ? 'is-active' : ''}
                          aria-pressed={filterSlanted}
                          onClick={() => void chooseFilterSlanted(true)}
                        >
                          حذف متن‌های کج
                        </button>
                        <button
                          type="button"
                          className={!filterSlanted ? 'is-active' : ''}
                          aria-pressed={!filterSlanted}
                          onClick={() => void chooseFilterSlanted(false)}
                        >
                          شناسایی همه
                        </button>
                      </div>
                    </div>
                    <details className="promo-details">
                      <summary>توضیحات</summary>
                      <p className="promo-setting-desc">
                        متون با زاویهٔ مایل (صداهای بلعیدن، عطسه، سرفه و افکت‌ها):
                      </p>
                      <div className="promo-hint">
                        {filterSlanted ? (
                          <span>
                            <strong>حالت فعال:</strong> کادرهایی که با زاویهٔ مایل نوشته شده‌اند (مثل جلوه‌های صوتی و صداهای پس‌زمینه) نادیده گرفته می‌شوند و در تصویر و فهرست ترجمه لحاظ نمی‌شوند.
                          </span>
                        ) : (
                          <span>
                            <strong>حالت غیرفعال:</strong> تمام کادرها حتی با زاویهٔ مایل تشخیص داده شده و شماره‌گذاری می‌شوند.
                          </span>
                        )}
                      </div>
                    </details>
                  </div>

                  {job && ocrVersion > 0 && (
                    <ImagePreview
                      jobId={job.jobId}
                      kind="ocr"
                      version={ocrVersion}
                      aspect={job.height / job.width}
                      pageWidth={job.width}
                      pageHeight={job.height}
                      editableRegions
                      alt="پیش‌نمایش کادرها و شمارهٔ خطوط تشخیص‌داده‌شده"
                      scroll
                      downloadName={`t4-${job.jobId}-ocr.png`}
                    />
                  )}
                  <div className="copy-row">
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy || loadingData || source.items.length === 0}
                      onClick={() => void copySource(false)}
                    >
                      {copied === 'text' ? 'کپی شد ✓' : 'کپی متن'}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy || loadingData || source.items.length === 0}
                      onClick={() => void copySource(true)}
                      title="متن همراه دستور ترجمه برای مدل‌های زبانی"
                    >
                      {copied === 'prompt' ? 'کپی شد ✓' : 'کپی با پرامپت'}
                    </button>
                  </div>
                  {source.items.length > 0 ? (
                    <>
                      <div className="text-field">
                        <div className="text-field-head">
                          <label className="text-field-title" htmlFor="manual-translation">ترجمهٔ فارسی</label>
                          <span className="text-field-meta">{translationMeta}</span>
                        </div>
                        <textarea
                          id="manual-translation"
                          className="text-box translation-input"
                          dir="rtl"
                          rows={9}
                          placeholder="[1] ترجمهٔ فارسی"
                          value={translation}
                          onChange={e => setTranslation(e.target.value)}
                          disabled={busy || loadingData}
                        />
                      </div>
                      {warnings && <p className="wizard-note">{warnings}</p>}

                      <div className="text-field">
                        <div className="text-field-head">
                          <label className="text-field-title" htmlFor="numbered-source">متن انگلیسی</label>
                          <span className="text-field-meta">
                            {source.items.length.toLocaleString('fa-IR')} بالن · فقط خواندنی
                          </span>
                        </div>
                        <textarea
                          id="numbered-source"
                          className="text-box source"
                          readOnly
                          dir="ltr"
                          rows={9}
                          spellCheck={false}
                          value={numberedSource}
                        />
                      </div>

                      <div className="wizard-nav">
                        <button type="button" className="ghost" onClick={() => goToStep(1)}>مرحلهٔ قبل</button>
                        <button type="button" className="ocr" disabled={busy || loadingData || !translation.trim()} onClick={() => void saveTranslation()}>
                          ذخیرهٔ ترجمه و ادامه
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="text-field">
                        <div className="text-field-head">
                          <label className="text-field-title" htmlFor="numbered-source">متن انگلیسی</label>
                          <span className="text-field-meta">۰ بالن · فقط خواندنی</span>
                        </div>
                        <textarea
                          id="numbered-source"
                          className="text-box source"
                          readOnly
                          dir="ltr"
                          rows={9}
                          spellCheck={false}
                          value={numberedSource}
                        />
                      </div>
                      <p className="wizard-note">متنی شناسایی نشد.</p>
                      <div className="wizard-nav">
                        <button type="button" className="ghost" onClick={() => goToStep(1)}>مرحلهٔ قبل</button>
                      </div>
                    </>
                  )}
                </>
              )}
            </>
          )}

          {/* ------------------------------------------------ مرحله ۳: پاک‌سازی */}
          {step === 3 && (
            <>
              <h2 className="wizard-title">مرحله ۳: پاک‌سازی متن اصلی</h2>
              {ocrProgress && (ocrProgress.stage.startsWith('clean_') || ocrProgress.stage.startsWith('render_')) && <ProgressBar progress={ocrProgress} onCancel={() => void cancelProcessing()} cancelPending={cancelPending} />}
              {!job ? (
                <p className="wizard-help">کاری باز نیست.</p>
              ) : !hasSaved ? (
                <p className="wizard-help">اول ترجمه را در مرحلهٔ ۲ ذخیره کنید.</p>
              ) : !(ocrProgress && (ocrProgress.stage.startsWith('clean_') || ocrProgress.stage.startsWith('render_'))) && (
                <>
                  <div className="wizard-nav start">
                    {cleanVersion === 0 ? (
                      <button type="button" className="ocr" disabled={busy || loadingData} onClick={() => void cleanImage()}>
                        اجرای پاک‌سازی
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="ocr"
                          disabled={busy || areasBusy || loadingData || translatedAreas.length === 0}
                          title="روی همین تصویرِ پاک‌شده دوباره اجرا می‌شود؛ جایگزین نتیجهٔ فعلی نمی‌شود"
                          onClick={() => void recleanAreas(translatedAreas.map(area => area.number))}
                        >
                          پاک‌سازی مجدد کل صفحه
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy || loadingData}
                          onClick={() => setCleanModalOpen(true)}
                        >
                          بزرگ‌نمایی تصویر
                        </button>
                      </>
                    )}
                  </div>

                  {cleanVersion > 0 && (
                    <CleanCanvas
                      jobId={job.jobId}
                      version={cleanVersion}
                      pageWidth={job.width}
                      pageHeight={job.height}
                      areas={translatedAreas}
                      disabled={busy || areasBusy || loadingData}
                      onReclean={(numbers, adjust) => void recleanAreas(numbers, adjust)}
                      onBoxSaved={updateCleanAreaBox}
                      isOpen={cleanModalOpen}
                      onClose={() => setCleanModalOpen(false)}
                    />
                  )}

                  <div className="wizard-nav">
                    <button type="button" className="ghost" onClick={() => goToStep(2)}>مرحلهٔ قبل (ترجمه)</button>
                    <button type="button" className="ocr" disabled={busy || loadingData} onClick={() => void continueFromClean()}>
                      {cleanVersion === 0 ? 'ادامه (پاک‌سازی و درج ترجمه)' : 'ادامه و درج ترجمه'}
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {/* ------------------------------------------------ مرحله ۴: درج ترجمه */}
          {step === 4 && (
            <>
              <h2 className="wizard-title">مرحله ۴: درج ترجمه روی تصویر</h2>
              {ocrProgress?.stage.startsWith('render_') && <ProgressBar progress={ocrProgress} onCancel={() => void cancelProcessing()} cancelPending={cancelPending} />}
              {!job ? (
                <p className="wizard-help">کاری باز نیست.</p>
              ) : (
                <>
                  {layoutDoc && Array.isArray(layoutDoc.blocks) && layoutDoc.blocks.length > 0 ? (
                    <>
                      <TextLayoutEditor
                        imageUrl={`/api/jobs/${job.jobId}/clean?v=${cleanVersion}`}
                        width={layoutDoc.width || job.width}
                        height={layoutDoc.height || job.height}
                        blocks={layoutDoc.blocks}
                        fonts={layoutDoc.fonts}
                        value={layoutDoc.layout}
                        onCommit={next => void commitLayout(next)}
                        disabled={layoutBusy || busy || loadingData}
                      />
                      <div className="wizard-nav start">
                        <button type="button" className="ghost" onClick={() => setLayoutModal(true)}>
                          ویرایش در نمایش بزرگ
                        </button>
                      </div>
                    </>
                  ) : (
                    <p className="wizard-note">
                      {cleanVersion === 0
                        ? 'برای ویرایش جای متن‌ها، ابتدا پاک‌سازی را اجرا کنید.'
                        : layoutBusy ? 'در حال آماده‌سازی چیدمان…' : 'چیدمان متن‌ها در دسترس نیست.'}
                    </p>
                  )}

                  {cleanVersion > 0 && translatedAreas.length > 0 && (
                    <details className="clean-under">
                      <summary>پاک‌سازی مجدد زیر متن‌ها (اگر هنوز متن اصلی دیده می‌شود)</summary>
                      <p className="wizard-help">
                        روی بخشی که متن اصلی در آن مانده کلیک کنید و «پاک‌سازی مجدد این ناحیه» را بزنید. پس از آن
                        ترجمه را دوباره درج کنید.
                      </p>
                      <CleanCanvas
                        jobId={job.jobId}
                        version={cleanVersion}
                        pageWidth={job.width}
                        pageHeight={job.height}
                        areas={translatedAreas}
                        disabled={busy || areasBusy || loadingData}
                        onReclean={(numbers, adjust) => void recleanAreas(numbers, adjust)}
                        onBoxSaved={updateCleanAreaBox}
                      />
                      <div className="wizard-nav start">
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy || areasBusy || loadingData}
                          title="روی همین تصویرِ پاک‌شده دوباره اجرا می‌شود؛ جایگزین نتیجهٔ فعلی نمی‌شود"
                          onClick={() => void recleanAreas(translatedAreas.map(area => area.number))}
                        >
                          پاک‌سازی مجدد کل صفحه
                        </button>
                      </div>
                    </details>
                  )}

                  {fontsDoc && fontsDoc.types.length > 0 && (
                    <details className="clean-under font-types-details">
                      <summary>فونت هر نوع بالن</summary>
                      <ul className="font-types">
                        {fontsDoc.types.map(item => {
                          // نام و نمونهٔ متن با خودِ فونتِ همین دسته کشیده می‌شوند.
                          const face = item.resolvedId ? {fontFamily: fontCssFamily(item.resolvedId)} : undefined;
                          return (
                            <li key={item.kind} className={`font-type${item.fallback ? ' is-fallback' : ''}`}>
                              <span className="font-type-kind">{item.label}</span>
                              <span className="font-type-name" style={face}>
                                {fontTypeName(item)}
                                {item.fallback && <span className="font-type-tag">جانشین</span>}
                              </span>
                              <span className="font-type-sample" style={face} dir="rtl">
                                نمونهٔ متن فارسی
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  )}
                  <div className="wizard-nav start">
                    <button type="button" className="ocr" disabled={busy || loadingData || cleanVersion === 0} onClick={() => void renderImage()}>
                      {renderVersion > 0 ? 'درج دوبارهٔ ترجمه' : 'درج ترجمه روی تصویر'}
                    </button>
                  </div>

                  <div className="wizard-nav">
                    <button type="button" className="ghost" onClick={() => goToStep(3)}>مرحلهٔ قبل (پاک‌سازی)</button>
                    <button type="button" className="ocr" disabled={renderVersion === 0 || busy || loadingData} onClick={() => goToStep(5)}>
                      ادامه به مقایسه
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {/* ------------------------------------------------ مرحله ۵: مقایسهٔ ورودی و خروجی */}
          {step === 5 && (
            <>
              <h2 className="wizard-title">مرحله ۵: مقایسهٔ ورودی و خروجی</h2>
              {!job ? (
                <p className="wizard-help">کاری باز نیست.</p>
              ) : (
                <>
                  {ocrProgress?.stage.startsWith('render_') && <ProgressBar progress={ocrProgress} onCancel={() => void cancelProcessing()} cancelPending={cancelPending} />}

                  <CompareSlider
                    jobId={job.jobId}
                    width={job.width}
                    height={job.height}
                    format={job.format}
                    sourceVersion={sourceVersion}
                    renderVersion={renderVersion}
                    cleanVersion={cleanVersion}
                  />

                  <div className="wizard-nav">
                    <button type="button" className="ocr" disabled={busy || loadingData || webpBusy}
                      onClick={() => void downloadWebp()}>
                      {webpBusy ? 'در حال ساخت WebP…' : 'دانلود WebP'}
                    </button>
                    <button type="button" className="ghost" onClick={() => goToStep(4)}>مرحلهٔ قبل (درج)</button>
                    <button type="button" className="ghost" onClick={resetApp}>کار جدید</button>
                  </div>
                </>
              )}
            </>
          )}
        </section>
        </section>
      </div>

      {layoutModal && job && layoutDoc && (
        <Overlay label="ویرایش بزرگ چیدمان متن‌ها" onBackdropClick={() => setLayoutModal(false)}>
          <div className="modal-bar">
            <span className="grow">ویرایش چیدمان متن‌ها (Esc برای بستن)</span>
            <span className="modal-actions">
              <button type="button" onClick={() => setLayoutModal(false)}>بستن ✕</button>
            </span>
          </div>
          <div className="layout-modal-body">
            <TextLayoutEditor
              tall
              imageUrl={`/api/jobs/${job.jobId}/clean?v=${cleanVersion}`}
              width={layoutDoc.width || job.width}
              height={layoutDoc.height || job.height}
              blocks={layoutDoc.blocks}
              fonts={layoutDoc.fonts}
              value={layoutDoc.layout}
              onCommit={next => void commitLayout(next)}
              disabled={layoutBusy || busy || loadingData}
            />
          </div>
        </Overlay>
      )}

      {dialog && <Dialog request={dialog} onClose={closeDialog} />}

    </main>
  );
}
