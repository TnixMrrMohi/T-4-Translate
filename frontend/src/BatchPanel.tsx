import React, {useCallback, useEffect, useRef, useState} from 'react';
import {saveJobTranslation, TranslationSaveError} from './translationFlow';
import {ChapterPage} from './ChapterPage';
import {MultiChapterQueueModal} from './MultiChapterQueueModal';
import {ChapterCreateModal} from './ChapterCreateModal';
import {FontSelect} from './FontSelect';
import {ManualCleanOverlay, SelectionInfo} from './ManualCleanOverlay';
import {OcrBoxEditor} from './OcrBoxEditor';
import {Overlay} from './Overlay';
import {copyToClipboard} from './clipboard';
import {chapterLabel} from './chapterLabel';
import {
  DEFAULT_TRANSLATION_PROMPT,
  getStoredPromptTemplate,
  saveStoredPromptTemplate,
  resetStoredPromptTemplate,
} from './promptTemplate';
import {
  findPageLineOffsets,
  findNearestLineForPage,
  getTextareaLineScrollTop,
  findActivePageFromTextScroll,
  findActivePageFromImageScroll,
} from './scrollSync';

const WEBP_QUALITY = 90;
const HEADER = /^\\*===\s*([0-9۰-۹٠-٩]+)(?:\s*\|\s*.+?)?\s*===\s*$/;

export function toEnglishDigits(text: string): string {
  return text
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

/** تکه‌ای از خروجی یک کار که بخشی از فایل نهایی است. */
export type BatchPiece = {jobId: string; top: number; bottom: number};

/** یک تصویر اصلی؛ فایل نهایی‌اش از چند تکه (از کارهای مختلف) زیر هم ساخته می‌شود. */
export type BatchFile = {name: string; pieces: BatchPiece[]; order?: number};

/** فایلی که خواندنش شکست خورد (مثلاً حافظهٔ کم)؛ برای «تلاش دوباره» نگه داشته می‌شود. */
type FailedFile = {file: File; order: number; error: string};

export type FilterWordItem = {
  id: string;
  word: string;
  enabled: boolean;
};

export const FILTER_WORDS_KEY = 't4-custom-filter-words';

export type BatchPage = {
  page: number;
  name: string;
  jobId: string;
  height?: number;
  /** صفحه‌ای که متنی برای ترجمه ندارد؛ بدون پردازش و با تصویر اصلی در خروجی می‌آید. */
  noText?: boolean;
  /** آیا پاک‌سازی یا ترمیم دستی روی این صفحه انجام شده است؟ */
  manualCleaned?: boolean;
  revision: string;
  text: string;
  sourceItems?: Array<{number: number; text: string; tone?: string}>;
  state: 'extracted' | 'running' | 'done' | 'failed';
  error?: string;
};

export type PromoAction = 'replace' | 'remove';
export const PROMO_KEY = 't4-promo';
export const SLANTED_KEY = 't4-filter-slanted';
export const PROMO_SITE = 'moonb.ir';
export const PROMO_RULES: Record<PromoAction, string> = {
  replace: `- الزامی و حیاتی (واترمارک و آدرس سایت): اگر شماره‌ای متن تبلیغاتی، واترمارک، آدرس سایت (مانند vortexscans.com، asurascans و غیره) یا نام تیم اسکن/ترجمه بود، یا لحن آن «متن تبلیغاتی» ذکر شده بود، به هیچ عنوان آن شماره را حذف نکن! حتماً شماره را حفظ کن و به‌جای ترجمه فقط «${PROMO_SITE}» بنویس (مثال: «[1] ${PROMO_SITE}»). به یاد داشته باش که عدم درج این خطوط باعث برهم خوردن شماره‌گذاری می‌شود.`,
  remove: '- اگر شماره‌ای متن تبلیغاتی بود (واترمارک، آدرس سایت، نام مترجم/اسکنر، تبلیغ کانال یا شبکهٔ اجتماعی)، آن شماره را کاملاً حذف کن و در پاسخ نیاور.',
};

/** متن همهٔ صفحه‌ها با تیتر هر صفحه؛ همین قالب برای ترجمه برگردانده می‌شود. */
export const isPlainPage = (page: BatchPage) => Boolean(!page.manualCleaned && (page.noText || !(page.text || '').trim()));

export function buildBatchText(pages: BatchPage[]): string {
  // صفحه‌های بدون متن در فهرست ترجمه نمی‌آیند (چیزی برای ترجمه ندارند).
  return pages.filter(p => !isPlainPage(p)).map(p => `=== ${String(p.page).padStart(3, '0')} | ${p.name} ===\n${p.text}\n`).join('\n');
}

/** متن ترجمه‌شده را بر اساس تیتر صفحه‌ها (=== 001 | name ===) تکه می‌کند. */
/** ترجمهٔ یک صفحه را با نسخهٔ منبعش می‌فرستد؛ در صورت ۴۰۹ خطا را به بالاتر پرتاب می‌کند. */
async function savePageTranslation(page: BatchPage, text: string, promo: string): Promise<any> {
  return await saveJobTranslation({
    jobId: page.jobId,
    sourceRevision: page.revision,
    text,
    promo,
  });
}

/** صفحه‌هایی که کادرشان عوض نشده: ترجمهشان ذخیره می‌شود ولی پاک‌سازی/درج نمی‌شوند. */
export function skippedTranslationPages(pages: BatchPage[], targetIds?: string[]): BatchPage[] {
  if (!targetIds) return [];
  return pages.filter(page => !targetIds.includes(page.jobId) && !isPlainPage(page));
}

/** ذخیرهٔ ترجمهٔ صفحه‌های بیرون از اجرای هدفمند؛ وگرنه متنشان بی‌صدا از دست می‌رود. */
export async function saveSkippedTranslations(
  pages: BatchPage[], targetIds: string[] | undefined, texts: Map<number, string>, promo: string,
): Promise<number> {
  let saved = 0;
  for (const page of skippedTranslationPages(pages, targetIds)) {
    const text = texts.get(page.page);
    if (!text || !text.trim()) continue;
    try {
      await savePageTranslation(page, text, promo);
      saved += 1;
    } catch {
      // صفحهٔ بیرون از هدف نباید اجرای هدفمند را متوقف کند.
    }
  }
  return saved;
}

export function splitBatchText(text: string): Map<number, string> {
  const result = new Map<number, string[]>();
  let current: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = HEADER.exec(line.trim());
    if (match) {
      current = Number(toEnglishDigits(match[1]));
      result.set(current, []);
    } else if (current !== null) {
      result.get(current)!.push(line);
    }
  }
  if (result.size === 0 && text.trim()) {
    result.set(1, [text.trim()]);
  }
  return new Map([...result].map(([page, lines]) => [page, lines.join('\n').trim()]));
}

async function detail(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();
    if (typeof body?.detail === 'string') return body.detail;
  } catch {
    // پاسخ JSON نبود.
  }
  return fallback;
}

class HttpError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function call(path: string, init: RequestInit | undefined, what: string): Promise<Response> {
  const response = await fetch(path, init);
  if (!response.ok) throw new HttpError(`${what}: ${await detail(response, 'ناموفق بود')}`, response.status);
  return response;
}

/** نام و کدِ یکتای هر مرحلهٔ پردازش دسته‌ای؛ همین نام‌ها در نوار وضعیت و راهنما دیده می‌شوند. */
export const STAGES = {
  upload: ['A1', 'دریافت فایل'],
  slice: ['A2', 'برش صفحهٔ بلند'],
  ocr: ['A3', 'خواندن متن (OCR)'],
  seamCheck: ['A4', 'بررسی متنِ روی مرز'],
  seamBuild: ['A5', 'ساخت نوار مرزی'],
  seamOcr: ['A6', 'خواندن متن نوار مرزی'],
  save: ['B1', 'ثبت ترجمه'],
  clean: ['B2', 'پاک‌سازی متن اصلی'],
  render: ['B3', 'درج متن فارسی'],
  zip: ['C1', 'ساخت ZIP خروجی'],
  wait: ['R1', 'صبر برای آزاد شدن حافظه'],
} as const;

export function stage(key: keyof typeof STAGES, detail = ''): string {
  const [code, title] = STAGES[key];
  return `«${code}» ${title}${detail ? ` — ${detail}` : ''}`;
}

const MEMORY_ATTEMPTS = 4;
const MEMORY_WAITS = [10, 25, 45];   // ثانیه، پیش از تلاش دوم تا چهارم

const isMemoryError = (error: unknown) => {
  const status = (error as {status?: number} | null)?.status;
  const message = error instanceof Error ? error.message : '';
  return status === 507 || status === 503 || /حافظه/.test(message);
};

/** خطای کمبود حافظه را تا چند بار با صبر کردن دوباره می‌زند؛ خطاهای دیگر همان لحظه بالا می‌روند. */
export async function withMemoryRetry<T>(
  task: () => Promise<T>,
  onWait: (seconds: number, attempt: number) => void,
  stopped: () => boolean = () => false,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => window.setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (!isMemoryError(error) || attempt >= MEMORY_ATTEMPTS - 1 || stopped()) throw error;
      const wait = MEMORY_WAITS[Math.min(attempt, MEMORY_WAITS.length - 1)];
      for (let left = wait; left > 0; left -= 1) {
        onWait(left, attempt);
        await sleep(1000);
      }
    }
  }
}

function downloadUrl(url: string, name: string) {
  // دانلود از آدرس خودِ سرور: در پنجرهٔ دسکتاپ (WebView2) دانلود blob به فایل
  // تبدیل نمی‌شد و ZIP فصل بزرگ هم کل حافظهٔ رابط را می‌گرفت.
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}


function hasDirectoryEntry(dataTransfer: DataTransfer): boolean {
  const items = dataTransfer.items;
  if (!items || items.length === 0) return false;
  for (let i = 0; i < items.length; i++) {
    try {
      const entry = (items[i] as any).webkitGetAsEntry?.();
      if (entry?.isDirectory) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const entries: any[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const item = items[i] as any;
        if (typeof item.webkitGetAsEntry === 'function') {
          const entry = item.webkitGetAsEntry();
          if (entry) entries.push(entry);
        }
      } catch {
        // ignore
      }
    }
    if (entries.length > 0) {
      const readEntry = async (entry: any): Promise<File[]> => {
        if (entry.isFile) {
          return new Promise<File[]>(resolve => {
            entry.file((file: File) => resolve([file]), () => resolve([]));
          });
        }
        if (entry.isDirectory) {
          const reader = entry.createReader();
          const allEntries: any[] = [];
          const readBatch = async (): Promise<any[]> => {
            return new Promise(resolve => {
              reader.readEntries((batch: any[]) => resolve(batch), () => resolve([]));
            });
          };
          let batch: any[];
          do {
            batch = await readBatch();
            allEntries.push(...batch);
          } while (batch.length > 0);
          const subFiles = await Promise.all(allEntries.map(readEntry));
          return subFiles.flat();
        }
        return [];
      };
      const files = (await Promise.all(entries.map(readEntry))).flat();
      if (files.length > 0) return files;
    }
  }
  return Array.from(dataTransfer.files ?? []);
}

/** توضیح اضافهٔ پرامپت برای حالت چندصفحه‌ای. */
export const BATCH_PROMPT_NOTE = [
  '',
  'نکتهٔ مهم دربارهٔ این متن: چند صفحه پشت سر هم آمده است و هر صفحه با یک تیتر مثل «=== 001 | نام ===» شروع می‌شود.',
  '- تیتر هر صفحه را عیناً و بدون تغییر در پاسخ بیاور و ترجمهٔ همان صفحه را زیر خودش بنویس؛ ترتیب صفحه‌ها را عوض نکن.',
  '- شماره‌گذاری هر صفحه از ۱ شروع می‌شود و مستقل از صفحهٔ دیگر است.',
  '- لحن هر بالن کنار شمارهٔ خودش آمده؛ برای هر بالن جداگانه همان لحن را رعایت کن.',
].join('\n');

const STORE_KEY = 't4-batch-v2';

export {chapterLabel};

export const ALL_PROJECT_STEPS = [
  {stepNum: 1, title: 'انتخاب پروژه', prepStep: 1},
  {stepNum: 2, title: 'افزودن یا دانلود چپتر', prepStep: 2},
  {stepNum: 3, title: 'انتخاب چپتر', prepStep: 3},
  {stepNum: 4, title: 'استخراج متن', prepStep: 4, batchStep: 1},
  {stepNum: 5, title: 'ترجمهٔ فارسی', prepStep: 4, batchStep: 2},
  {stepNum: 6, title: 'پاک‌سازی', prepStep: 4, batchStep: 3},
  {stepNum: 7, title: 'درج ترجمه', prepStep: 4, batchStep: 4},
];

export function BatchProgressBar({
  progress,
  detail,
  onCancel,
  cancelPending,
  ariaLabel = 'پیشرفت استخراج متن',
}: {
  progress: {fraction: number; label: string};
  detail?: string;
  onCancel?: () => void;
  cancelPending?: boolean;
  ariaLabel?: string;
}) {
  const percent = Math.max(0, Math.min(100, Math.round(progress.fraction * 100)));
  return (
    <div className="progress-panel" data-stage="batch">
      <div className="progress-head">
        <span className="progress-label">{progress.label}</span>
        <span className="progress-percent" dir="ltr">{percent.toLocaleString('fa-IR')}٪</span>
      </div>
      <div
        className="progress-track"
        role="progressbar"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${percent} درصد — ${progress.label}`}
      >
        <div className="progress-fill" style={{width: `${percent}%`}} />
      </div>
      {onCancel && (
        <button
          type="button"
          className="ghost"
          disabled={cancelPending}
          onClick={onCancel}
        >
          {cancelPending ? 'در حال لغو…' : 'لغو پردازش'}
        </button>
      )}
    </div>
  );
}

const ZOOM_LADDER: number[] = [0.2, 0.3, 0.4, 0.5, 1.0, 1.5, 2.0];
const FIRST_ZOOM = ZOOM_LADDER[0];
const LAST_ZOOM = ZOOM_LADDER[ZOOM_LADDER.length - 1];

function BatchOcrModal({
  open,
  onClose,
  pages,
  chapterVersion,
  kind = 'ocr',
  fontsList = [],
  onPageCleaned,
  onCleanDone,
  onGeometryDirty,
  onImagesRefresh,
}: {
  open: boolean;
  onClose: () => void;
  pages: BatchPage[];
  chapterVersion: number;
  kind?: 'ocr' | 'clean' | 'render';
  fontsList?: Array<{id: string; name: string}>;
  onPageCleaned?: (jobId: string) => void;
  onCleanDone?: () => void;
  /** کادرهای یک صفحه دستی عوض شد (dirty) یا آن صفحه با کادر تازه بازسازی شد. */
  onGeometryDirty?: (jobId: string, dirty: boolean) => void;
  /** نسخهٔ نمایش تصویرها را عوض می‌کند تا تصویرهای همین مودال با کادر تازه خوانده شوند. */
  onImagesRefresh?: () => void;
}) {
  const [zoom, setZoom] = useState(0.4);
  const [fit, setFit] = useState(false);
  // ویرایش دستی کادرهای آبی (خط) و قرمز (بالن) روی تصویر بدون کادر.
  const [boxEditing, setBoxEditing] = useState(false);
  const [boxFinishing, setBoxFinishing] = useState(false);
  const [modalTool, setModalTool] = useState<'brush' | 'box' | 'patch' | 'text' | 'none'>('none');
  const [modalBrushSize, setModalBrushSize] = useState(35);
  const [modalSelection, setModalSelection] = useState<SelectionInfo | null>(null);
  const [modalClearSignal, setModalClearSignal] = useState(0);
  const [pendingModalOps, setPendingModalOps] = useState(0);
  const [modalStatus, setModalStatus] = useState('');
  const [modalCustomText, setModalCustomText] = useState('');
  const [modalCustomFontId, setModalCustomFontId] = useState('');
  const [modalCustomFontSize, setModalCustomFontSize] = useState(24);
  const [modalCustomColor, setModalCustomColor] = useState('#141414');
  const [modalCustomStroke, setModalCustomStroke] = useState(true);
  const [modalCustomAlign, setModalCustomAlign] = useState<'center' | 'right' | 'left'>('center');
  const closeRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setZoom(0.4);
      setFit(false);
      setBoxEditing(false);
      setModalTool('none');
      setModalSelection(null);
      setModalClearSignal(c => c + 1);
      setModalStatus('');
    }
  }, [open]);

  // توابع «ذخیرهٔ فوری» هر ویرایشگر کادر؛ بستن مودال تا پایان نوشتن همه صبر می‌کند.
  const flushes = useRef(new Set<() => Promise<void>>());
  const registerFlush = useCallback((flush: () => Promise<void>) => {
    flushes.current.add(flush);
    return () => {flushes.current.delete(flush);};
  }, []);

  const handleModalClose = () => {
    setModalSelection(null);
    setModalClearSignal(c => c + 1);
    setModalTool('none');
    // کادرهای ذخیره‌نشده پیش از بستن نوشته می‌شوند تا تصویرهای مرحله قطعاً با کادر
    // تازه و نسخهٔ تازه خوانده شوند (بدون تکیه بر تأخیر زمانی).
    const pending = [...flushes.current].map(flush => flush());
    flushes.current.clear();
    if (!pending.length) {
      onClose();
      return;
    }
    setModalStatus('در حال ذخیرهٔ کادرها…');
    void Promise.allSettled(pending).then(() => {
      setModalStatus('');
      onClose();
    });
  };

  /** پایان ویرایش کادرها: اول کادرهای ذخیره‌نشده نوشته می‌شوند، بعد ویرایشگر بسته و
   * تصویرهای همین مودال با نسخهٔ تازه خوانده می‌شوند؛ وگرنه پیش‌نمایشِ کش‌شدهٔ قبلی
   * تا بسته‌شدن مودال دیده می‌شد و کاربر باید همین مسیر را تکرار می‌کرد. */
  const handleBoxEditingToggle = () => {
    if (!boxEditing) {
      setBoxEditing(true);
      return;
    }
    const pending = [...flushes.current].map(flush => flush());
    if (!pending.length) {
      setBoxEditing(false);
      onImagesRefresh?.();
      return;
    }
    setBoxFinishing(true);
    setModalStatus('در حال ذخیرهٔ کادرها…');
    void Promise.allSettled(pending).then(() => {
      setBoxFinishing(false);
      setModalStatus('');
      setBoxEditing(false);
      onImagesRefresh?.();
    });
  };

  const handleModalApplyText = async () => {
    const selection = modalSelection;
    if (!selection?.box) return;
    if (!modalCustomText.trim()) {
      setModalStatus('لطفاً ابتدا متن فارسی را بنویسید.');
      return;
    }
    const targetJobId = selection.jobId;
    const textValue = modalCustomText.trim();
    const fontId = modalCustomFontId || undefined;
    const fontSize = modalCustomFontSize || undefined;
    const color = modalCustomColor;
    const strokeColor = modalCustomStroke ? (modalCustomColor === '#ffffff' ? '#000000' : '#ffffff') : undefined;
    const strokeWidth = modalCustomStroke ? 2 : 0;
    const align = modalCustomAlign;

    setModalSelection(null);
    setModalClearSignal(c => c + 1);
    setPendingModalOps(c => c + 1);
    try {
      const res = await fetch(`/api/jobs/${targetJobId}/manual-text`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          text: textValue,
          box: selection.box,
          view_size: selection.viewSize,
          font_id: fontId,
          font_size: fontSize,
          color,
          stroke_color: strokeColor,
          stroke_width: strokeWidth,
          align,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'خطا در درج متن');
      }

      setModalStatus('متن با موفقیت روی تصویر درج شد.');
      setTimeout(() => setModalStatus(''), 2500);
      if (kind === 'render') {
        try {
          await fetch(`/api/jobs/${targetJobId}/render`, {method: 'POST'});
        } catch {}
      }
      if (onPageCleaned) onPageCleaned(targetJobId);
      if (onCleanDone) onCleanDone();
    } catch (err) {
      setModalStatus(err instanceof Error ? err.message : 'خطا در درج متن');
    } finally {
      setPendingModalOps(c => Math.max(0, c - 1));
    }
  };

  const handleModalExecuteClean = async () => {
    const selection = modalSelection;
    if (!selection) return;
    if (selection.tool === 'text') {
      await handleModalApplyText();
      return;
    }
    const targetJobId = selection.jobId;
    const body: {
      mask_base64?: string;
      boxes?: number[][];
      patch?: {target_box: number[]; source_box: number[]};
      view_size?: number[];
    } = {
      view_size: selection.viewSize,
    };
    if (selection.tool === 'patch' && selection.patch) {
      body.patch = selection.patch;
    } else if (selection.tool === 'box' && selection.box) {
      body.boxes = [selection.box];
    } else if (selection.maskBase64) {
      body.mask_base64 = selection.maskBase64;
    }

    setModalSelection(null);
    setModalClearSignal(c => c + 1);
    setPendingModalOps(c => c + 1);
    try {
      const res = await fetch(`/api/jobs/${targetJobId}/manual-clean`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'خطا در پاک‌سازی دستی');
      }

      setModalStatus('ناحیه با موفقیت پاک‌سازی شد.');
      setTimeout(() => setModalStatus(''), 2500);
      if (kind === 'render') {
        try {
          await fetch(`/api/jobs/${targetJobId}/render`, {method: 'POST'});
        } catch {}
      }
      if (onPageCleaned) onPageCleaned(targetJobId);
      if (onCleanDone) onCleanDone();
    } catch (err) {
      setModalStatus(err instanceof Error ? err.message : 'خطا در پاک‌سازی دستی');
    } finally {
      setPendingModalOps(c => Math.max(0, c - 1));
    }
  };

  const handleModalUndo = async () => {
    if (pendingModalOps > 0) return;
    const jId = modalSelection?.jobId || pages[0]?.jobId;
    if (!jId) return;

    setPendingModalOps(c => c + 1);
    setModalStatus('در حال بازگردانی…');
    try {
      const res = await fetch(`/api/jobs/${jId}/manual-clean/undo`, {
        method: 'POST',
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'تغییری برای بازگردانی وجود ندارد.');
      }

      setModalSelection(null);
      setModalClearSignal(c => c + 1);
      setModalStatus('تغییر قبلی با موفقیت بازگردانده شد.');
      setTimeout(() => setModalStatus(''), 2500);
      if (kind === 'render') {
        try {
          await fetch(`/api/jobs/${jId}/render`, {method: 'POST'});
        } catch {}
      }
      if (onCleanDone) onCleanDone();
    } catch (err) {
      setModalStatus(err instanceof Error ? err.message : 'خطا در بازگردانی');
    } finally {
      setPendingModalOps(c => Math.max(0, c - 1));
    }
  };

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => closeRef.current?.focus(), 50);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleModalClose();
      else if (event.key === '+' || event.key === '=') zoomIn();
      else if (event.key === '-') zoomOut();

    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, fit, zoom]);

  if (!open) return null;

  const zoomIn = () => {
    const next = ZOOM_LADDER.find(step => step > zoom + 1e-9);
    if (next !== undefined) setZoom(next);
  };
  const zoomOut = () => {
    const previous = [...ZOOM_LADDER].reverse().find(step => step < zoom - 1e-9);
    if (previous !== undefined) setZoom(previous);
  };

  const overlayLabel = kind === 'clean'
    ? 'پیش‌نمایش تصویرهای پاک‌شدهٔ فصل'
    : kind === 'render'
      ? 'پیش‌نمایش تصویرهای ترجمه‌شدهٔ فصل'
      : 'پیش‌نمایش پیوستهٔ کادرهای OCR فصل';

  const titleText = kind === 'clean'
    ? `پیش‌نمایش تصویرهای پاک‌شدهٔ فصل (${pages.length} تصویر) — متن اصلی پاک‌شده`
    : kind === 'render'
      ? `پیش‌نمایش تصویرهای ترجمه‌شدهٔ فصل (${pages.length} تصویر) — همراه با متن فارسی درج‌شده`
      : `پیش‌نمایش پیوستهٔ صفحات فصل (${pages.length} تصویر) — همراه کادر و شمارهٔ خطوط OCR`;

  return (
    <Overlay label={overlayLabel} onBackdropClick={handleModalClose}>
      <div className="modal-bar">
        <span className="grow">
          {titleText}
          <span style={{color: '#7d9294', fontSize: '12px', marginInlineStart: '8px'}}>(Esc برای بستن)</span>
        </span>
        <span className="modal-actions">
          {(kind === 'clean' || kind === 'render') && (
            <div className="manual-toolbar" style={{margin: '0 8px', padding: '2px 8px', display: 'inline-flex'}} role="toolbar" aria-label="ابزارهای ترمیم دستی در بزرگ‌نمایی">
              <span className="manual-toolbar-label">ترمیم دستی:</span>
              {!modalSelection && (
                <>
                  {(modalTool === 'none' || modalTool === 'brush') && (
                    <button
                      type="button"
                      className={`ghost small ${modalTool === 'brush' ? 'is-active' : ''}`}
                      onClick={() => {
                        setModalTool(modalTool === 'brush' ? 'none' : 'brush');
                        setModalSelection(null);
                        setModalClearSignal(c => c + 1);
                      }}
                      title="قلم‌موی موضعی"
                    >
                      🖌️ قلم‌مو
                    </button>
                  )}
                  {(modalTool === 'none' || modalTool === 'box') && (
                    <button
                      type="button"
                      className={`ghost small ${modalTool === 'box' ? 'is-active' : ''}`}
                      onClick={() => {
                        setModalTool(modalTool === 'box' ? 'none' : 'box');
                        setModalSelection(null);
                        setModalClearSignal(c => c + 1);
                      }}
                      title="کادر انتخابی"
                    >
                      🔲 کادر انتخابی
                    </button>
                  )}
                  {(modalTool === 'none' || modalTool === 'patch') && (
                    <button
                      type="button"
                      className={`ghost small ${modalTool === 'patch' ? 'is-active' : ''}`}
                      onClick={() => {
                        setModalTool(modalTool === 'patch' ? 'none' : 'patch');
                        setModalSelection(null);
                        setModalClearSignal(c => c + 1);
                      }}
                      title="الگوبرداری از یک کادر تمیز و الصاق روی واترمارک/متن"
                    >
                      🩹 وصله (الگوبرداری)
                    </button>
                  )}
                  {(modalTool === 'none' || modalTool === 'text') && (
                    <button
                      type="button"
                      className={`ghost small ${modalTool === 'text' ? 'is-active' : ''}`}
                      onClick={() => {
                        setModalTool(modalTool === 'text' ? 'none' : 'text');
                        setModalSelection(null);
                        setModalClearSignal(c => c + 1);
                      }}
                      title="درج دستی متن فارسی"
                    >
                      ✍️ درج متن
                    </button>
                  )}
                  {modalTool === 'brush' && (
                <label className="manual-brush-slider">
                  اندازه:
                  <input
                    type="range"
                    min="10"
                    max="100"
                    value={modalBrushSize}
                    onChange={e => setModalBrushSize(Number(e.target.value))}
                  />
                  <span>{modalBrushSize}px</span>
                </label>
              )}
              {modalTool === 'text' && (
                <div className="manual-text-panel" role="group" aria-label="تنظیمات درج متن" style={{display: 'inline-flex', alignItems: 'center', gap: '6px', margin: '0 4px'}}>
                  <input
                    type="text"
                    className="manual-text-input"
                    placeholder="متن فارسی..."
                    value={modalCustomText}
                    onChange={e => setModalCustomText(e.target.value)}
                    dir="rtl"
                    style={{width: '140px', padding: '3px 6px', fontSize: '12px'}}
                  />
                  <FontSelect
                    fonts={fontsList}
                    value={modalCustomFontId}
                    onChange={setModalCustomFontId}
                    autoLabel="پیش‌فرض"
                    ariaLabel="فونت متن درج‌شده"
                    className="manual-text-select"
                  />
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setModalCustomFontSize(s => Math.max(10, s - 2))}
                    style={{padding: '1px 5px', fontSize: '11px'}}
                  >−</button>
                  <span style={{fontSize: '11px', color: '#00ffcc'}}>{modalCustomFontSize}</span>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setModalCustomFontSize(s => Math.min(100, s + 2))}
                    style={{padding: '1px 5px', fontSize: '11px'}}
                  >+</button>
                  <button
                    type="button"
                    className={`ghost small${modalCustomAlign === 'right' ? ' is-active' : ''}`}
                    onClick={() => setModalCustomAlign(a => a === 'right' ? 'center' : 'right')}
                    title={modalCustomAlign === 'right' ? 'راست‌چین' : 'وسط‌چین'}
                    style={{padding: '1px 5px', fontSize: '11px'}}
                  >
                    {modalCustomAlign === 'right' ? '⯈ راست‌چین' : '☰ وسط‌چین'}
                  </button>
                </div>
              )}
                </>
              )}
              {modalSelection && (
                <div className="manual-action-pill">
                  <span style={{fontSize: '12px', color: '#00ffcc', fontWeight: 600}}>
                    {modalSelection.pageName || 'ناحیه انتخاب‌شده'}:
                  </span>
                  <button
                    type="button"
                    className="primary small"
                    onClick={handleModalExecuteClean}
                    style={{padding: '3px 10px', fontSize: '12px'}}
                  >
                    {modalSelection.tool === 'patch' ? '✨ اعمال وصله' : '✨ پاک‌سازی این بخش'}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      setModalSelection(null);
                      setModalClearSignal(c => c + 1);
                    }}
                    style={{padding: '3px 8px', fontSize: '12px'}}
                  >
                    ✕ لغو
                  </button>
                </div>
              )}
              {(pendingModalOps > 0 || modalStatus) && (
                <span style={{fontSize: '11px', color: '#00ffcc', marginInlineStart: '6px'}}>
                  {pendingModalOps > 0 ? `در حال پردازش (${pendingModalOps})…` : modalStatus}
                </span>
              )}
            </div>
          )}
          <button type="button" onClick={zoomOut} disabled={zoom <= FIRST_ZOOM + 1e-9} aria-label="کوچک‌تر">−</button>
          <span className="modal-zoom" aria-live="polite">{`${Math.round(zoom * 100)}٪`}</span>
          <button type="button" onClick={zoomIn} disabled={zoom >= LAST_ZOOM - 1e-9} aria-label="بزرگ‌تر">+</button>
          {kind === 'ocr' && (
            <button type="button" className={boxEditing ? 'ocr' : 'ghost'} aria-pressed={boxEditing}
              disabled={boxFinishing} onClick={handleBoxEditingToggle}>
              {boxEditing ? 'پایان ویرایش کادرها' : 'ویرایش کادرها'}
            </button>
          )}
          <button type="button" ref={closeRef} onClick={handleModalClose}>بستن ✕</button>
        </span>
      </div>
      <div className="modal-stage" ref={stageRef} style={{display: 'block', overflowY: 'auto', maxHeight: 'calc(100vh - 100px)'}}>
        <div
          style={{
            width: `${Math.round(zoom * 100)}%`,
            maxWidth: 'none',
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 0,
            transition: 'width 0.15s ease-out',
          }}
        >
          {pages.map((p, idx) => (
            <div key={p.jobId} style={{position: 'relative', width: '100%', lineHeight: 0}}>
              {kind !== 'render' && <span className="batch-stream-tag">{idx + 1}. {p.name}</span>}
              {kind === 'render' ? (
                <ChapterPage
                  jobId={p.jobId}
                  label={p.name}
                  index={p.page}
                  version={chapterVersion}
                  plain={isPlainPage(p)}
                  tool={modalTool}
                  brushSize={modalBrushSize}
                  textPreview={modalCustomText}
                  clearSignal={modalClearSignal}
                  activeJobId={modalSelection?.jobId}
                  onSelectionChange={setModalSelection}
                  onCleanDone={() => {
                    if (onCleanDone) onCleanDone();
                  }}
                />
              ) : kind === 'ocr' && boxEditing ? (
                <OcrBoxEditor
                  jobId={p.jobId}
                  imageSrc={`/api/jobs/${p.jobId}/display/source?width=1200&v=${chapterVersion}`}
                  imageAlt={`صفحهٔ ${p.page}: ${p.name}`}
                  onDirty={onGeometryDirty}
                  onFlushReady={registerFlush}
                />
              ) : (
                <>
                  <img
                    src={
                      kind === 'clean'
                        ? `/api/jobs/${p.jobId}/display/clean?width=1400&v=${chapterVersion}`
                        : `/api/jobs/${p.jobId}/display/${kind}?width=${kind === 'ocr' ? 1200 : 1400}&v=${chapterVersion}`
                    }
                    alt={`صفحهٔ ${p.page}: ${p.name}`}
                    style={{width: '100%', height: 'auto', display: 'block'}}
                  />
                  {kind === 'clean' && modalTool !== 'none' && (
                    <ManualCleanOverlay
                      jobId={p.jobId}
                      pageIndex={idx}
                      pageName={`صفحهٔ ${p.page}`}
                      tool={modalTool}
                      brushSize={modalBrushSize}
                      textPreview={modalCustomText}
                      clearSignal={modalClearSignal}
                      activeJobId={modalSelection?.jobId}
                      onSelectionChange={sel => {
                        if (sel) {
                          setModalSelection(sel);
                        } else if (modalSelection?.jobId === p.jobId) {
                          setModalSelection(null);
                        }
                      }}
                      onCleanDone={() => {
                        if (onCleanDone) onCleanDone();
                      }}
                    />
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </Overlay>
  );
}

export function BatchPanel({
  onClose,
  prompt,
  visible = true,
  resetSignal,
  onReset,
  onBusyChange,
  onHasWorkChange,
  activeProjectId,
  onActiveProjectChange,
  onActiveContextChange,
  onBackgroundJobsChanged,
  initialFiles,
  onClearInitialFiles,
}: {
  onClose?: () => void;
  prompt: string;
  visible?: boolean;
  resetSignal?: number;
  onReset?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onHasWorkChange?: (hasWork: boolean) => void;
  activeProjectId?: string | null;
  onActiveProjectChange?: (projectId: string) => void;
  onActiveContextChange?: (context: {projectName: string; chapterLabel: string | null} | null) => void;
  onBackgroundJobsChanged?: () => void;
  initialFiles?: File[];
  onClearInitialFiles?: () => void;
}) {
  const [batchStep, setBatchStep] = useState(1);
  const [files, setFiles] = useState<File[]>([]);
  const [pages, setPages] = useState<BatchPage[]>([]);
  const [outFiles, setOutFiles] = useState<BatchFile[]>([]);
  const [translated, setTranslated] = useState('');
  const [failedFiles, setFailedFiles] = useState<FailedFile[]>([]);
  const [busy, setBusy] = useState<null | 'extract' | 'apply' | 'export'>(null);
  const [message, setMessage] = useState('');
  const [toast, setToast] = useState<string>('');
  const toastTimerRef = useRef<number | null>(null);

  const showToast = (text: string) => {
    setToast(text);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(''), 3000);
  };
  const loadedChapterIdRef = useRef<string>('');
  const [folderPathCopied, setFolderPathCopied] = useState(false);
  const folderCopiedTimer = useRef<number | null>(null);
  const copyFolderPath = async (target: string) => {
    if (!target || !navigator.clipboard) return;
    await navigator.clipboard.writeText(target);
    setFolderPathCopied(true);
    if (folderCopiedTimer.current) window.clearTimeout(folderCopiedTimer.current);
    folderCopiedTimer.current = window.setTimeout(() => {
      setFolderPathCopied(false);
    }, 2500);
  };
  const [progress, setProgress] = useState('');
  const cancel = useRef(false);
  const runJobIdsRef = useRef<string[]>([]);
  const [conflictPage, setConflictPage] = useState<{page: BatchPage; index: number} | null>(null);
  const [cleanPreviewOpen, setCleanPreviewOpen] = useState(false);
  const [renderPreviewOpen, setRenderPreviewOpen] = useState(false);
  const [showAllRenderPages, setShowAllRenderPages] = useState(false);
  const [renderDone, setRenderDone] = useState(false);
  const [cleanDone, setCleanDone] = useState(false);
  const [cleanReviewed, setCleanReviewed] = useState(false);
  const [zipDone, setZipDone] = useState(false);

  useEffect(() => {
    if (batchStep === 3 && !busy && pages.some(p => p.state === 'done')) {
      setCleanDone(true);
    }
  }, [batchStep, busy, pages]);
  const currentRunningJobId = useRef<string | null>(null);
  const [cancelPending, setCancelPending] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    fraction: number;
    label: string;
    detail?: string;
  }>({
    fraction: 0,
    label: '',
    detail: '',
  });
  const exportAbortRef = useRef<AbortController | null>(null);
  const [queueModalOpen, setQueueModalOpen] = useState(false);
  const [queueRunning, setQueueRunning] = useState(false);

  const [filterWords, setFilterWords] = useState<FilterWordItem[]>(() => {
    try {
      const raw = localStorage.getItem(FILTER_WORDS_KEY);
      if (raw) return JSON.parse(raw);
    } catch {}
    return [];
  });
  const [filterModalOpen, setFilterModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [filterSearch, setFilterSearch] = useState('');
  const [newFilterWord, setNewFilterWord] = useState('');
  const [selectedFilterIds, setSelectedFilterIds] = useState<string[]>([]);

  const [promptModalOpen, setPromptModalOpen] = useState(false);
  const [customPrompt, setCustomPrompt] = useState<string>(() => getStoredPromptTemplate());
  const [promptDraft, setPromptDraft] = useState<string>(customPrompt);
  const [promptSaveStatus, setPromptSaveStatus] = useState<string>('');

  function handleCancel() {
    cancel.current = true;
    setCancelPending(true);
    const activeId = currentRunningJobId.current;
    if (activeId) {
      void fetch(`/api/jobs/${activeId}/cancel?operation=clean`, {method: 'POST'}).catch(() => {});
      void fetch(`/api/jobs/${activeId}/cancel?operation=render`, {method: 'POST'}).catch(() => {});
      void fetch(`/api/jobs/${activeId}/cancel?operation=ocr`, {method: 'POST'}).catch(() => {});
    }
    setProgress('در حال لغو…');
    setBatchProgress(prev => ({
      ...prev,
      label: 'در حال لغو پردازش…',
    }));
  }
  const [copied, setCopied] = useState<'prompt' | 'text' | null>(null);
  const copiedTimer = useRef<number | null>(null);

  const [activeProjectMeta, setActiveProjectMeta] = useState<{
    id: string;
    name: string;
    sourceMode?: string;
    sourcePath?: string;
    storagePath?: string;
    enPath?: string;
    faPath?: string;
  } | null>(null);
  const [chapters, setChapters] = useState<Array<{
    id: string;
    name: string;
    chapterNumber: number;
    sourcePath?: string;
    totalPages?: number;
    donePages?: number;
    enCount?: number;
    sourceUrl?: string;
    hasExtracted?: boolean;
    hasTranslated?: boolean;
    cleanDone?: boolean;
    cleanReviewed?: boolean;
    renderDone?: boolean;
    zipDone?: boolean;
    markedDone?: boolean;
    faCount?: number;
    step?: number;
  }>>([]);
  const [activeChapterId, setActiveChapterId] = useState<string>('');
  const activeChapter = chapters.find(c => c.id === activeChapterId) || null;
  const [chapterCreateOpen, setChapterCreateOpen] = useState(false);
  const [folderFiles, setFolderFiles] = useState<Array<{name: string; path: string; size: number; extension: string}>>([]);
  const [chapterFilesLoading, setChapterFilesLoading] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | ''>('');
  const [lastSavedTime, setLastSavedTime] = useState<string>('');
  const saveTimeoutRef = useRef<number | null>(null);

  const handleExplicitSave = async () => {
    if (!activeProjectId || !activeChapterId || loadedChapterIdRef.current !== activeChapterId) return;
    const nextReviewed = batchStep === 3 ? true : cleanReviewed;
    if (batchStep === 3 && !cleanReviewed) setCleanReviewed(true);
    setSaveStatus('saving');
    try {
      await fetch(`/api/projects/${activeProjectId}/chapters/${activeChapterId}/save-state`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          step: batchStep,
          pages,
          translated,
          outFiles,
          cleanDone,
          cleanReviewed: nextReviewed,
          renderDone,
          zipDone,
          settings: {
            promoAction,
            filterSlanted,
            quality: WEBP_QUALITY,
          },
        }),
      });
      setSaveStatus('saved');
      if (activeChapterId) {
        setChapters(prev => prev.map(c => c.id === activeChapterId ? {
          ...c,
          hasExtracted: pages.length > 0,
          hasTranslated: Boolean(translated.trim()),
          cleanDone,
          cleanReviewed: nextReviewed,
          renderDone,
          zipDone,
        } : c));
      }
      const now = new Date();
      const timeStr = now.toLocaleTimeString('fa-IR', {hour: '2-digit', minute: '2-digit', second: '2-digit'});
      setLastSavedTime(timeStr);
      showToast(`وضعیت پروژه با موفقیت ذخیره شد ✓ (ساعت ${timeStr})`);
      window.setTimeout(() => setSaveStatus(''), 3000);
    } catch {
      setSaveStatus('');
      showToast('خطا در ذخیره وضعیت پروژه');
    }
  };

  // مرحله‌های بالای پردازش دسته‌ای: ۱. انتخاب پروژه | ۲. دریافت و پوشه‌بندی چپترها | ۳. انتخاب چپتر کاری | ۴. پردازش تصاویر
  const [prepStep, setPrepStep] = useState<1 | 2 | 3 | 4>(1);
  const [projectList, setProjectList] = useState<Array<{id: string; name: string; totalChapters?: number; sourcePath?: string; storagePath?: string; enPath?: string; faPath?: string}>>([]);
  const [projectListLoading, setProjectListLoading] = useState(false);
  const [infoModalProject, setInfoModalProject] = useState<{id: string; name: string; totalChapters?: number; sourcePath?: string; storagePath?: string; enPath?: string; faPath?: string} | null>(null);

  // فیلدهای ایجاد یا دانلود چپتر در مرحلهٔ ۲
  const [wizardNewProjectName, setWizardNewProjectName] = useState('');
  const [wizardCrawlerUrl, setWizardCrawlerUrl] = useState('');
  const [wizardCrawlerMode, setWizardCrawlerMode] = useState<'missing' | 'all' | 'range' | 'single'>('missing');
  const [wizardRangeFrom, setWizardRangeFrom] = useState(1);
  const [wizardRangeTo, setWizardRangeTo] = useState(1);
  const [wizardSingleChapter, setWizardSingleChapter] = useState(1);

  // مدال اسکریپت دانلودر: مشاهده، ویرایش و ذخیرهٔ قواعد هر سایت
  const [scriptModalOpen, setScriptModalOpen] = useState(false);
  const [scriptContent, setScriptContent] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [scriptSites, setScriptSites] = useState<string[]>([]);
  const [scriptError, setScriptError] = useState('');
  const [scriptBusy, setScriptBusy] = useState(false);

  // تأیید پیش از پردازش مجدد؛ جلوگیری از شروع ناخواسته با یک کلیک اشتباه
  const [reprocessConfirmOpen, setReprocessConfirmOpen] = useState(false);
  const [wizardBusy, setWizardBusy] = useState(false);
  const [wizardStatus, setWizardStatus] = useState('');
  const [wizardTab, setWizardTab] = useState<'crawler' | 'manual'>('crawler');

  const fetchProjectList = async () => {
    setProjectListLoading(true);
    try {
      const res = await fetch('/api/projects');
      if (res.ok) {
        const data = await res.json();
        setProjectList(Array.isArray(data) ? data : []);
      }
    } catch {}
    finally {
      setProjectListLoading(false);
    }
  };

  useEffect(() => {
    if (visible && (!activeProjectId || prepStep === 1)) {
      fetchProjectList();
    }
  }, [visible, activeProjectId, prepStep]);

  useEffect(() => {
    if (activeProjectId === '') {
      setPrepStep(1);
    }
    setChapterDeleteMode(false);
    setSelectedDeleteChapterIds(new Set());
    setChapterMarkDoneMode(false);
    setSelectedMarkDoneChapterIds(new Set());
  }, [activeProjectId]);

  useEffect(() => {
    if (prepStep !== 3) {
      setChapterDeleteMode(false);
      setSelectedDeleteChapterIds(new Set());
      setChapterMarkDoneMode(false);
      setSelectedMarkDoneChapterIds(new Set());
    }
  }, [prepStep]);

  useEffect(() => {
    if (!onActiveContextChange) return;
    if (!activeProjectId || prepStep < 2 || !activeProjectMeta?.name) {
      onActiveContextChange(null);
      return;
    }
    onActiveContextChange({
      projectName: activeProjectMeta.name,
      chapterLabel: activeChapter ? chapterLabel(activeChapter) : null,
    });
  }, [activeProjectId, prepStep, activeProjectMeta?.name, activeChapter, onActiveContextChange]);

  const handleDeleteSelectedChapters = async () => {
    if (!activeProjectId || selectedDeleteChapterIds.size === 0) return;
    const targets = chapters.filter(ch => selectedDeleteChapterIds.has(ch.id));
    if (targets.length === 0) return;
    const summary = targets.length === 1
      ? `«${chapterLabel(targets[0])}»`
      : `${targets.length} چپتر انتخاب‌شده`;
    if (!confirm(`آیا از حذف کامل ${summary} با همهٔ تصاویر و فایل‌هایش مطمئن هستید؟`)) return;
    if (activeChapterId && targets.some(ch => ch.id === activeChapterId)) {
      if (saveTimeoutRef.current) {
        window.clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      loadedChapterIdRef.current = '';
    }
    setDeletingChapters(true);
    let deleted = 0;
    try {
      for (const ch of targets) {
        const res = await fetch(`/api/projects/${activeProjectId}/chapters/${ch.id}`, {method: 'DELETE'});
        if (res.ok) {
          deleted += 1;
          if (activeChapterId === ch.id) {
            setActiveChapterId('');
            setPages([]);
            setOutFiles([]);
            setTranslated('');
            setCleanDone(false);
            setCleanReviewed(false);
            setRenderDone(false);
            setZipDone(false);
            setBatchStep(1);
          }
        }
      }
      if (deleted === 0) throw new Error('حذف چپترها انجام نشد');
      const syncRes = await fetch(`/api/projects/${activeProjectId}/sync`, {method: 'POST'});
      if (syncRes.ok) {
        const data = await syncRes.json();
        if (data.chapters) setChapters(data.chapters);
      }
      await fetchProjectList();
      setChapterDeleteMode(false);
      setSelectedDeleteChapterIds(new Set());
      showToast(deleted === 1 ? `${chapterLabel(targets[0])} حذف شد ✓` : `${deleted} چپتر حذف شد ✓`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'حذف چپترها انجام نشد');
    } finally {
      setDeletingChapters(false);
    }
  };

  const handleMarkDoneSelectedChapters = async () => {
    if (!activeProjectId || selectedMarkDoneChapterIds.size === 0) return;
    const targets = chapters.filter(ch => selectedMarkDoneChapterIds.has(ch.id));
    if (targets.length === 0) return;
    setMarkingDoneChapters(true);
    let updated = 0;
    try {
      for (const ch of targets) {
        const res = await fetch(`/api/projects/${activeProjectId}/chapters/${ch.id}/save-state`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            markedDone: true,
            zipDone: true,
            cleanDone: true,
            cleanReviewed: true,
            renderDone: true,
            step: 4,
          }),
        });
        if (res.ok) updated += 1;
      }
      if (updated === 0) throw new Error('ثبت وضعیت انجام‌شده ناموفق بود');
      const listRes = await fetch(`/api/projects/${activeProjectId}/chapters`);
      if (listRes.ok) {
        const list = await listRes.json();
        if (Array.isArray(list)) setChapters(list);
      }
      await fetchProjectList();
      setChapterMarkDoneMode(false);
      setSelectedMarkDoneChapterIds(new Set());
      showToast(
        updated === 1
          ? `${chapterLabel(targets[0])} به عنوان انجام‌شده ثبت شد ✓`
          : `${updated} چپتر به عنوان انجام‌شده ثبت شد ✓`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'ثبت وضعیت انجام‌شده ناموفق بود');
    } finally {
      setMarkingDoneChapters(false);
    }
  };

  // فهرست تصاویر پوشهٔ چپتر؛ برای هر چپتر (و هنگام بازکردن پروژه) از نو خوانده می‌شود
  // تا مرحلهٔ ۴ به‌جای «انتخاب فولدر» فهرست واقعی تصاویر را نشان دهد.
  const scanFolderFiles = async (sourcePath?: string | null) => {
    if (!sourcePath) {
      setFolderFiles([]);
      return [];
    }
    setChapterFilesLoading(true);
    try {
      const res = await fetch('/api/projects/scan-folder', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path: sourcePath}),
      });
      if (!res.ok) {
        setFolderFiles([]);
        return [];
      }
      const data = await res.json();
      const files = Array.isArray(data.files) ? data.files : [];
      setFolderFiles(files);
      return files;
    } catch {
      setFolderFiles([]);
      return [];
    } finally {
      setChapterFilesLoading(false);
    }
  };

  /** ورود به مرحلهٔ ۴ فقط وقتی مجاز است که چپتر تصویر داشته باشد. */
  const enterStep4 = async (chapterId: string): Promise<boolean> => {
    const fileCount = await handleSwitchChapter(chapterId);
    if (fileCount === 0) {
      showToast('این چپتر هیچ تصویری ندارد؛ چپتری با تصویر انتخاب کنید.');
      return false;
    }
    setPrepStep(4);
    return true;
  };

  const handleSwitchChapter = async (targetChapterId: string): Promise<number> => {
    if (!activeProjectId) return 0;
    if (saveTimeoutRef.current) {
      window.clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    loadedChapterIdRef.current = '';
    setActiveChapterId(targetChapterId);
    setFolderFiles([]);
    let fileCount = 0;
    try {
      await fetch(`/api/projects/${activeProjectId}/chapters/${targetChapterId}/activate`, {method: 'POST'});
      const res = await fetch(`/api/projects/${activeProjectId}/chapters/${targetChapterId}`);
      if (res.ok) {
        const ch = await res.json();
        setPages(ch.pages || []);
        setTranslated(ch.translated || '');
        setOutFiles(ch.outFiles || []);
        setCleanDone(Boolean(ch.cleanDone));
        setCleanReviewed(Boolean(ch.cleanReviewed));
        setRenderDone(Boolean(ch.renderDone));
        setZipDone(Boolean(ch.zipDone));
        loadedChapterIdRef.current = targetChapterId;
        // انتخاب چپتر همیشه از مرحلهٔ ۴ (استخراج متن) آغاز می‌شود؛ مرحلهٔ ذخیره‌شدهٔ
        // چپتر پرش نمی‌کند تا کاربر خودش مرحله‌ها را یکی‌یکی طی کند.
        setBatchStep(1);
        setChapterVersion(Date.now());
        fileCount = (await scanFolderFiles(ch.sourcePath)).length;
      }
    } catch (e) {
      console.error('Failed to switch chapter:', e);
    }
    return fileCount;
  };

  const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [showAllCleanPages, setShowAllCleanPages] = useState(false);
  const [showAllCleanList, setShowAllCleanList] = useState(false);
  const [showAllStage2Chapters, setShowAllStage2Chapters] = useState(false);
  const [showAllStage3Chapters, setShowAllStage3Chapters] = useState(false);
  const [chapterDeleteMode, setChapterDeleteMode] = useState(false);
  const [selectedDeleteChapterIds, setSelectedDeleteChapterIds] = useState<Set<string>>(() => new Set());
  const [deletingChapters, setDeletingChapters] = useState(false);
  const [chapterMarkDoneMode, setChapterMarkDoneMode] = useState(false);
  const [selectedMarkDoneChapterIds, setSelectedMarkDoneChapterIds] = useState<Set<string>>(() => new Set());
  const [markingDoneChapters, setMarkingDoneChapters] = useState(false);
  const [syncScroll, setSyncScroll] = useState(true);
  const imageScrollRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const persianTextRef = useRef<HTMLTextAreaElement>(null);
  const englishTextRef = useRef<HTMLTextAreaElement>(null);
  const isSyncingRef = useRef(false);
  const imageScrollRafRef = useRef<number | null>(null);
  const pendingPasteSyncRef = useRef(false);

  // در مرحلهٔ ۲ به‌صورت هوشمند سایدبار جمع می‌شود تا تمام عرض در اختیار دید دو ستونه قرار گیرد
  useEffect(() => {
    if (batchStep === 2) {
      setSidebarCollapsed(true);
    }
  }, [batchStep]);

  // بارگذاری پروژهٔ انتخاب‌شده
  useEffect(() => {
    if (saveTimeoutRef.current) {
      window.clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    loadedChapterIdRef.current = '';
    if (!activeProjectId) {
      setActiveProjectMeta(null);
      setFolderFiles([]);
      return;
    }
    let ignore = false;
    fetch(`/api/projects/${activeProjectId}`)
      .then(r => (r.ok ? r.json() : null))
      .then(proj => {
        if (!proj || ignore) return;
        setActiveProjectMeta({
          id: proj.id,
          name: proj.name,
          sourceMode: proj.sourceMode,
          sourcePath: proj.sourcePath,
          storagePath: proj.storagePath,
          enPath: proj.enPath,
          faPath: proj.faPath,
        });
        if (Array.isArray(proj.chapters) && proj.chapters.length > 0) {
          setChapters(proj.chapters);
          const chapterId = proj.activeChapterId || proj.chapters[0]?.id || '';
          setActiveChapterId(chapterId);
          // فایل‌های چپترِ فعال را هم بخوان؛ وگرنه مرحلهٔ ۴ پوشه را خالی می‌بیند.
          if (chapterId) {
            void fetch(`/api/projects/${activeProjectId}/chapters/${chapterId}`)
              .then(r => (r.ok ? r.json() : null))
              .then(ch => {
                if (ignore || !ch) return;
                if (Array.isArray(ch.pages)) setPages(ch.pages);
                if (typeof ch.translated === 'string') setTranslated(ch.translated);
                if (Array.isArray(ch.outFiles)) setOutFiles(ch.outFiles);
                setCleanDone(Boolean(ch.cleanDone));
                setCleanReviewed(Boolean(ch.cleanReviewed));
                setRenderDone(Boolean(ch.renderDone));
                setZipDone(Boolean(ch.zipDone));
                loadedChapterIdRef.current = chapterId;
                void scanFolderFiles(ch.sourcePath);
              })
              .catch(() => {});
          }
        } else {
          setChapters([]);
          setActiveChapterId('');
          setFolderFiles([]);
        }
        if (!(Array.isArray(proj.chapters) && proj.chapters.length > 0) && Array.isArray(proj.pages) && proj.pages.length > 0) {
          setPages(proj.pages);
          if (typeof proj.translated === 'string') setTranslated(proj.translated);
          if (Array.isArray(proj.outFiles)) setOutFiles(proj.outFiles);
          if (typeof proj.step === 'number' && proj.step >= 1 && proj.step <= 4) {
            setBatchStep(proj.step);
          }
        } else if (proj.sourcePath && !(Array.isArray(proj.chapters) && proj.chapters.length > 0)) {
          // فقط پروژه‌های بدون چپتر؛ وگرنه مسیر پروژه جای فهرست چپتر را می‌گیرد.
          fetch('/api/projects/scan-folder', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({path: proj.sourcePath}),
          })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
              if (data && Array.isArray(data.files) && !ignore) {
                setFolderFiles(data.files);
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      ignore = true;
    };
  }, [activeProjectId]);

  // مرحلهٔ ۴ فقط با چپتری باز می‌شود که تصویر داشته باشد؛ حتی استخراج قبلی هم
  // بدون تصویر کافی نیست و کاربر با پیام خطا به مرحلهٔ ۳ برمی‌گردد.
  useEffect(() => {
    if (prepStep !== 4 || busy || chapterFilesLoading) return;
    if (!activeChapterId) {
      showToast('هیچ چپتری انتخاب نشده است؛ ابتدا از مرحلهٔ ۳ یک چپتر انتخاب کنید.');
      setPrepStep(3);
      return;
    }
    if (folderFiles.length === 0) {
      showToast('این چپتر هیچ تصویری ندارد؛ چپتری با تصویر انتخاب کنید.');
      setPrepStep(3);
    }
  }, [prepStep, busy, chapterFilesLoading, folderFiles.length, activeChapterId]);

  // همگام‌سازی خودکار فهرست چپترها هنگام بازگشت به مرحلهٔ ۳
  useEffect(() => {
    if (prepStep !== 3 || !activeProjectId) return;
    let cancelled = false;
    void fetch(`/api/projects/${activeProjectId}/chapters`)
      .then(r => (r.ok ? r.json() : null))
      .then(list => {
        if (!cancelled && Array.isArray(list)) setChapters(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [prepStep, activeProjectId]);

  // ذخیرهٔ خودکار وضعیت روی دیسک در پروژهٔ فعال
  useEffect(() => {
    if (!activeProjectId || !activeChapterId || loadedChapterIdRef.current !== activeChapterId) return;
    const targetProjectId = activeProjectId;
    const targetChapterId = activeChapterId;
    if (saveTimeoutRef.current) window.clearTimeout(saveTimeoutRef.current);
    // ذخیرهٔ خودکار بی‌صداست: فقط ذخیرهٔ دستی («ذخیره کار») نشان «ذخیره شد» می‌دهد،
    // وگرنه صرفِ ورود به مرحلهٔ ۴ یا جابه‌جایی مرحله‌ها پیام ذخیره نشان می‌داد.
    saveTimeoutRef.current = window.setTimeout(async () => {
      try {
        await fetch(`/api/projects/${targetProjectId}/chapters/${targetChapterId}/save-state`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            step: batchStep,
            pages,
            translated,
            outFiles,
            cleanDone,
            cleanReviewed,
            renderDone,
            zipDone,
          }),
        });
      } catch {}
    }, 800);
    return () => {
      if (saveTimeoutRef.current) window.clearTimeout(saveTimeoutRef.current);
    };
  }, [activeProjectId, activeChapterId, batchStep, pages, translated, outFiles, cleanDone, cleanReviewed, renderDone, zipDone]);

  useEffect(() => {
    return () => {
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      if (folderCopiedTimer.current) window.clearTimeout(folderCopiedTimer.current);
    };
  }, []);
  const [chapterVersion, setChapterVersion] = useState(() => Date.now());
  const [previewModalOpen, setPreviewModalOpen] = useState(false);
  // صفحه‌هایی که کادرهای خط/بالن‌شان دستی ویرایش شده و هنوز با کادر تازه پاک‌سازی/درج نشده‌اند.
  const [geometryDirty, setGeometryDirty] = useState<Record<string, boolean>>({});
  // همان وضعیت به‌صورت ref: لحظهٔ بستن مودال، پیش از رندر بعدی هم قابل خواندن است.
  const geometryDirtyRef = useRef<Record<string, boolean>>({});
  const markGeometry = useCallback((jobId: string, dirty: boolean) => {
    geometryDirtyRef.current = {...geometryDirtyRef.current, [jobId]: dirty};
    setGeometryDirty(prev => ({...prev, [jobId]: dirty}));
  }, []);
  const [previewModalKind, setPreviewModalKind] = useState<'ocr' | 'clean' | 'render'>('ocr');
  const [manualTool, setManualTool] = useState<'brush' | 'box' | 'patch' | 'text' | 'none'>('none');
  const [brushSize, setBrushSize] = useState(35);
  const [activeSelection, setActiveSelection] = useState<SelectionInfo | null>(null);
  const [clearSignal, setClearSignal] = useState(0);
  const [pendingManualCount, setPendingManualCount] = useState(0);
  const [manualStatus, setManualStatus] = useState('');
  const [customText, setCustomText] = useState('');
  const [customFontId, setCustomFontId] = useState('');
  const [customFontSize, setCustomFontSize] = useState(24);
  const [customColor, setCustomColor] = useState('#141414');
  const [customStroke, setCustomStroke] = useState(true);
  const [customAlign, setCustomAlign] = useState<'center' | 'right' | 'left'>('center');
  const [fontsList, setFontsList] = useState<Array<{id: string; name: string}>>([]);

  useEffect(() => {
    fetch('/api/fonts')
      .then(res => res.json())
      .then(data => {
        if (Array.isArray(data?.fonts)) {
          setFontsList(
            data.fonts
              .map((f: {id?: string; name?: string; family?: string}) => ({
                id: f.id || f.name || '',
                name: f.name || f.family || f.id || '',
              }))
              .filter((f: {id: string; name: string}) => Boolean(f.id && f.name))
          );
        }
      })
      .catch(() => {});
  }, []);

  // همگام‌سازی و پاک‌سازی انتخاب‌ها هنگام باز یا بسته شدن بزرگ‌نمایی
  useEffect(() => {
    setActiveSelection(null);
    setClearSignal(c => c + 1);
  }, [previewModalOpen]);

  const handleApplyText = async () => {
    const selection = activeSelection;
    if (!selection?.box) return;
    if (!customText.trim()) {
      setManualStatus('لطفاً ابتدا متن فارسی را بنویسید.');
      return;
    }
    const targetJobId = selection.jobId;
    const textValue = customText.trim();
    const fontId = customFontId || undefined;
    const fontSize = customFontSize || undefined;
    const color = customColor;
    const strokeColor = customStroke ? (customColor === '#ffffff' ? '#000000' : '#ffffff') : undefined;
    const strokeWidth = customStroke ? 2 : 0;
    const align = customAlign;
    const angle = selection.angle ?? 0;

    setActiveSelection(null);
    setClearSignal(c => c + 1);
    setPendingManualCount(c => c + 1);
    try {
      const res = await fetch(`/api/jobs/${targetJobId}/manual-text`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          text: textValue,
          box: selection.box,
          view_size: selection.viewSize,
          font_id: fontId,
          font_size: fontSize,
          color,
          stroke_color: strokeColor,
          stroke_width: strokeWidth,
          align,
          angle,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'خطا در درج متن');
      }

      setManualStatus('متن با موفقیت روی تصویر درج شد.');
      setTimeout(() => setManualStatus(''), 2500);
      if (batchStep === 4) {
        try {
          await fetch(`/api/jobs/${targetJobId}/render`, {method: 'POST'});
        } catch {}
      }
      setPages(prev => prev.map(p => p.jobId === targetJobId ? {...p, manualCleaned: true, noText: false} : p));
      if (batchStep === 3) setCleanReviewed(true);
      setChapterVersion(Date.now());
    } catch (err) {
      setManualStatus(err instanceof Error ? err.message : 'خطا در درج متن');
    } finally {
      setPendingManualCount(c => Math.max(0, c - 1));
    }
  };

  const handleExecuteClean = async () => {
    const selection = activeSelection;
    if (!selection) return;
    if (selection.tool === 'text') {
      await handleApplyText();
      return;
    }
    const targetJobId = selection.jobId;
    const body: {
      mask_base64?: string;
      boxes?: number[][];
      patch?: {target_box: number[]; source_box: number[]};
      view_size?: number[];
    } = {
      view_size: selection.viewSize,
    };
    if (selection.tool === 'patch' && selection.patch) {
      body.patch = selection.patch;
    } else if (selection.tool === 'box' && selection.box) {
      body.boxes = [selection.box];
    } else if (selection.maskBase64) {
      body.mask_base64 = selection.maskBase64;
    }

    setActiveSelection(null);
    setClearSignal(c => c + 1);
    setPendingManualCount(c => c + 1);
    try {
      const res = await fetch(`/api/jobs/${targetJobId}/manual-clean`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'خطا در پاک‌سازی دستی');
      }

      setManualStatus('ناحیه با موفقیت پاک‌سازی شد.');
      setTimeout(() => setManualStatus(''), 2500);
      if (batchStep === 4) {
        try {
          await fetch(`/api/jobs/${targetJobId}/render`, {method: 'POST'});
        } catch {}
      }
      setPages(prev => prev.map(p => p.jobId === targetJobId ? {...p, manualCleaned: true, noText: false} : p));
      if (batchStep === 3) setCleanReviewed(true);
      setChapterVersion(Date.now());
    } catch (err) {
      setManualStatus(err instanceof Error ? err.message : 'خطا در پاک‌سازی دستی');
    } finally {
      setPendingManualCount(c => Math.max(0, c - 1));
    }
  };

  const handleUndoClean = async () => {
    if (pendingManualCount > 0) return;
    const jId = activeSelection?.jobId || pages[0]?.jobId;
    if (!jId) return;

    setPendingManualCount(c => c + 1);
    setManualStatus('در حال بازگردانی…');
    try {
      const res = await fetch(`/api/jobs/${jId}/manual-clean/undo`, {
        method: 'POST',
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'تغییری برای بازگردانی وجود ندارد.');
      }

      setActiveSelection(null);
      setClearSignal(c => c + 1);
      setManualStatus('تغییر قبلی با موفقیت بازگردانده شد.');
      setTimeout(() => setManualStatus(''), 2500);
      if (batchStep === 4) {
        try {
          await fetch(`/api/jobs/${jId}/render`, {method: 'POST'});
        } catch {}
      }
      setChapterVersion(Date.now());
    } catch (err) {
      setManualStatus(err instanceof Error ? err.message : 'خطا در بازگردانی');
    } finally {
      setPendingManualCount(c => Math.max(0, c - 1));
    }
  };

  useEffect(() => {
    if (busy) {
      setManualTool('none');
    }
  }, [busy]);
  const [promoAction, setPromoAction] = useState<PromoAction>(
    () => (localStorage.getItem(PROMO_KEY) === 'remove' ? 'remove' : 'replace')
  );
  const [filterSlanted, setFilterSlanted] = useState<boolean>(
    () => localStorage.getItem(SLANTED_KEY) === 'true'
  );
  const [updatingSettings, setUpdatingSettings] = useState(false);

  // پس از برگشت از ویرایشگر، خروجی‌های تغییرکرده دوباره بارگذاری می‌شوند.
  useEffect(() => {
    if (visible) setChapterVersion(Date.now());
  }, [visible]);
  // با تغییر مرحله، پیام‌های وضعیت مراحل قبل پاک می‌شوند تا فضای کاربری خلوت بماند.
  useEffect(() => {
    setMessage('');
  }, [batchStep]);
  // نتیجهٔ دسته‌ای با بستن برنامه از بین نرود (فایل‌ها روی سیستم می‌مانند).
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    if (localStorage.getItem('t4_active_project_id')) return;
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null');
      if (saved && Array.isArray(saved.pages) && saved.pages.length) {
        const loaded: BatchPage[] = saved.pages.map((p: BatchPage) => ({...p, state: p.state === 'running' ? 'extracted' : p.state}));
        setPages(loaded);
        const trans = typeof saved.translated === 'string' ? saved.translated : '';
        setTranslated(trans);
        if (typeof saved.cleanDone === 'boolean') setCleanDone(saved.cleanDone);
        if (typeof saved.renderDone === 'boolean') setRenderDone(saved.renderDone);
        if (Array.isArray(saved.files)) setOutFiles(saved.files);
        if (saved.promo === 'remove' || saved.promo === 'replace') {
          setPromoAction(saved.promo);
          localStorage.setItem(PROMO_KEY, saved.promo);
        }
        if (typeof saved.filterSlanted === 'boolean') {
          setFilterSlanted(saved.filterSlanted);
          localStorage.setItem(SLANTED_KEY, saved.filterSlanted ? 'true' : 'false');
        }
        const done = loaded.filter(p => p.state === 'done').length;
        if (done > 0) setBatchStep(4);
        else if (trans.trim()) setBatchStep(3);
        else setBatchStep(2);
      }
    } catch {
      // ذخیرهٔ خراب نادیده گرفته می‌شود.
    }
  }, []);
  const quotaWarnedRef = useRef(false);
  useEffect(() => {
    if (!restored.current) return;
    const allDone = pages.length > 0 && pages.every(p => p.state === 'done');
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify({pages, translated, files: outFiles, promo: promoAction, filterSlanted, cleanDone, renderDone}));
      } catch (err) {
        if (err instanceof DOMException && (err.name === 'QuotaExceededError' || err.code === 22)) {
          try {
            localStorage.setItem(
              STORE_KEY,
              JSON.stringify({
                pages: pages.map(p => ({page: p.page, jobId: p.jobId, name: p.name})),
                translated,
                promo: promoAction,
                filterSlanted,
              }),
            );
          } catch {
            // حافظهٔ مرورگر کاملاً پر است.
          }
          if (!quotaWarnedRef.current) {
            quotaWarnedRef.current = true;
            setMessage('حافظهٔ موقت مرورگر پر شده است؛ فقط متن ترجمه و شناسه‌ها ذخیره شدند.');
          }
        }
      }
    }, allDone ? 0 : 600);
    return () => window.clearTimeout(timer);
  }, [pages, translated, outFiles, promoAction, filterSlanted]);

  const doReset = async () => {
    if (busy !== null) return;
    // قبل از ریست، اگر در پروژه فعالی بودیم، اطلاعات و تنظیمات را یک‌بار در دیسک ذخیره می‌کنیم
    if (activeProjectId && activeChapterId && loadedChapterIdRef.current === activeChapterId) {
      try {
        await fetch(`/api/projects/${activeProjectId}/chapters/${activeChapterId}/save-state`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            step: batchStep,
            pages,
            translated,
            outFiles,
            settings: {
              promoAction,
              filterSlanted,
              quality: WEBP_QUALITY,
            },
          }),
        });
      } catch {}
    }
    cancel.current = true;
    setBatchStep(1);
    setPrepStep(1);
    setFiles([]);
    setPages([]);
    setOutFiles([]);
    setTranslated('');
    setFailedFiles([]);
    setProgress('');
    setBatchProgress({fraction: 0, label: '', detail: ''});
    setCancelPending(false);
    if (picker.current) {
      picker.current.value = '';
    }
    // پیام ریست را میزبان (هدر برنامه یا فراخوان) نشان می‌دهد؛ اینجا پاپ‌آپ دومی باز نمی‌کنیم.
    onReset?.();
  };

  useEffect(() => {
    if (resetSignal && resetSignal > 0) {
      doReset();
    }
  }, [resetSignal]);

  useEffect(() => {
    onBusyChange?.(busy !== null);
  }, [busy, onBusyChange]);
  const picker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);

  /** تصویرهای تازه به فهرست اضافه می‌شوند (بدون تکرار) و به ترتیب شمارهٔ نام مرتب می‌شوند. */
  function addFiles(list: FileList | File[] | null) {
    if (busy !== null) return;
    const incoming = Array.from(list ?? []).filter(file =>
      /^image\/(png|jpe?g|webp)$/.test(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name)
    );
    if (!incoming.length) {
      showToast('فقط تصویر PNG، JPG یا WebP پذیرفته می‌شود.');
      setMessage('فقط تصویر PNG، JPG یا WebP پذیرفته می‌شود.');
      return;
    }
    if (message.includes('ریست شد')) {
      setMessage('');
    }
    setFiles(old => {
      const seen = new Set(old.map(file => `${file.name}|${file.size}`));
      const merged = [...old, ...incoming.filter(file => !seen.has(`${file.name}|${file.size}`))];
      return merged.sort((a, b) => a.name.localeCompare(b.name, undefined, {numeric: true}));
    });
    setPrepStep(4);
    setPages([]);
  }

  useEffect(() => {
    if (initialFiles && initialFiles.length > 0) {
      addFiles(initialFiles);
      onClearInitialFiles?.();
    }
  }, [initialFiles]);

  useEffect(() => {
    // چسباندن (Ctrl+V) تصویر از کلیپ‌بورد، تا وقتی این بخش باز است.
    const onPaste = (event: ClipboardEvent) => {
      const items = Array.from(event.clipboardData?.files ?? []);
      if (!items.length) return;
      event.preventDefault();
      addFiles(items.map((file, index) =>
        file.name && file.name !== 'image.png' ? file
          : new File([file], `paste-${Date.now()}-${index + 1}.png`, {type: file.type})));
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  });

  const hasBatchWork = files.length > 0 || pages.length > 0 || Boolean(translated.trim());
  useEffect(() => {
    onHasWorkChange?.(hasBatchWork);
  }, [hasBatchWork, onHasWorkChange]);

  const combined = buildBatchText(pages);
  const doneCount = pages.filter(p => p.state === 'done').length;
  const maxBatchStep = doneCount > 0 ? 5 : (pages.length > 0 ? (translated.trim() ? 3 : 2) : 1);
  /**
   * یک منبع برای نمایش مراحل: ستون کنار و نوار فشرده هر دو همان هشت مرحلهٔ پروژه را
   * نشان می‌دهند. مرحله‌های پردازش (شمارهٔ ۴ تا ۸) همان `batchStep`های ۱ تا ۵ هستند و
   * فقط آن‌ها کلیک‌پذیرند؛ مرحله‌های ۱ تا ۳ فقط نمایشی‌اند (`stepNumber === 0`).
   */
  const projectStepRows = ALL_PROJECT_STEPS.map(item => {
    const stepNumber = item.batchStep ?? 0;
    const isCurrent = prepStep === 4 ? stepNumber === batchStep : item.prepStep === prepStep;
    const isDone = prepStep < 4
      ? item.prepStep < prepStep
      : item.prepStep < 4 || stepNumber < batchStep;
    const isAvailable = prepStep < 4 ? item.prepStep <= prepStep : stepNumber <= maxBatchStep;
    const canGoStage3FromWorkspace = prepStep === 4 && item.prepStep === 3 && Boolean(activeProjectId);
    return {
      item,
      stepNumber,
      state: isCurrent ? 'current' : isDone ? 'done' : isAvailable ? 'available' : 'locked',
      canGo: busy === null && (stepNumber > 0 ? isAvailable : canGoStage3FromWorkspace),
    };
  });

  const handleProjectStepClick = (row: (typeof projectStepRows)[number]) => {
    if (!row.canGo) return;
    if (row.stepNumber === 0) {
      setPrepStep(row.item.prepStep as 1 | 2 | 3 | 4);
      return;
    }
    if (row.item.stepNum === 4 && folderFiles.length === 0 && pages.length === 0) {
      showToast('این چپتر هیچ تصویری ندارد؛ چپتری با تصویر انتخاب کنید.');
      return;
    }
    setPrepStep(4);
    setBatchStep(row.stepNumber);
  };
  const failedPages = pages.filter(p => p.state === 'failed');
  const needsTranslation = pages.some(p => !isPlainPage(p));
  /** نتیجهٔ استخراج قبلی همین چپتر روی دیسک هست (صفحه با متن و کادر ذخیره‌شده). */
  const existingExtract = pages.length > 0;

  function update(index: number, patch: Partial<BatchPage>) {
    setPages(old => old.map((p, i) => (i === index ? {...p, ...patch} : p)));
  }

  const toText = (items: {number: number; text: string; tone?: string}[]) => {
    const activeFilters = filterWords
      .filter(f => f.enabled && f.word.trim())
      .map(f => f.word.trim().toLowerCase());
    const kept = items.filter(item => {
      if (!activeFilters.length) return true;
      const lower = item.text.toLowerCase();
      return !activeFilters.some(fw => lower.includes(fw));
    });
    return kept.map(item => `[${item.number}]${item.tone ? ` (لحن: ${item.tone})` : ''} ${item.text}`).join('\n');
  };

  const saveFilterWords = (items: FilterWordItem[]) => {
    setFilterWords(items);
    localStorage.setItem(FILTER_WORDS_KEY, JSON.stringify(items));
  };

  const handleAddFilterWord = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = newFilterWord.trim();
    if (!trimmed) return;
    if (filterWords.some(f => f.word.toLowerCase() === trimmed.toLowerCase())) {
      setNewFilterWord('');
      return;
    }
    const updated: FilterWordItem[] = [
      {id: String(Date.now()), word: trimmed, enabled: true},
      ...filterWords,
    ];
    saveFilterWords(updated);
    setNewFilterWord('');
  };

  const handleToggleFilterWord = (id: string) => {
    const updated = filterWords.map(f => f.id === id ? {...f, enabled: !f.enabled} : f);
    saveFilterWords(updated);
  };

  const handleDeleteFilterWord = (id: string) => {
    const updated = filterWords.filter(f => f.id !== id);
    saveFilterWords(updated);
    setSelectedFilterIds(prev => prev.filter(i => i !== id));
  };

  const handleBulkToggle = (enable: boolean) => {
    const sel = new Set(selectedFilterIds);
    const updated = filterWords.map(f => sel.has(f.id) ? {...f, enabled: enable} : f);
    saveFilterWords(updated);
  };

  const handleBulkDelete = () => {
    const sel = new Set(selectedFilterIds);
    const updated = filterWords.filter(f => !sel.has(f.id));
    saveFilterWords(updated);
    setSelectedFilterIds([]);
  };

  const filteredWordsList = filterWords.filter(f =>
    !filterSearch.trim() || f.word.toLowerCase().includes(filterSearch.trim().toLowerCase())
  );

  const handleSelectAllFilters = (checked: boolean) => {
    if (checked) {
      setSelectedFilterIds(filteredWordsList.map(f => f.id));
    } else {
      setSelectedFilterIds([]);
    }
  };

  useEffect(() => {
    if (!pages.length) return;
    setPages(prev => prev.map(p => {
      if (!p.sourceItems) return p;
      const text = toText(p.sourceItems);
      return {...p, text, noText: text.trim() === ''};
    }));
  }, [filterWords]);

  async function choosePromo(action: PromoAction) {
    if (action === promoAction || updatingSettings) return;
    setPromoAction(action);
    localStorage.setItem(PROMO_KEY, action);
    if (pages.length === 0) return;
    setUpdatingSettings(true);
    setMessage('در حال به‌روزرسانی متن و تنظیمات واترمارک…');
    try {
      const updated = await Promise.all(
        pages.map(async p => {
          try {
            const res = await call(`/api/jobs/${p.jobId}/translation-source?promo=${action}`, undefined, 'منبع ترجمه');
            const source = await res.json();
            const sourceItems = source.items || [];
            const text = toText(sourceItems);
            const noText = text.trim() === '';
            return {...p, revision: source.revision, text, sourceItems, noText, state: noText ? 'done' : (p.noText && !noText ? 'extracted' : p.state)};
          } catch {
            return p;
          }
        })
      );
      setPages(updated);
      setMessage('تنظیمات واترمارک اعمال شد.');
      setTimeout(() => setMessage(''), 2500);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'خطا در به‌روزرسانی تنظیمات واترمارک');
    } finally {
      setUpdatingSettings(false);
    }
  }

  async function chooseFilterSlanted(active: boolean) {
    if (active === filterSlanted || updatingSettings) return;
    setFilterSlanted(active);
    localStorage.setItem(SLANTED_KEY, active ? 'true' : 'false');
    if (pages.length === 0) return;
    setUpdatingSettings(true);
    setMessage(active ? 'در حال حذف متن‌های کج و به‌روزرسانی پیش‌نمایش…' : 'در حال شناسایی همهٔ متن‌ها و به‌روزرسانی پیش‌نمایش…');
    try {
      const updated = await Promise.all(
        pages.map(async p => {
          try {
            await call(`/api/jobs/${p.jobId}/ocr-settings`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({filterSlanted: active}),
            }, 'تنظیمات OCR');
            const res = await call(`/api/jobs/${p.jobId}/translation-source?promo=${promoAction}`, undefined, 'منبع ترجمه');
            const source = await res.json();
            const sourceItems = source.items || [];
            const text = toText(sourceItems);
            const noText = text.trim() === '';
            return {...p, revision: source.revision, text, sourceItems, noText, state: noText ? 'done' : (p.noText && !noText ? 'extracted' : p.state)};
          } catch {
            return p;
          }
        })
      );
      setPages(updated);
      setChapterVersion(Date.now());
      setMessage('فیلتر متن‌های کج با موفقیت اعمال شد.');
      setTimeout(() => setMessage(''), 2500);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'خطا در به‌روزرسانی فیلتر متن‌های کج');
    } finally {
      setUpdatingSettings(false);
    }
  }

  const loadPage = async (jobId: string, name: string, height: number): Promise<BatchPage> => {
    const source = await (await call(
      `/api/jobs/${jobId}/translation-source?promo=${promoAction}`, undefined, 'منبع ترجمه')).json();
    const sourceItems = source.items || [];
    const text = toText(sourceItems);
    const noText = text.trim() === '';
    return {page: 0, name, jobId, revision: source.revision, text, sourceItems, state: noText ? 'done' : 'extracted', height, noText};
  };

  /** اگر حافظهٔ دستگاه پر باشد، کمی صبر می‌کند و همان کار را دوباره می‌زند (به‌جای رد کردن صفحه). */
  const retrying = <T,>(what: string, task: () => Promise<T>) =>
    withMemoryRetry(task, (seconds, attempt) => {
      const waitMsg = stage('wait', `${what} — ${seconds} ثانیه صبر، تلاش ${attempt + 1} از ${MEMORY_ATTEMPTS}`);
      setProgress(waitMsg);
      setBatchProgress(prev => ({...prev, detail: waitMsg}));
    },
    () => cancel.current);

  /** یک فایل: بارگذاری ← (در صورت بزرگی) برش ← OCR ← متن. نتیجه به found/fileList اضافه می‌شود. */
  async function extractOne(
    source: {file?: File; path?: string; name: string},
    order: number,
    found: BatchPage[],
    fileList: BatchFile[],
    tag: string,
    totalFiles: number = files.length,
  ) {
    const fileWeight = 1 / Math.max(1, totalFiles);
    const baseFraction = order / Math.max(1, totalFiles);

    const updateStage = (stageKey: keyof typeof STAGES, subFrac: number, where: string) => {
      const fullDetail = stage(stageKey, where);
      setProgress(fullDetail);
      setBatchProgress({
        fraction: Math.min(0.95, baseFraction + fileWeight * subFrac),
        label: `در حال اسکن و خواندن فایل ${(order + 1).toLocaleString('fa-IR')} از ${totalFiles.toLocaleString('fa-IR')}…`,
        detail: fullDetail,
      });
    };

    updateStage('upload', 0.1, `${tag} ${source.name}`);
    let job: {jobId: string; height: number};
    if (source.path) {
      job = await (await call('/api/jobs/from-path', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path: source.path, mode: 'batch'}),
      }, 'بارگذاری از دیسک')).json();
    } else if (source.file) {
      const form = new FormData();
      form.append('file', source.file);
      job = await (await call('/api/jobs?mode=batch', {method: 'POST', body: form}, 'بارگذاری')).json();
    } else {
      return;
    }
    if (job.jobId) runJobIdsRef.current.push(job.jobId);
    if (cancel.current) return;

    // صفحه‌ای که برای حافظهٔ این دستگاه بزرگ است، خودکار به برش‌های کوچک‌تر شکسته می‌شود؛
    // خروجی نهایی دوباره از همان برش‌ها یک فایل می‌سازد و متنِ روی برش‌ها در مرز یک‌تکه پردازش می‌شود.
    updateStage('slice', 0.25, `${tag} ${source.name}`);
    const slice = await (await call('/api/batch/slice', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jobId: job.jobId}),
    }, 'برش صفحهٔ بلند')).json();
    if (cancel.current) return;

    const units: {jobId: string; height: number}[] = slice.sliced
      ? slice.slices : [{jobId: job.jobId, height: job.height}];
    for (const u of units) {
      if (u.jobId) runJobIdsRef.current.push(u.jobId);
    }
    if (slice.sliced) void fetch(`/api/jobs/${job.jobId}`, {method: 'DELETE'}).catch(() => undefined);
    const pieces: BatchPiece[] = [];
    const added: BatchPage[] = [];
    for (let part = 0; part < units.length; part += 1) {
      if (cancel.current) break;
      const unit = units[part];
      const where = `${tag} ${source.name}` + (units.length > 1 ? ` · برش ${part + 1} از ${units.length}` : '');
      const ocrFrac = 0.25 + 0.7 * ((part + 0.5) / units.length);
      updateStage('ocr', ocrFrac, where);
      await retrying('OCR', () => call(`/api/jobs/${unit.jobId}/ocr?filter_slanted=${filterSlanted}`, {method: 'POST'}, 'OCR'));
      if (cancel.current) break;
      const label = units.length > 1 ? `${source.name} [${part + 1}]` : source.name;
      added.push(await loadPage(unit.jobId, label, unit.height));
      pieces.push({jobId: unit.jobId, top: 0, bottom: unit.height});
    }
    if (cancel.current) return;
    // فقط وقتی همهٔ برش‌های این فایل خوانده شد، به فصل اضافه می‌شود؛ فایل نیمه‌کاره نمی‌ماند.
    found.push(...added);
    fileList.push({name: source.name, order, pieces});
  }

  /** متنی که از مرز دو کار پشت‌سرهم (دو صفحه یا دو برش) بریده شده، در یک «نوار مرزی» کامل پردازش می‌شود. */
  async function seamPass(found: BatchPage[], fileList: BatchFile[], errors: string[]): Promise<number> {
    let joinedCount = 0;
    const ownerOf = (jobId: string) => {
      for (const file of fileList) {
        const at = file.pieces.findIndex(piece => piece.jobId === jobId);
        if (at >= 0) return {file, at};
      }
      return null;
    };
    for (let at = 0; !cancel.current && at < found.length - 1;) {
      const upperPage = found[at];
      const lowerPage = found[at + 1];
      const upperOwner = ownerOf(upperPage.jobId);
      const lowerOwner = ownerOf(lowerPage.jobId);
      // فایلی که خواندنش شکست خورده «شکاف» است؛ دو صفحهٔ دو طرفش همسایهٔ واقعی نیستند.
      const gap = upperOwner && lowerOwner && upperOwner.file !== lowerOwner.file
        && (lowerOwner.file.order ?? 0) !== (upperOwner.file.order ?? 0) + 1;
      if (gap) {
        at += 1;
        continue;
      }
      const seamMsg = stage('seamCheck', `${upperPage.name} ↔ ${lowerPage.name}`);
      setProgress(seamMsg);
      setBatchProgress({
        fraction: 0.92,
        label: 'در حال بررسی متن مرز صفحه‌ها…',
        detail: seamMsg,
      });
      try {
        const seam = await (await call('/api/batch/seam', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({upper: upperPage.jobId, lower: lowerPage.jobId}),
        }, 'بررسی مرز')).json();
        if (!seam.join) {
          at += 1;
          continue;
        }
        if (!upperOwner || !lowerOwner) throw Error('ترتیب صفحه‌ها پیدا نشد.');
        const buildMsg = stage('seamBuild', `${upperPage.name} ↔ ${lowerPage.name}`);
        setProgress(buildMsg);
        setBatchProgress({
          fraction: 0.95,
          label: 'در حال ساخت و خواندن نوار مرزی…',
          detail: buildMsg,
        });
        const cut = await (await call('/api/batch/stitch', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({upper: upperPage.jobId, lower: lowerPage.jobId}),
        }, 'ساخت نوار مرزی')).json();
        setProgress(stage('seamOcr', `${upperPage.name} ↔ ${lowerPage.name}`));
        await retrying('OCR نوار مرزی', () => call(`/api/jobs/${cut.seam.jobId}/ocr?filter_slanted=${filterSlanted}`, {method: 'POST'}, 'OCR نوار مرزی'));
        const upperNew = await loadPage(cut.upper.jobId, upperPage.name, cut.upper.height);
        const seamNew = await loadPage(cut.seam.jobId, `${upperPage.name} ↔ ${lowerPage.name} (مرز)`, cut.seam.height);
        const lowerNew = await loadPage(cut.lower.jobId, lowerPage.name, cut.lower.height);
        found.splice(at, 2, upperNew, seamNew, lowerNew);
        upperOwner.file.pieces.splice(upperOwner.at, 1,
          {jobId: cut.upper.jobId, top: 0, bottom: cut.upper.height},
          {jobId: cut.seam.jobId, top: cut.seam.upperPart[0], bottom: cut.seam.upperPart[1]});
        const lowerNow = ownerOf(lowerPage.jobId);   // پس از برش بالایی ممکن است جایش جابه‌جا شده باشد
        if (!lowerNow) throw Error('ترتیب صفحه‌ها پیدا نشد.');
        lowerNow.file.pieces.splice(lowerNow.at, 1,
          {jobId: cut.seam.jobId, top: cut.seam.lowerPart[0], bottom: cut.seam.lowerPart[1]},
          {jobId: cut.lower.jobId, top: 0, bottom: cut.lower.height});
        joinedCount += 1;
        // دو کار اصلیِ قبلی دیگر لازم نیستند.
        void fetch(`/api/jobs/${upperPage.jobId}`, {method: 'DELETE'}).catch(() => undefined);
        void fetch(`/api/jobs/${lowerPage.jobId}`, {method: 'DELETE'}).catch(() => undefined);
        at += 2;   // نوار مرزی را رد کن؛ مرز بعدی از برشِ پایینی شروع می‌شود
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'خطا';
        // صفحه‌هایی با عرض متفاوت یا ارتفاع کوتاه برای نوار مرزی طبیعی هستند و خطای واقعی نیستند.
        const isBenign = reason.includes('عرض دو صفحه') || reason.includes('کوتاه است') || reason.includes('409');
        if (!isBenign) errors.push(`مرز ${upperPage.name}: ${reason}`);
        at += 1;
      }
    }
    return joinedCount;
  }

  function finishExtract(found: BatchPage[], fileList: BatchFile[], failed: FailedFile[], errors: string[], joined: number) {
    found.forEach((entry, index) => {entry.page = index + 1;});
    setOutFiles(fileList);
    setPages(found);   // فقط وقتی همهٔ تصویرها خوانده شدند نشان داده می‌شود
    setFailedFiles(failed);
    setBusy(null);
    setCancelPending(false);
    setProgress('');
    setBatchProgress({fraction: 0, label: '', detail: ''});
    const parts = [`متن ${found.length} صفحه آماده است`];
    if (joined) parts.push(`${joined} مرز با متنِ بریده جدا و یک‌تکه پردازش می‌شود`);
    if (failed.length) parts.push(`${failed.length} فایل خوانده نشد (دکمهٔ «تلاش دوباره برای فایل‌های ناموفق» را بزنید؛ بقیه دست‌نخورده می‌مانند)`);
    if (errors.length) parts.push(`خطاها: ${errors.join(' | ')}`);
    setMessage(parts.join('؛ ') + '.');
    if (found.length > 0 && failed.length === 0 && errors.length === 0) {
      setBatchStep(2);
    }
  }

  async function extractSources(sources: Array<{file?: File; path?: string; name: string}>) {
    if (!sources.length || busy) return;
    setMessage('');
    cancel.current = false;
    runJobIdsRef.current = [];
    setCancelPending(false);
    setBusy('extract');
    setPages([]);
    setTranslated('');
    const total = sources.length;
    setBatchProgress({
      fraction: 0.02,
      label: `در حال آماده‌سازی برای خواندن ${total.toLocaleString('fa-IR')} تصویر…`,
      detail: stage('upload', `فایل ۱ از ${total} · ${sources[0].name}`),
    });
    const found: BatchPage[] = [];
    const fileList: BatchFile[] = [];
    const failed: FailedFile[] = [];
    const errors: string[] = [];
    for (let index = 0; index < sources.length; index += 1) {
      if (cancel.current) break;
      try {
        await extractOne(sources[index], index, found, fileList, `فایل ${index + 1} از ${sources.length} ·`, sources.length);
      } catch (error) {
        if (sources[index].file) {
          failed.push({file: sources[index].file!, order: index, error: error instanceof Error ? error.message : 'خطا'});
        } else {
          errors.push(`${sources[index].name}: ${error instanceof Error ? error.message : 'خطا'}`);
        }
      }
    }
    function handleCancelCleanup() {
      setBusy(null);
      setCancelPending(false);
      setProgress('');
      setBatchProgress({fraction: 0, label: '', detail: ''});
      setPages([]);
      setOutFiles([]);
      setTranslated('');
      setMessage('عملیات استخراج متن متوقف شد.');
      showToast('پردازش لغو شد و خروجی‌های موقت پاکسازی شدند.');
      const runJobIds = Array.from(new Set(runJobIdsRef.current.filter(Boolean)));
      if (runJobIds.length > 0) {
        void Promise.allSettled(
          runJobIds.map(id => fetch(`/api/jobs/${encodeURIComponent(id)}`, {method: 'DELETE'}).catch(() => undefined)),
        );
      }
    }
    if (cancel.current) {
      handleCancelCleanup();
      return;
    }
    setBatchProgress({
      fraction: 0.95,
      label: 'در حال بررسی متن مرز صفحه‌ها…',
      detail: stage('seamCheck', ''),
    });
    const joined = await seamPass(found, fileList, errors);
    if (cancel.current) {
      handleCancelCleanup();
      return;
    }
    setBatchProgress({
      fraction: 1,
      label: 'استخراج متن به پایان رسید.',
      detail: '',
    });
    finishExtract(found, fileList, failed, errors, joined);
  }

  async function extract() {
    await extractSources(files.map(f => ({file: f, name: f.name})));
  }

  async function extractFromFolder() {
    await extractSources(folderFiles.map(f => ({path: f.path, name: f.name})));
  }

  /** استخراج از پوشهٔ چپتر اگر تصویری دارد، وگرنه از تصویرهای دستی انتخاب‌شده. */
  function startProcessing() {
    if (activeChapter?.sourcePath && folderFiles.length > 0) {
      void extractFromFolder();
    } else {
      void extract();
    }
  }

  /** فقط فایل‌هایی که خوانده نشدند (مثلاً حافظهٔ کم) دوباره خوانده و سر جای خودشان در فصل گذاشته می‌شوند. */
  async function retryFailedFiles() {
    if (!failedFiles.length || busy) return;
    cancel.current = false;
    setCancelPending(false);
    setBusy('extract');
    const total = failedFiles.length;
    setBatchProgress({
      fraction: 0.05,
      label: `در حال تلاش دوباره برای خواندن ${total.toLocaleString('fa-IR')} تصویر ناموفق…`,
      detail: '',
    });
    const found = [...pages];
    const fileList = outFiles.map(file => ({...file, pieces: [...file.pieces]}));
    const stillFailed: FailedFile[] = [];
    const errors: string[] = [];
    for (let at = 0; at < failedFiles.length; at += 1) {
      const item = failedFiles[at];
      if (cancel.current) {
        stillFailed.push(item);
        continue;
      }
      const fresh: BatchPage[] = [];
      const freshFiles: BatchFile[] = [];
      try {
        await extractOne(
          item.file,
          item.order,
          fresh,
          freshFiles,
          `تلاش دوباره ${at + 1} از ${failedFiles.length} ·`,
          total,
        );
      } catch (error) {
        stillFailed.push({...item, error: error instanceof Error ? error.message : 'خطا'});
        continue;
      }
      if (cancel.current) {
        stillFailed.push(item);
        continue;
      }
      // سر جای درست: بعد از آخرین صفحهٔ نزدیک‌ترین فایلِ قبلی‌اش.
      const before = fileList.filter(file => (file.order ?? 0) < item.order)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).pop();
      let position = 0;
      if (before) {
        const lastJob = before.pieces[before.pieces.length - 1].jobId;
        position = found.findIndex(entry => entry.jobId === lastJob) + 1;
      }
      found.splice(position, 0, ...fresh);
      fileList.push(...freshFiles);
    }
    if (cancel.current) {
      setFailedFiles(stillFailed);
      setBusy(null);
      setCancelPending(false);
      setProgress('');
      setBatchProgress({fraction: 0, label: '', detail: ''});
      setMessage('عملیات متوقف شد.');
      return;
    }
    fileList.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const joined = await seamPass(found, fileList, errors);
    finishExtract(found, fileList, stillFailed, errors, joined);
  }

  /** اجرای دسته‌ای: همهٔ صفحه‌ها یا فقط صفحه‌های داده‌شده (تلاش دوباره/اجرای هدفمند).
   *
   * شروعِ صریحِ پاک‌سازی/درج همیشه همهٔ صفحه‌ها را می‌گیرد؛ حتی صفحه‌هایی که کادرشان
   * دستی ویرایش شده است، چون کاربر خودش دکمه را زده و منتظر بازسازی کل چپتر است.
   * کادرِ ویرایش‌شده فقط در صفحه‌ها نشان داده می‌شود، نه در انتخاب هدف اجرا.
   */
  async function run(only?: string[], phase: 'clean' | 'render' | 'full' = 'full') {
    if (busy || !pages.length) return;
    setMessage('');
    if (phase === 'clean') setRenderDone(false);
    const targetIds = only;
    const targets = pages.filter(page => !targetIds || targetIds.includes(page.jobId));
    const parts = splitBatchText(translated);
    cancel.current = false;
    setCancelPending(false);
    setBusy('apply');
    // صفحه‌هایی که ویرایش کادر ندارند از پاک‌سازی/درج همین اجرا جا می‌مانند، ولی ترجمه‌ای
    // که کاربر در همین مرحله چسبانده باید ذخیره شود؛ وگرنه با یک اجرای هدفمند از دست می‌رود.
    await saveSkippedTranslations(pages, targetIds, parts, promoAction);
    let ok = 0;
    let bad = 0;
    const phaseTitle = phase === 'clean' ? 'پاک‌سازی' : phase === 'render' ? 'درج ترجمه' : 'پاک‌سازی و درج ترجمه';
    setBatchProgress({
      fraction: 0.02,
      label: `در حال ${phaseTitle} صفحات…`,
      detail: `صفحه ۱ از ${targets.length}`,
    });
    for (let at = 0; at < targets.length; at += 1) {
      if (cancel.current) break;
      const page = targets[at];
      currentRunningJobId.current = page.jobId;
      const index = pages.findIndex(entry => entry.jobId === page.jobId);
      const tag = `${at + 1} از ${targets.length} · ${page.name}`;
      const frac = at / Math.max(1, targets.length);
      setBatchProgress({
        fraction: frac,
        label: `در حال ${phaseTitle} — صفحه ${(at + 1).toLocaleString('fa-IR')} از ${targets.length.toLocaleString('fa-IR')}…`,
        detail: tag,
      });
      if (isPlainPage(page)) {
        update(index, {state: 'done', noText: true, error: undefined});
        ok += 1;
        continue;
      }
      update(index, {state: 'running', error: undefined});
      try {
        const text = parts.get(page.page);
        if (text === undefined || !text.trim()) {
          // اگر زیر تیتر متنی نوشته نشده باشد یا صفحه در ترجمه نیامده باشد:
          update(index, {state: 'done', noText: true, error: undefined});
          ok += 1;
          continue;
        }

        // ۱. همیشه ترجمهٔ صفحه را در سرور ذخیره و همگام می‌کنیم (هم پاک‌سازی و هم درج ترجمه به translations.json نیاز دارند)
        const saveMsg = stage('save', tag);
        setProgress(saveMsg);
        setBatchProgress({
          fraction: frac + (0.5 / targets.length) * 0.2,
          label: `در حال ثبت ترجمه — صفحه ${(at + 1).toLocaleString('fa-IR')} از ${targets.length.toLocaleString('fa-IR')}…`,
          detail: saveMsg,
        });

        const saveResult = await savePageTranslation(page, text, promoAction);

        // اگر کاربر تمام شماره‌های این صفحه را خالی گذاشته باشد (مثلاً همه تابلو یا پلیس بوده و معنی داده نشده):
        const hasTranslations = Object.keys(saveResult?.translations || {}).length > 0;
        if (!hasTranslations) {
          update(index, {state: 'done', noText: true, error: undefined});
          ok += 1;
          continue;
        }

        // ۲. آیا پاک‌سازی نیاز است؟
        let needClean = phase === 'clean' || phase === 'full';
        if (!needClean && phase === 'render') {
          try {
            const artRes = await call(`/api/jobs/${page.jobId}/artifacts`, undefined, 'بررسی وضعیت خروجی‌ها');
            const art = await artRes.json();
            if (!art.clean) {
              needClean = true;
            }
          } catch {
            needClean = true;
          }
        }

        const executeClean = async () => {
          const cleanMsg = stage('clean', tag);
          setProgress(cleanMsg);
          setBatchProgress({
            fraction: frac + (0.5 / targets.length) * 0.8,
            label: `در حال پاک‌سازی — صفحه ${(at + 1).toLocaleString('fa-IR')} از ${targets.length.toLocaleString('fa-IR')}…`,
            detail: cleanMsg,
          });
          await retrying('پاک‌سازی', () => call(`/api/jobs/${page.jobId}/clean`, {method: 'POST'}, 'پاک‌سازی'));
        };

        if (needClean) {
          await executeClean();
        }

        // ۳. درج ترجمه
        if (phase === 'render' || phase === 'full') {
          const renderMsg = stage('render', tag);
          setProgress(renderMsg);
          setBatchProgress({
            fraction: frac + (0.5 / targets.length) * 1.0,
            label: `در حال درج ترجمه — صفحه ${(at + 1).toLocaleString('fa-IR')} از ${targets.length.toLocaleString('fa-IR')}…`,
            detail: renderMsg,
          });

          const executeRender = async () => {
            await retrying('درج ترجمه', () => call(`/api/jobs/${page.jobId}/render`, {method: 'POST'}, 'درج ترجمه'));
          };

          try {
            await executeRender();
          } catch (renderErr) {
            // در صورتی که پاک‌سازی قبلی با ترجمهٔ جدید مطابقت نداشت (۴۰۹)، پاک‌سازی را خودکار انجام داده و مجدد رندر می‌کنیم
            if (renderErr instanceof HttpError && renderErr.status === 409 && renderErr.message.includes('پاک‌سازی')) {
              await executeClean();
              await executeRender();
            } else {
              throw renderErr;
            }
          }
        }
        update(index, {state: 'done', error: undefined});
        markGeometry(page.jobId, false);
        ok += 1;
      } catch (error) {
        if ((error instanceof HttpError || error instanceof TranslationSaveError) && error.status === 409) {
          setConflictPage({page, index});
          update(index, {state: 'failed', error: 'منبع ترجمه این صفحه عوض شده است؛ متن را مرور و دوباره ذخیره کنید.'});
        } else {
          update(index, {state: 'failed', error: error instanceof Error ? error.message : 'خطا'});
        }
        bad += 1;
      }
    }
    currentRunningJobId.current = null;
    setBusy(null);
    setCancelPending(false);
    setProgress('');
    setBatchProgress({fraction: 0, label: '', detail: ''});
    if (ok > 0) {
      setChapterVersion(Date.now());
    }
    if (cancel.current) {
      setMessage(`عملیات متوقف شد (${ok} صفحه تکمیل شده بود).`);
      setBatchStep(prev => (prev === 3 ? 2 : prev));
      return;
    }
    setMessage(bad
      ? `${ok} صفحه پردازش شد و ${bad} صفحه ناموفق ماند؛ کنار هر صفحهٔ ناموفق دکمهٔ «تلاش دوباره» هست.`
      : '');
    if (ok > 0) {
      if (phase === 'clean' || phase === 'full') setCleanDone(true);
      if (phase === 'render' || phase === 'full') setRenderDone(true);
      if (phase === 'full') setBatchStep(4);
    }
  }

  async function exportZip(layout: 'flat' | 'site' = 'flat') {
    const ready = pages.filter(p => p.state === 'done');
    if (!ready.length || busy) return;
    // الگوی سایت: هر چپتر یک پوشه با شمارهٔ چپتر و تصاویر 001، 002 …
    const folder = layout === 'site' ? String(activeChapter?.chapterNumber ?? 1) : '';
    setBusy('export');
    const zipMsg = stage('zip', `${outFiles.length} فایل`);
    setProgress(zipMsg);
    setBatchProgress({
      fraction: 0.05,
      label: 'در حال ساخت فایل ZIP خروجی…',
      detail: zipMsg,
    });
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const progressTimer = window.setInterval(() => {
      setBatchProgress(prev => {
        if (prev.fraction >= 0.92) return prev;
        const next = prev.fraction + (0.92 - prev.fraction) * 0.09;
        return {...prev, fraction: next};
      });
    }, 250);
    try {
      const response = await call('/api/batch/export/stage', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        signal: controller.signal,
        body: JSON.stringify({
          items: outFiles
            .filter(file => file.pieces.every(piece => pages.find(p => p.jobId === piece.jobId)?.state === 'done'))
            .map(file => {
              const plain = (jobId: string) => {
                const owner = pages.find(p => p.jobId === jobId);
                return owner ? isPlainPage(owner) : false;
              };
              if (file.pieces.length === 1 && file.pieces[0].top === 0) {
                return plain(file.pieces[0].jobId)
                  ? {jobId: file.pieces[0].jobId, name: file.name, source: true}
                  : {jobId: file.pieces[0].jobId, name: file.name};
              }
              return {
                jobId: file.pieces[0].jobId, name: file.name,
                pieces: file.pieces.map(piece => (plain(piece.jobId) ? {...piece, source: true} : piece)),
              };
            }),
          quality: WEBP_QUALITY,
          ...(folder ? {folder} : {}),
        }),
      }, 'ساخت ZIP');
      setBatchProgress(prev => ({...prev, fraction: 1.0}));
      const staged = await response.json() as {url?: string; exportId?: string; stale?: string[]; warnings?: string[]};
      const chNum = activeChapter?.chapterNumber;
      const asciiName = (activeChapter?.name || '').replace(/[^A-Za-z0-9 ._()-]+/g, '').trim();
      const archiveName = chNum != null
        ? `Chapter ${chNum}.zip`
        : (asciiName ? `${asciiName}.zip` : 'Chapter 1.zip');
      const baseExportUrl = staged.url || `/api/batch/export/file/${staged.exportId}.zip`;
      const sep = baseExportUrl.includes('?') ? '&' : '?';
      downloadUrl(`${baseExportUrl}${sep}filename=${encodeURIComponent(archiveName)}`, archiveName);
      setZipDone(true);
      const stateOf = (jobId: string) => pages.find(p => p.jobId === jobId)?.state;
      const skipped = outFiles.filter(file => !file.pieces.every(piece => stateOf(piece.jobId) === 'done'));
      const stale = staged.stale ?? [];
      const notes: string[] = [];
      if (stale.length) {
        // یک صفحهٔ قدیمی/بدون درج دیگر کل خروجی را نمی‌شکند؛ فقط یادآوری می‌شود.
        const names = stale.slice(0, 5).join('، ') + (stale.length > 5 ? ' …' : '');
        notes.push(`${stale.length} صفحه تازه نبود و نسخهٔ موجودش در ZIP آمد (${names})؛ برای دقت بیشتر «درج دوبارهٔ ترجمه» را بزنید.`);
      }
      if (skipped.length) {
        notes.push(`${skipped.length} فایل به‌خاطر صفحهٔ ناموفق در ZIP نیست: ${skipped.map(file => file.name).join('، ')}. ابتدا «تلاش دوباره» را بزنید.`);
      }
      // سقف‌های سایت (۵۰۰ تصویر / ۲۰۰ مگابایت در هر ZIP) را سرور بررسی می‌کند.
      for (const warning of staged.warnings ?? []) notes.push(warning);
      if (notes.length) setMessage(notes.join(' '));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setMessage(error instanceof Error ? error.message : 'دانلود ناموفق بود.');
      }
    } finally {
      window.clearInterval(progressTimer);
      if (exportAbortRef.current === controller) exportAbortRef.current = null;
      setBusy(null);
      setProgress('');
      setBatchProgress({fraction: 0, label: '', detail: ''});
    }
  }

  async function copyPrompt(withPrompt = true) {
    const template = (customPrompt || getStoredPromptTemplate() || prompt || DEFAULT_TRANSLATION_PROMPT).trim();
    let basePrompt = template;
    if (!basePrompt.includes(PROMO_RULES[promoAction])) {
      if (basePrompt.includes('- پرانتز لحن را در پاسخ تکرار نکن')) {
        basePrompt = basePrompt.replace(
          '- پرانتز لحن را در پاسخ تکرار نکن',
          `${PROMO_RULES[promoAction]}\n- پرانتز لحن را در پاسخ تکرار نکن`,
        );
      } else {
        basePrompt = `${basePrompt}\n\n${PROMO_RULES[promoAction]}`;
      }
    }
    const payload = withPrompt ? `${basePrompt}${BATCH_PROMPT_NOTE}\n\nمتن:\n${combined}` : combined;
    const ok = await copyToClipboard(payload);
    if (!ok) {
      setMessage('کپی در کلیپ‌بورد ممکن نشد؛ متن را دستی از کادر زیر انتخاب و کپی کنید.');
      return;
    }
    setCopied(withPrompt ? 'prompt' : 'text');
    setMessage(withPrompt
      ? 'پرامپت و متن همهٔ صفحه‌ها کپی شد؛ در هوش مصنوعی بچسبانید.'
      : 'متن استخراج‌شدهٔ همهٔ صفحه‌ها کپی شد.');
    if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      setCopied(null);
      setMessage('');
    }, 2500);
  }

  const syncTextareaToPage = useCallback((
    textarea: HTMLTextAreaElement | null,
    text: string,
    activePage: number
  ) => {
    if (!textarea || !text) return;
    const lineMap = findPageLineOffsets(text);
    const lineIdx = findNearestLineForPage(lineMap, activePage);
    if (typeof lineIdx !== 'number') return;
    const totalLines = text.split(/\r?\n/).length;
    textarea.scrollTop = getTextareaLineScrollTop(
      textarea,
      text,
      lineIdx,
      totalLines,
      lineMap.values()
    );
  }, []);

  const syncTextareasToCurrentImage = useCallback(() => {
    if (!syncScroll || !imageScrollRef.current) return;
    const container = imageScrollRef.current;

    const itemOffsets: Array<{page: number; top: number; height: number}> = [];
    pages.forEach(p => {
      const el = pageRefs.current.get(p.page);
      if (el) {
        itemOffsets.push({
          page: p.page,
          top: el.offsetTop - container.offsetTop,
          height: el.offsetHeight,
        });
      }
    });

    const activePage = findActivePageFromImageScroll(container.scrollTop, itemOffsets);
    if (!activePage) return;

    syncTextareaToPage(persianTextRef.current, translated, activePage);
    syncTextareaToPage(englishTextRef.current, combined, activePage);
  }, [syncScroll, pages, translated, combined, syncTextareaToPage]);

  // همگام‌سازی فوری پس از پیست کردن ترجمهٔ فارسی با تصویر فعال فعلی
  useEffect(() => {
    if (!pendingPasteSyncRef.current) return;
    pendingPasteSyncRef.current = false;
    if (!syncScroll) return;
    const raf = window.requestAnimationFrame(() => {
      syncTextareasToCurrentImage();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [translated, syncScroll, syncTextareasToCurrentImage]);

  useEffect(() => {
    return () => {
      if (imageScrollRafRef.current !== null) {
        window.cancelAnimationFrame(imageScrollRafRef.current);
      }
    };
  }, []);

  // اسکرول از سمت تصاویر به سمت متن‌ها (بدون قفل ۸۰ میلی‌ثانیه‌ای تا آخرین موقعیت اسکرول هرگز از دست نرود)
  const handleImageScroll = () => {
    if (!syncScroll || !imageScrollRef.current) return;
    if (imageScrollRafRef.current !== null) {
      window.cancelAnimationFrame(imageScrollRafRef.current);
    }
    imageScrollRafRef.current = window.requestAnimationFrame(() => {
      imageScrollRafRef.current = null;
      syncTextareasToCurrentImage();
    });
  };

  // اسکرول از سمت متن‌ها به سمت تصاویر
  const handleTextScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    if (!syncScroll || isSyncingRef.current || !imageScrollRef.current) return;
    const textarea = e.currentTarget;
    const isPersian = textarea === persianTextRef.current;
    const text = isPersian ? translated : combined;
    if (!text) return;

    const lineMap = findPageLineOffsets(text);
    const totalLines = text.split(/\r?\n/).length;
    const activePage = findActivePageFromTextScroll(
      textarea.scrollTop,
      textarea.scrollHeight,
      textarea.clientHeight,
      lineMap,
      totalLines
    );

    if (!activePage) return;

    const targetEl = pageRefs.current.get(activePage);
    if (targetEl && imageScrollRef.current) {
      isSyncingRef.current = true;
      const targetTop = targetEl.offsetTop - imageScrollRef.current.offsetTop;
      imageScrollRef.current.scrollTo({
        top: targetTop,
        behavior: 'smooth',
      });

      const otherRef = isPersian ? englishTextRef : persianTextRef;
      const otherText = isPersian ? combined : translated;
      syncTextareaToPage(otherRef.current, otherText, activePage);

      window.setTimeout(() => {
        isSyncingRef.current = false;
      }, 100);
    }
  };

  const renderManualToolbar = () => (
    <div className="manual-toolbar" role="toolbar" aria-label="ابزارهای پاک‌سازی و ترمیم دستی">
      <span className="manual-toolbar-label">ترمیم دستی:</span>
      {!activeSelection && (manualTool === 'none' || manualTool === 'brush') && (
      <button
        type="button"
        className={`ghost small ${manualTool === 'brush' ? 'is-active' : ''}`}
        onClick={() => {
          setManualTool(manualTool === 'brush' ? 'none' : 'brush');
          setActiveSelection(null);
          setClearSignal(c => c + 1);
        }}
        title="رنگ‌آمیزی آزاد روی متن‌ها و واترمارک‌های جا مانده"
      >
        🖌️ قلم‌مو
      </button>
      )}
      {!activeSelection && (manualTool === 'none' || manualTool === 'box') && (
      <button
        type="button"
        className={`ghost small ${manualTool === 'box' ? 'is-active' : ''}`}
        onClick={() => {
          setManualTool(manualTool === 'box' ? 'none' : 'box');
          setActiveSelection(null);
          setClearSignal(c => c + 1);
        }}
        title="کشیدن کادر مستطیلی دور واترمارک"
      >
        🔲 کادر انتخابی
      </button>
      )}
      {!activeSelection && (manualTool === 'none' || manualTool === 'patch') && (
      <button
        type="button"
        className={`ghost small ${manualTool === 'patch' ? 'is-active' : ''}`}
        onClick={() => {
          setManualTool(manualTool === 'patch' ? 'none' : 'patch');
          setActiveSelection(null);
          setClearSignal(c => c + 1);
        }}
        title="الگوبرداری از یک کادر تمیز و الصاق روی واترمارک/متن"
      >
        🩹 وصله (الگوبرداری)
      </button>
      )}
      {!activeSelection && (manualTool === 'none' || manualTool === 'text') && (
      <button
        type="button"
        className={`ghost small ${manualTool === 'text' ? 'is-active' : ''}`}
        onClick={() => {
          setManualTool(manualTool === 'text' ? 'none' : 'text');
          setActiveSelection(null);
          setClearSignal(c => c + 1);
        }}
        title="درج دستی متن فارسی با فونت و اندازه دلخواه روی تصویر"
      >
        ✍️ درج متن
      </button>
      )}
      {!activeSelection && manualTool === 'brush' && (
        <label className="manual-brush-slider">
          اندازه:
          <input
            type="range"
            min="10"
            max="100"
            value={brushSize}
            onChange={e => setBrushSize(Number(e.target.value))}
          />
          <span>{brushSize}px</span>
        </label>
      )}
      {manualTool === 'text' && (
        <div className="manual-text-panel" role="group" aria-label="تنظیمات درج متن" style={{display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: '8px', flex: '1 1 100%', width: '100%', padding: '6px 10px'}}>
          <div className="manual-text-row" style={{flex: '0 1 32%', minWidth: '180px'}}>
            <textarea
              className="manual-text-input"
              placeholder="متن فارسی دیالوگ را اینجا بنویسید..."
              value={customText}
              onChange={e => setCustomText(e.target.value)}
              rows={1}
              dir="rtl"
              style={{minHeight: '32px', resize: 'vertical'}}
            />
          </div>
          <div className="manual-text-controls" style={{flex: '1 1 64%', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px'}}>
            <div className="manual-text-group">
              <label>فونت:</label>
              <FontSelect
                fonts={fontsList}
                value={customFontId}
                onChange={setCustomFontId}
                autoLabel="پیش‌فرض (وزیرمتن)"
                ariaLabel="فونت متن دستی"
                className="manual-text-select"
              />
            </div>
            <div className="manual-text-group">
              <label>اندازه:</label>
              <button
                type="button"
                className="ghost small"
                onClick={() => setCustomFontSize(s => Math.max(10, s - 2))}
              >−</button>
              <input
                type="number"
                min={10}
                max={100}
                value={customFontSize}
                onChange={e => {
                  const val = parseInt(e.target.value, 10);
                  if (!Number.isNaN(val)) {
                    setCustomFontSize(Math.max(10, Math.min(100, val)));
                  }
                }}
                aria-label="اندازه فونت"
                className="manual-text-size-val"
                style={{width: '48px', textAlign: 'center', padding: '2px 4px', borderRadius: '4px', border: '1px solid rgba(255,255,255,0.2)', background: 'rgba(15,23,42,0.7)', color: '#fff'}}
              />
              <button
                type="button"
                className="ghost small"
                onClick={() => setCustomFontSize(s => Math.min(100, s + 2))}
              >+</button>
            </div>
            <div className="manual-text-group">
              <label>رنگ:</label>
              <button
                type="button"
                className={`ghost small${customColor === '#141414' && customStroke ? ' is-active' : ''}`}
                onClick={() => { setCustomColor('#141414'); setCustomStroke(true); }}
                title="مشکی با هاله سفید (استاندارد کمیک)"
              >
                مشکی/سفید
              </button>
              <button
                type="button"
                className={`ghost small${customColor === '#ffffff' && customStroke ? ' is-active' : ''}`}
                onClick={() => { setCustomColor('#ffffff'); setCustomStroke(true); }}
                title="سفید با هاله مشکی"
              >
                سفید/مشکی
              </button>
              <button
                type="button"
                className={`ghost small${customColor === '#141414' && !customStroke ? ' is-active' : ''}`}
                onClick={() => { setCustomColor('#141414'); setCustomStroke(false); }}
                title="مشکی خالص"
              >
                مشکی خالص
              </button>
            </div>
            <div className="manual-text-group">
              <label>چیدمان:</label>
              <button
                type="button"
                className={`ghost small${customAlign === 'right' ? ' is-active' : ''}`}
                onClick={() => setCustomAlign('right')}
              >
                راست‌چین
              </button>
              <button
                type="button"
                className={`ghost small${customAlign === 'center' ? ' is-active' : ''}`}
                onClick={() => setCustomAlign('center')}
              >
                وسط‌چین
              </button>
            </div>
          </div>
        </div>
      )}
      {activeSelection && (
        <div className="manual-action-pill">
          <span style={{fontSize: '12px', color: '#00ffcc', fontWeight: 600}}>
            {activeSelection.pageName || 'ناحیه انتخاب‌شده'}:
          </span>
          <button
            type="button"
            className="primary small"
            onClick={handleExecuteClean}
            style={{padding: '3px 10px', fontSize: '12px'}}
          >
            {activeSelection.tool === 'patch'
              ? '✨ اعمال وصله'
              : activeSelection.tool === 'text'
              ? '✨ درج متن'
              : '✨ پاک‌سازی این بخش'}
          </button>
          <button
            type="button"
            className="ghost small"
            onClick={() => {
              setActiveSelection(null);
              setClearSignal(c => c + 1);
            }}
            style={{padding: '3px 8px', fontSize: '12px'}}
          >
            ✕ لغو
          </button>
        </div>
      )}
      {(pendingManualCount > 0 || manualStatus) && (
        <span style={{fontSize: '11px', color: '#00ffcc', marginInlineStart: '6px'}}>
          {pendingManualCount > 0 ? `در حال پردازش (${pendingManualCount})…` : manualStatus}
        </span>
      )}
    </div>
  );

  return (
    <div
      className={`layout${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}
      aria-label="پردازش دسته‌ای"
      style={visible ? undefined : {display: 'none'}}
    >
      {/* ستون راست: هشت مرحلهٔ پروژه و (فقط در محیط پردازش) راهنمای کد مرحله‌ها */}
      {!sidebarCollapsed && (
        <aside className="sidebar" aria-label="مراحل پردازش دسته‌ای">
          <div className="batch-sidebar-header" style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px'}}>
            <span style={{fontWeight: 700, fontSize: '13px', color: '#94a3b8'}}>مراحل پروژه</span>
            <button
              type="button"
              className="sidebar-toggle-btn"
              onClick={() => setSidebarCollapsed(true)}
              title="مخفی‌سازی ستون مراحل (نمای تمام‌عرض)"
            >
              ▶ نمای تمام‌عرض
            </button>
          </div>
          <ol className="wizard-steps" aria-label="مراحل کار">
            {projectStepRows.map(row => (
              <li key={row.item.stepNum}>
                <button
                  type="button"
                  className={`step-item is-${row.state}`}
                  onClick={() => handleProjectStepClick(row)}
                  disabled={!row.canGo}
                  aria-current={row.state === 'current' ? 'step' : undefined}
                  title={row.state === 'locked' ? 'برای باز شدن این مرحله، مرحلهٔ قبل را کامل کنید' : row.item.title}
                >
                  <span className="step-index">{row.state === 'done' ? '✓' : row.item.stepNum}</span>
                  <span className="step-title">{row.item.title}</span>
                </button>
              </li>
            ))}
          </ol>

          {/* کدهای مرحله فقط وقتی معنا دارند که پردازشی در جریان باشد. */}
          {prepStep === 4 && (
            <details className="batch-legend">
              <summary>راهنمای کد مرحله‌ها</summary>
              <ul>
                {(Object.keys(STAGES) as (keyof typeof STAGES)[]).map(key => (
                  <li key={key}><b dir="ltr">{STAGES[key][0]}</b> {STAGES[key][1]}</li>
                ))}
              </ul>
            </details>
          )}
        </aside>
      )}

      {/* ستون چپ: کارت مرحلهٔ جاری */}
      <section className="workspace" aria-label="محیط پردازش دسته‌ای">
        {sidebarCollapsed && (
          <nav className="compact-step-nav" aria-label="ناوبری فشرده مراحل">
            <span style={{fontSize: '12px', color: '#94a3b8', marginInlineEnd: '4px'}}>مراحل:</span>
            {projectStepRows.map(row => (
              <button
                key={row.item.stepNum}
                type="button"
                className={`compact-step-pill ${row.state === 'current' ? 'is-current' : row.state === 'done' ? 'is-done' : ''}`}
                disabled={!row.canGo}
                style={{cursor: row.canGo ? 'pointer' : 'not-allowed', opacity: row.canGo ? 1 : 0.5}}
                onClick={() => handleProjectStepClick(row)}
                title={row.state === 'locked' ? 'برای باز شدن این مرحله، مرحلهٔ قبل را کامل کنید' : row.item.title}
              >
                {row.item.stepNum}. {row.item.title}
              </button>
            ))}
            <button
              type="button"
              className="sidebar-toggle-btn"
              style={{marginInlineStart: 'auto'}}
              onClick={() => setSidebarCollapsed(false)}
              title="نمایش ستون مراحل در کنار صفحه"
            >
              ◀ نمایش مراحل
            </button>
          </nav>
        )}

        {/* پیام‌های وضعیت عمومی */}
        {message && <p className="wizard-status" role="status">{message}</p>}

        {/* پاپ‌آپ اعلانات و هشدارها (SweetAlert/Modal سبک: با اینتر، دکمه تأیید، دکمه بستن یا کلیک بیرون بسته می‌شود) */}
        {toast && (
          <Overlay label="اعلان پیام" onBackdropClick={() => setToast('')}>
            <div
              role="alertdialog"
              aria-modal="true"
              style={{
                background: '#0f172a',
                border: '1px solid #00ffcc',
                boxShadow: '0 12px 35px rgba(0, 255, 204, 0.25)',
                borderRadius: '12px',
                padding: '24px 28px',
                maxWidth: '420px',
                width: '90%',
                margin: 'auto',
                color: '#f1f5f9',
                display: 'flex',
                flexDirection: 'column',
                gap: '16px',
                textAlign: 'center',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{fontSize: '1.6rem', color: '#00ffcc'}}>✓</div>
              <div style={{fontSize: '0.98rem', fontWeight: 600, color: '#f1f5f9'}}>
                {toast.replace(/\s*✓\s*$/, '')}
              </div>
              <div style={{display: 'flex', justifyContent: 'center', marginTop: '4px'}}>
                <button
                  type="button"
                  autoFocus
                  className="batch-btn-compact primary"
                  style={{padding: '6px 24px', height: '32px'}}
                  onClick={() => setToast('')}
                >
                  تأیید
                </button>
              </div>
            </div>
          </Overlay>
        )}

        {prepStep === 1 && (
          <div className="batch-wizard-step-container">
            <div className="batch-wizard-header">
              <h3>📁 مرحله ۱: انتخاب یا ایجاد پروژه</h3>
            </div>

            {/* ساخت پروژه جدید */}
            <div style={{background: '#14212c', border: '1px solid rgba(0,255,204,0.25)', borderRadius: '8px', padding: '14px 16px', maxWidth: '520px'}}>
              <h4 style={{margin: '0 0 10px', color: '#00ffcc', fontSize: '0.9rem'}}>✨ ایجاد پروژه جدید:</h4>
              <div style={{display: 'flex', gap: '8px', alignItems: 'center'}}>
                <input
                  type="text"
                  className="project-form-input"
                  style={{maxWidth: '260px', padding: '6px 10px', fontSize: '13px'}}
                  value={wizardNewProjectName}
                  onChange={e => setWizardNewProjectName(e.target.value)}
                  onKeyDown={async e => {
                    if (e.key === 'Enter' && wizardNewProjectName.trim()) {
                      e.preventDefault();
                      try {
                        const res = await fetch('/api/projects', {
                          method: 'POST',
                          headers: {'Content-Type': 'application/json'},
                          body: JSON.stringify({name: wizardNewProjectName.trim(), source_mode: 'folder'}),
                        });
                        if (res.ok) {
                          setWizardNewProjectName('');
                          await fetchProjectList();
                          showToast('پروژه جدید با موفقیت ساخته شد ✓');
                        }
                      } catch {}
                    }
                  }}
                />
                <button
                  type="button"
                  className="batch-btn-compact primary"
                  disabled={!wizardNewProjectName.trim()}
                  onClick={async () => {
                    try {
                      const res = await fetch('/api/projects', {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({name: wizardNewProjectName.trim(), source_mode: 'folder'}),
                      });
                      if (res.ok) {
                        setWizardNewProjectName('');
                        await fetchProjectList();
                        showToast('پروژه جدید با موفقیت ساخته شد ✓');
                      }
                    } catch {}
                  }}
                >
                  ✨ ساخت پروژه
                </button>
              </div>
            </div>

            {/* فهرست پروژه‌های موجود */}
            <div>
              <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '14px 0 8px'}}>
                <h4 style={{margin: 0, color: '#cbd5e1', fontSize: '0.92rem'}}>
                  📋 پروژه‌های موجود ({projectList.length}):
                </h4>
              </div>
              {projectListLoading ? (
                <div style={{color: '#94a3b8', fontSize: '0.85rem'}}>در حال دریافت پروژه‌ها…</div>
              ) : projectList.length === 0 ? (
                <div style={{color: '#64748b', fontSize: '0.85rem'}}>هنوز پروژه‌ای ثبت نشده است. از کادر بالا اولین پروژه را بسازید.</div>
              ) : (
                <div className="batch-wizard-grid">
                  {projectList.map(p => {
                    const isSelected = p.id === activeProjectId;
                    return (
                      <div
                        key={p.id}
                        className={`batch-project-card-item ${isSelected ? 'is-selected' : ''}`}
                        onClick={() => {
                          onActiveProjectChange?.(p.id);
                          setPrepStep(2);
                        }}
                        style={{cursor: 'pointer'}}
                      >
                        <div className="batch-project-card-title" style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
                          <span className="batch-project-card-title-name" title={p.name}>{p.name}</span>
                          <div style={{display: 'flex', alignItems: 'center', gap: '4px'}}>
                            <button
                              type="button"
                              className="icon-button"
                              title="مشخصات و آدرس پروژه"
                              aria-label={`مشخصات پروژه ${p.name}`}
                              style={{borderRadius: '50%', width: '30px', height: '30px', color: '#38bdf8'}}
                              onClick={(e) => {
                                e.stopPropagation();
                                setInfoModalProject(p);
                              }}
                            >
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <circle cx="12" cy="12" r="10" />
                                <line x1="12" y1="16" x2="12" y2="12" />
                                <line x1="12" y1="8" x2="12.01" y2="8" />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className="icon-button trash"
                              title="حذف این پروژه"
                              style={{color: '#f87171', padding: '2px 4px', borderRadius: '50%', width: '30px', height: '30px'}}
                              onClick={async (e) => {
                                e.stopPropagation();
                                if (confirm(`آیا از حذف کامل پروژه «${p.name}» مطمئن هستید؟`)) {
                                  try {
                                    const delRes = await fetch(`/api/projects/${p.id}`, {method: 'DELETE'});
                                    if (delRes.ok) {
                                      if (activeProjectId === p.id) {
                                        onActiveProjectChange?.('');
                                      }
                                      await fetchProjectList();
                                      showToast(`پروژه «${p.name}» حذف شد.`);
                                    }
                                  } catch {}
                                }
                              }}
                            >
                              🗑️
                            </button>
                          </div>
                        </div>
                        <div className="batch-project-card-meta">
                          <span>📚 {p.totalChapters ?? 0} چپتر</span>
                          {isSelected && <span style={{color: '#00ffcc', fontWeight: 'bold'}}>• فعال ★</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* مودال جمع‌وجور مشخصات و آدرس فیزیکی پروژه */}
            {infoModalProject && (
              <Overlay label="مشخصات و آدرس پروژه" onBackdropClick={() => setInfoModalProject(null)}>
                <div style={{
                  background: '#0e1726',
                  border: '1px solid #1f3b4d',
                  borderRadius: '10px',
                  padding: '20px',
                  maxWidth: '520px',
                  width: '90%',
                  margin: 'auto',
                  boxShadow: '0 10px 40px rgba(0,0,0,0.6)',
                }}>
                  <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px'}}>
                    <h3 style={{margin: 0, fontSize: '1.1rem', color: '#00ffcc'}}>
                      📁 مشخصات پروژه: {infoModalProject.name}
                    </h3>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => setInfoModalProject(null)}
                      title="بستن"
                      style={{fontSize: '16px', color: '#94a3b8'}}
                    >
                      ✕
                    </button>
                  </div>

                  <div style={{display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '0.88rem', color: '#e2e8f0'}}>
                    <div>
                      <strong style={{color: '#94a3b8'}}>مسیر فیزیکی فولدر در کامپیوتر:</strong>
                      <div style={{
                        background: '#070d19',
                        border: '1px solid rgba(255,255,255,0.1)',
                        borderRadius: '6px',
                        padding: '8px 10px',
                        marginTop: '6px',
                        fontSize: '0.82rem',
                        fontFamily: 'monospace',
                        direction: 'ltr',
                        wordBreak: 'break-all',
                        color: '#38bdf8',
                        userSelect: 'all',
                      }}>
                        {infoModalProject.storagePath || infoModalProject.sourcePath || 'در حال آماده‌سازی…'}
                      </div>
                    </div>

                    <div style={{display: 'flex', gap: '8px', marginTop: '6px'}}>
                      <button
                        type="button"
                        className="batch-btn-compact primary"
                        disabled={folderPathCopied}
                        onClick={() => {
                          const target = infoModalProject.storagePath || infoModalProject.sourcePath || '';
                          void copyFolderPath(target);
                        }}
                      >
                        {folderPathCopied ? 'کپی شد' : '📋 کپی آدرس فولدر'}
                      </button>
                      <button
                        type="button"
                        className="batch-btn-compact ghost"
                        onClick={() => setInfoModalProject(null)}
                        style={{marginInlineStart: 'auto'}}
                      >
                        بستن
                      </button>
                    </div>
                  </div>
                </div>
              </Overlay>
            )}
          </div>
        )}

        {prepStep === 2 && (
          <div className="batch-wizard-step-container">
            <div className="batch-wizard-header">
              <h3>🌐 مرحله ۲: افزودن یا دانلود چپترها ({activeProjectMeta?.name || 'پروژه'})</h3>
            </div>

            {/* گزینه‌های دانلودر یا جایگذاری دستی */}
            <div style={{display: 'flex', gap: '10px', marginBottom: '14px'}}>
              <button
                type="button"
                className={`batch-btn-compact ${wizardTab === 'crawler' ? 'primary' : 'ghost'}`}
                onClick={() => setWizardTab('crawler')}
              >
                🌐 دانلود خودکار از آدرس اینترنتی (دانلودر هوشمند)
              </button>
              <button
                type="button"
                className={`batch-btn-compact ${wizardTab === 'manual' ? 'primary' : 'ghost'}`}
                onClick={() => setWizardTab('manual')}
              >
                📂 جایگذاری دستی فولدرها در ویندوز اکسپلورر
              </button>
              <button
                type="button"
                className="batch-btn-compact ghost"
                title="مشاهده، ویرایش و ذخیرهٔ اسکریپت سایت‌های دانلودر"
                onClick={async () => {
                  setScriptError('');
                  setScriptModalOpen(true);
                  try {
                    const res = await fetch('/api/crawler/script');
                    const data = await res.json();
                    setScriptContent(String(data.content || ''));
                    setScriptPath(String(data.path || ''));
                    setScriptSites(Array.isArray(data.sites) ? data.sites : []);
                    if (data.error) setScriptError(String(data.error));
                  } catch {
                    setScriptError('دریافت اسکریپت دانلودر ناموفق بود.');
                  }
                }}
              >
                🧩 اسکریپت دانلودر
              </button>
            </div>

            {wizardTab === 'crawler' ? (
              <div className="project-crawler-box" style={{background: '#101c27'}}>
                <div className="project-form-group" style={{gap: '4px'}}>
                  <label htmlFor="wizard-crawler-url">آدرس صفحه یا چپتر مانهوا (URL):</label>
                  <input
                    id="wizard-crawler-url"
                    type="url"
                    dir="ltr"
                    className="project-form-input"
                    placeholder="https://vortexscans.org/series/shadow-slave/chapter-1"
                    value={wizardCrawlerUrl}
                    onChange={e => setWizardCrawlerUrl(e.target.value)}
                  />
                </div>

                <div className="project-crawler-options">
                  <span>محدوده دانلود:</span>
                  <label>
                    <input
                      type="radio"
                      name="wizardCrawlerMode"
                      checked={wizardCrawlerMode === 'missing'}
                      onChange={() => setWizardCrawlerMode('missing')}
                    />
                    فقط چپترهای جدید (دانلود نشده)
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="wizardCrawlerMode"
                      checked={wizardCrawlerMode === 'all'}
                      onChange={() => setWizardCrawlerMode('all')}
                    />
                    تمام چپترها
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="wizardCrawlerMode"
                      checked={wizardCrawlerMode === 'range'}
                      onChange={() => setWizardCrawlerMode('range')}
                    />
                    محدوده مشخص
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="wizardCrawlerMode"
                      checked={wizardCrawlerMode === 'single'}
                      onChange={() => setWizardCrawlerMode('single')}
                    />
                    یک چپتر مشخص
                  </label>

                  {wizardCrawlerMode === 'single' && (
                    <div className="project-range-inputs">
                      <span>شمارهٔ چپتر</span>
                      <input
                        type="number"
                        min={0}
                        step={0.1}
                        className="project-form-input"
                        value={wizardSingleChapter}
                        onChange={e => setWizardSingleChapter(Math.max(0, parseFloat(e.target.value) || 0))}
                      />
                    </div>
                  )}

                  {wizardCrawlerMode === 'range' && (
                    <div className="project-range-inputs">
                      <span>از چپتر</span>
                      <input
                        type="number"
                        min={0}
                        className="project-form-input"
                        value={wizardRangeFrom}
                        onChange={e => setWizardRangeFrom(Math.max(0, parseInt(e.target.value) || 0))}
                      />
                      <span>تا</span>
                      <input
                        type="number"
                        min={0}
                        className="project-form-input"
                        value={wizardRangeTo}
                        onChange={e => setWizardRangeTo(Math.max(0, parseInt(e.target.value) || 0))}
                      />
                    </div>
                  )}
                </div>

                {wizardStatus && (
                  <div className="project-crawler-progress">
                    ⏳ {wizardStatus}
                  </div>
                )}

                <div style={{marginTop: '12px'}}>
                  <button
                    type="button"
                    className="batch-btn-compact primary"
                    disabled={wizardBusy || !wizardCrawlerUrl.trim() || !activeProjectMeta}
                    onClick={async () => {
                      if (!activeProjectMeta) return;
                      setWizardBusy(true);
                      setWizardStatus('در حال بررسی و مپ کردن چپترها…');
                      try {
                        const singleMode = wizardCrawlerMode === 'single';
                        const mapRes = await fetch('/api/crawler/map', {
                          method: 'POST',
                          headers: {'Content-Type': 'application/json'},
                          body: JSON.stringify({
                            url: wizardCrawlerUrl.trim(),
                            series_name: activeProjectMeta.name,
                            // در حالت «یک چپتر» فقط همان صفحه مپ می‌شود، نه کل سری.
                            max_chapters: singleMode ? 1 : 500,
                          }),
                        });
                        if (!mapRes.ok) {
                          const err = await mapRes.json().catch(() => ({}));
                          throw new Error(err.detail || 'خطا در ارتباط با سایت');
                        }
                        const mapData = await mapRes.json();
                        // در حالت «یک چپتر» شمارهٔ همان چپتر از مپ خوانده و جایگزین می‌شود
                        // تا اعشار (مثل 0.5) هم درست دانلود شود.
                        let singleNumber = wizardSingleChapter;
                        if (singleMode) {
                          const mapped = (mapData.manifest?.chapters || []).find(
                            (ch: {url?: string; number?: number}) => ch.url === wizardCrawlerUrl.trim(),
                          );
                          if (mapped && typeof mapped.number === 'number') {
                            singleNumber = mapped.number;
                            setWizardSingleChapter(mapped.number);
                          }
                        }
                        setWizardStatus(`شناسایی ${mapData.chaptersCount} چپتر. در حال شروع دانلود در پس‌زمینه…`);

                        const dlRes = await fetch('/api/crawler/download', {
                          method: 'POST',
                          headers: {'Content-Type': 'application/json'},
                          body: JSON.stringify({
                            series_name: activeProjectMeta.name,
                            project_id: activeProjectMeta.id,
                            mode: singleMode ? 'range' : wizardCrawlerMode,
                            range_from: singleMode ? singleNumber : wizardRangeFrom,
                            range_to: singleMode ? singleNumber : wizardRangeTo,
                          }),
                        });
                        if (!dlRes.ok) {
                          const err = await dlRes.json().catch(() => ({}));
                          throw new Error(err.detail || 'خطا در شروع دانلود چپترها');
                        }
                        onBackgroundJobsChanged?.();
                        setWizardStatus('');
                        showToast('دانلود در پس‌زمینه آغاز شد ✓ — می‌توانید از بخش «کارها» در بالای صفحه دنبال کنید.');
                      } catch (err) {
                        setWizardStatus('');
                        showToast(err instanceof Error ? err.message : 'خطا در دانلود چپترها');
                      } finally {
                        setWizardBusy(false);
                      }
                    }}
                  >
                    {wizardBusy ? 'در حال دریافت…' : '🚀 شروع دانلود چپترها'}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{background: '#101c27', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', padding: '16px'}}>
                <p style={{margin: '0 0 10px', color: '#e2e8f0', fontSize: '0.88rem'}}>
                  شما می‌توانید چپترها را مستقیماً داخل پوشهٔ انگلیسی <code>en</code> پروژه قرار دهید. برنامه به صورت خودکار پوشهٔ متناظر در <code>fa</code> را می‌سازد و سینک می‌کند.
                </p>
                <div style={{display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap'}}>
                  <button
                    type="button"
                    className="batch-btn-compact ghost"
                    disabled={folderPathCopied}
                    onClick={() => {
                      const target = activeProjectMeta?.storagePath || activeProjectMeta?.sourcePath || '';
                      void copyFolderPath(target);
                    }}
                  >
                    {folderPathCopied ? 'کپی شد' : '📋 کپی آدرس فولدر'}
                  </button>
                  <button
                    type="button"
                    className="batch-btn-compact primary"
                    onClick={async () => {
                      if (!activeProjectId) return;
                      const res = await fetch(`/api/projects/${activeProjectId}/sync`, {method: 'POST'});
                      if (res.ok) {
                        const data = await res.json();
                        if (data.chapters) setChapters(data.chapters);
                        showToast('سینک پوشه‌ها با موفقیت انجام شد ✓');
                      }
                    }}
                  >
                    🔄 بررسی و سینک پوشه‌ها
                  </button>
                </div>
              </div>
            )}

            {/* مدال اسکریپت دانلودر: همان کدی که دانلودر اجرا می‌کند */}
            {scriptModalOpen && (
              <Overlay label="اسکریپت دانلودر" onBackdropClick={() => setScriptModalOpen(false)}>
                <div style={{
                  background: '#0e1726',
                  border: '1px solid #1f3b4d',
                  borderRadius: '10px',
                  padding: '18px',
                  maxWidth: '900px',
                  width: '94%',
                  margin: 'auto',
                  boxShadow: '0 10px 40px rgba(0,0,0,0.6)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}>
                  <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
                    <h3 style={{margin: 0, fontSize: '1.05rem', color: '#00ffcc'}}>
                      🧩 اسکریپت سایت‌های دانلودر
                    </h3>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => setScriptModalOpen(false)}
                      title="بستن"
                      style={{fontSize: '16px', color: '#94a3b8'}}
                    >
                      ✕
                    </button>
                  </div>

                  <p style={{margin: 0, color: '#94a3b8', fontSize: '0.8rem', lineHeight: 1.8}}>
                    این همان اسکریپتی است که دانلودر اجرا می‌کند. برای افزودن سایت تازه یک قاعده به
                    <code style={{margin: '0 4px'}}>SITE_RULES</code>
                    اضافه کنید و «ذخیره و اعتبارسنجی» را بزنید؛ لازم نیست داخل سورس پروژه بروید.
                    {scriptSites.length > 0 && (
                      <span style={{color: '#38bdf8'}}> سایت‌های فعلی: {scriptSites.join('، ')}</span>
                    )}
                  </p>

                  {scriptPath && (
                    <div style={{
                      background: '#070d19',
                      border: '1px solid rgba(255,255,255,0.1)',
                      borderRadius: '6px',
                      padding: '6px 10px',
                      fontSize: '0.76rem',
                      fontFamily: 'monospace',
                      direction: 'ltr',
                      wordBreak: 'break-all',
                      color: '#94a3b8',
                      userSelect: 'all',
                    }}>
                      {scriptPath}
                    </div>
                  )}

                  <textarea
                    dir="ltr"
                    spellCheck={false}
                    value={scriptContent}
                    onChange={e => setScriptContent(e.target.value)}
                    style={{
                      width: '100%',
                      height: '46vh',
                      minHeight: '260px',
                      resize: 'vertical',
                      background: '#070d19',
                      color: '#e2e8f0',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: '8px',
                      padding: '12px',
                      fontSize: '0.8rem',
                      lineHeight: 1.6,
                      fontFamily: 'Consolas, monospace',
                      tabSize: 4,
                      boxSizing: 'border-box',
                    }}
                  />

                  {scriptError && (
                    <div style={{
                      background: 'rgba(248, 113, 113, 0.12)',
                      border: '1px solid rgba(248, 113, 113, 0.35)',
                      borderRadius: '6px',
                      padding: '8px 10px',
                      color: '#fca5a5',
                      fontSize: '0.8rem',
                      direction: 'rtl',
                      wordBreak: 'break-word',
                    }}>
                      ❌ {scriptError}
                    </div>
                  )}

                  <div style={{display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center'}}>
                    <button
                      type="button"
                      className="batch-btn-compact primary"
                      disabled={scriptBusy || !scriptContent.trim()}
                      onClick={async () => {
                        setScriptBusy(true);
                        setScriptError('');
                        try {
                          const res = await fetch('/api/crawler/script', {
                            method: 'PUT',
                            headers: {'Content-Type': 'application/json'},
                            body: JSON.stringify({content: scriptContent}),
                          });
                          const data = await res.json().catch(() => ({}));
                          if (!res.ok) throw new Error(data.detail || 'ذخیرهٔ اسکریپت انجام نشد.');
                          setScriptSites(Array.isArray(data.sites) ? data.sites : []);
                          showToast('اسکریپت دانلودر ذخیره و اعتبارسنجی شد ✓');
                        } catch (err) {
                          setScriptError(err instanceof Error ? err.message : 'ذخیرهٔ اسکریپت انجام نشد.');
                        } finally {
                          setScriptBusy(false);
                        }
                      }}
                    >
                      {scriptBusy ? 'در حال ذخیره…' : '💾 ذخیره و اعتبارسنجی'}
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(scriptContent);
                          showToast('اسکریپت کپی شد ✓');
                        } catch {
                          showToast('کپی اسکریپت انجام نشد');
                        }
                      }}
                    >
                      📋 کپی اسکریپت
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={async () => {
                        setScriptError('');
                        try {
                          const res = await fetch('/api/crawler/script/reset', {method: 'POST'});
                          const data = await res.json();
                          setScriptContent(String(data.content || ''));
                          setScriptSites(Array.isArray(data.sites) ? data.sites : []);
                          if (data.error) setScriptError(String(data.error));
                          else showToast('اسکریپت به نسخهٔ پیش‌فرض بازگشت ✓');
                        } catch {
                          setScriptError('بازگردانی نسخهٔ پیش‌فرض انجام نشد.');
                        }
                      }}
                    >
                      ♻️ نسخهٔ پیش‌فرض
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      style={{marginInlineStart: 'auto'}}
                      onClick={() => setScriptModalOpen(false)}
                    >
                      بستن
                    </button>
                  </div>
                </div>
              </Overlay>
            )}

            {/* بخش نمایش وضعیت چپترهای دانلود شده / موجود در مرحله ۲ */}
            <div style={{marginTop: '20px', background: '#0a141d', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '14px'}}>
              <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px'}}>
                <span style={{fontWeight: 700, fontSize: '0.88rem', color: '#00ffcc'}}>
                  📚 چپترهای موجود در این پروژه ({chapters.length} چپتر):
                </span>
                {chapters.length > 3 && (
                  <button
                    type="button"
                    className="batch-btn-compact ghost"
                    style={{fontSize: '0.75rem', height: '24px', padding: '2px 8px'}}
                    onClick={() => setShowAllStage2Chapters(!showAllStage2Chapters)}
                  >
                    {showAllStage2Chapters ? 'بستن لیست' : `نمایش همه (${chapters.length})`}
                  </button>
                )}
              </div>

              {chapters.length === 0 ? (
                <p style={{margin: 0, color: '#94a3b8', fontSize: '0.82rem'}}>
                  هنوز هیچ چپتری در این پروژه دانلود یا ثبت نشده است. با دکمهٔ بالا می‌توانید دانلود خودکار را آغاز کنید.
                </p>
              ) : (
                <div style={{display: 'flex', flexDirection: 'column', gap: '6px'}}>
                  {(showAllStage2Chapters ? chapters : chapters.slice(0, 3)).map((ch) => {
                    const totalImgs = ch.totalPages || ch.enCount || 0;
                    const doneImgs = ch.donePages || ch.faCount || 0;
                    const isFullyDone = totalImgs > 0 && doneImgs >= totalImgs;
                    const isInProgress = (ch.step && ch.step > 1) || (doneImgs > 0 && doneImgs < totalImgs);

                    return (
                      <div
                        key={ch.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '6px 12px',
                          background: '#101c27',
                          borderRadius: '6px',
                          border: '1px solid rgba(255,255,255,0.05)',
                          fontSize: '0.84rem',
                        }}
                      >
                        <div style={{display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0}}>
                          <span style={{color: '#38bdf8', fontWeight: 600}}>
                            {chapterLabel(ch)}
                          </span>
                        </div>
                        {ch.sourceUrl && (
                          <div style={{display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1, marginInline: '12px', justifyContent: 'center'}}>
                            <span
                              dir="ltr"
                              title={ch.sourceUrl}
                              style={{
                                fontSize: '0.75rem',
                                color: '#94a3b8',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                maxWidth: '340px',
                              }}
                            >
                              {ch.sourceUrl}
                            </span>
                            <button
                              type="button"
                              className="batch-btn-compact ghost"
                              style={{fontSize: '0.7rem', padding: '1px 7px', height: '22px', flexShrink: 0}}
                              onClick={e => {
                                e.stopPropagation();
                                void copyToClipboard(ch.sourceUrl!).then(ok => {
                                  if (ok) showToast('لینک چپتر کپی شد ✓');
                                });
                              }}
                              title="کپی لینک دانلود چپتر"
                            >
                              کپی لینک
                            </button>
                          </div>
                        )}
                        <div style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
                          {isFullyDone ? (
                            <span style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              background: 'rgba(16, 185, 129, 0.15)',
                              color: '#34d399',
                              border: '1px solid rgba(16, 185, 129, 0.3)',
                            }}>
                              FA ✓
                            </span>
                          ) : isInProgress ? (
                            <span style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              background: 'rgba(245, 158, 11, 0.15)',
                              color: '#fbbf24',
                              border: '1px solid rgba(245, 158, 11, 0.3)',
                            }}>
                              FA ●
                            </span>
                          ) : (
                            <span style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              background: 'rgba(239, 68, 68, 0.15)',
                              color: '#f87171',
                              border: '1px solid rgba(239, 68, 68, 0.3)',
                            }}>
                              FA ✗
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="batch-wizard-nav-row" style={{marginTop: '20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
              <button
                type="button"
                className="batch-btn-compact ghost"
                onClick={() => setPrepStep(1)}
              >
                → بازگشت به مرحله ۱ (انتخاب پروژه)
              </button>
              <button
                type="button"
                className="batch-btn-compact primary"
                onClick={() => setPrepStep(3)}
              >
                ادامه به مرحله ۳: انتخاب چپتر کاری ←
              </button>
            </div>
          </div>
        )}

        {prepStep === 3 && (() => {
          const incompleteChapters = chapters.filter(ch => !ch.zipDone && !ch.markedDone);
          const visibleChapters = showAllStage3Chapters ? chapters : incompleteChapters;
          return (
          <div className="batch-wizard-step-container">
            <div className="batch-wizard-header">
              <h3>📖 مرحله ۳: انتخاب چپتر برای کار ترجمه ({activeProjectMeta?.name || 'پروژه'})</h3>
              <div style={{display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap'}}>
                {chapters.length > 0 && (
                  <div className="mode-segmented" role="group" aria-label="فیلتر نمایش چپترها">
                    <button
                      type="button"
                      className={`mode-seg-btn${!showAllStage3Chapters ? ' is-active' : ''}`}
                      aria-pressed={!showAllStage3Chapters}
                      onClick={() => setShowAllStage3Chapters(false)}
                    >
                      نیمه‌کاره‌ها ({incompleteChapters.length})
                    </button>
                    <button
                      type="button"
                      className={`mode-seg-btn${showAllStage3Chapters ? ' is-active' : ''}`}
                      aria-pressed={showAllStage3Chapters}
                      onClick={() => setShowAllStage3Chapters(true)}
                    >
                      نمایش همه ({chapters.length})
                    </button>
                  </div>
                )}
                {!chapterDeleteMode && !chapterMarkDoneMode ? (
                  <>
                    <button
                      type="button"
                      className="batch-btn-compact ocr"
                      disabled={!activeProjectId || chapters.length === 0}
                      onClick={() => setQueueModalOpen(true)}
                    >
                      {queueRunning ? 'صف گروهی در حال اجرا…' : 'عملیات گروهی'}
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={async () => {
                        if (!activeProjectId) return;
                        const res = await fetch(`/api/projects/${activeProjectId}/sync`, {method: 'POST'});
                        if (res.ok) {
                          const data = await res.json();
                          if (data.chapters) setChapters(data.chapters);
                          showToast('سینک پوشه‌ها انجام شد ✓');
                        }
                      }}
                    >
                      🔄 سینک پوشه‌ها
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      disabled={!activeProjectId || incompleteChapters.length === 0}
                      style={{color: '#34d399', borderColor: 'rgba(52, 211, 153, 0.35)'}}
                      onClick={() => {
                        setChapterMarkDoneMode(true);
                        setSelectedMarkDoneChapterIds(new Set());
                      }}
                    >
                      ✓ انجام‌شده
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      disabled={!activeProjectId || visibleChapters.length === 0}
                      style={{color: '#f87171', borderColor: 'rgba(248, 113, 113, 0.35)'}}
                      onClick={() => {
                        setChapterDeleteMode(true);
                        setSelectedDeleteChapterIds(new Set());
                      }}
                    >
                      🗑️ پاک کردن
                    </button>
                  </>
                ) : chapterMarkDoneMode ? (
                  <>
                    <button
                      type="button"
                      className="batch-btn-compact"
                      disabled={markingDoneChapters || selectedMarkDoneChapterIds.size === 0}
                      style={{background: '#10b981', color: '#fff'}}
                      onClick={() => void handleMarkDoneSelectedChapters()}
                    >
                      {markingDoneChapters
                        ? 'در حال ثبت…'
                        : `تأیید انجام‌شده (${selectedMarkDoneChapterIds.size})`}
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      disabled={markingDoneChapters}
                      onClick={() => {
                        setChapterMarkDoneMode(false);
                        setSelectedMarkDoneChapterIds(new Set());
                      }}
                    >
                      انصراف
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="batch-btn-compact"
                      disabled={deletingChapters || selectedDeleteChapterIds.size === 0}
                      style={{background: '#ef4444', color: '#fff'}}
                      onClick={() => void handleDeleteSelectedChapters()}
                    >
                      {deletingChapters
                        ? 'در حال حذف…'
                        : `پاک کردن (${selectedDeleteChapterIds.size})`}
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      disabled={deletingChapters}
                      onClick={() => {
                        setChapterDeleteMode(false);
                        setSelectedDeleteChapterIds(new Set());
                      }}
                    >
                      انصراف
                    </button>
                  </>
                )}
              </div>
            </div>

            {chapters.length === 0 ? (
              <div style={{color: '#f87171', padding: '12px 0'}}>
                هنوز هیچ چپتری در این پروژه یافت نشد. لطفاً در مرحلهٔ ۲ چپترها را دانلود یا داخل پوشه کپی کنید.
              </div>
            ) : visibleChapters.length === 0 ? (
              <div style={{display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '10px', padding: '14px 0', color: '#34d399'}}>
                <span>همهٔ {chapters.length} چپتر این پروژه در مرحلهٔ ۷ تکمیل شده‌اند ✓</span>
                <button
                  type="button"
                  className="batch-btn-compact ghost"
                  onClick={() => setShowAllStage3Chapters(true)}
                >
                  نمایش همهٔ چپترها ({chapters.length})
                </button>
              </div>
            ) : (
              <div className="batch-chapter-grid-selection">
                {visibleChapters.map(ch => {
                  const isActive = ch.id === activeChapterId;
                  const isSelectedForDelete = chapterDeleteMode && selectedDeleteChapterIds.has(ch.id);
                  const isSelectedForMarkDone = chapterMarkDoneMode && selectedMarkDoneChapterIds.has(ch.id);
                  const totalImgs = ch.totalPages || ch.enCount || 0;
                  const doneImgs = ch.donePages || ch.faCount || 0;
                  const markedDone = Boolean(ch.markedDone);
                  const s4 = markedDone || Boolean(ch.hasExtracted || (totalImgs > 0 && (ch.step ?? 1) >= 2));
                  const s5 = markedDone || Boolean(ch.hasTranslated || (ch.step ?? 1) >= 3);
                  const s6 = markedDone || Boolean(ch.cleanDone || (totalImgs > 0 && doneImgs >= totalImgs && (ch.step ?? 1) >= 3));
                  const s6m = markedDone || Boolean(ch.cleanReviewed);
                  const s7 = markedDone || Boolean(ch.zipDone);
                  const stages: Array<{label: string; title: string; done: boolean}> = [
                    {label: '۴', title: 'مرحله ۴: استخراج متن', done: s4},
                    {label: '۵', title: 'مرحله ۵: ترجمهٔ فارسی', done: s5},
                    {label: '۶', title: 'مرحله ۶: پاک‌سازی', done: s6},
                    {label: '۶✎', title: 'پاک‌سازی دستی', done: s6m},
                    {label: '۷', title: 'مرحله ۷: خروجی ZIP گرفته شده', done: s7},
                  ];
                  const nextIdx = stages.findIndex(st => !st.done);

                  return (
                    <div
                      key={ch.id}
                      className={`batch-chapter-card-btn ${isActive && !chapterDeleteMode && !chapterMarkDoneMode ? 'is-active' : ''}`}
                      style={
                        isSelectedForDelete
                          ? {borderColor: '#f87171', background: 'rgba(239, 68, 68, 0.14)'}
                          : isSelectedForMarkDone
                            ? {borderColor: '#34d399', background: 'rgba(16, 185, 129, 0.16)'}
                            : undefined
                      }
                      onClick={() => {
                        if (chapterDeleteMode) {
                          setSelectedDeleteChapterIds(prev => {
                            const next = new Set(prev);
                            if (next.has(ch.id)) next.delete(ch.id);
                            else next.add(ch.id);
                            return next;
                          });
                          return;
                        }
                        if (chapterMarkDoneMode) {
                          setSelectedMarkDoneChapterIds(prev => {
                            const next = new Set(prev);
                            if (next.has(ch.id)) next.delete(ch.id);
                            else next.add(ch.id);
                            return next;
                          });
                          return;
                        }
                        void enterStep4(ch.id);
                      }}
                    >
                      <div style={{display: 'flex', flexDirection: 'column', gap: '6px', width: '100%'}}>
                        <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px'}}>
                          <span style={{display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700, color: isSelectedForDelete ? '#fca5a5' : isActive ? '#00ffcc' : '#f1f5f9'}}>
                            {chapterDeleteMode && (
                              <input
                                type="checkbox"
                                checked={isSelectedForDelete}
                                readOnly
                                aria-label={`انتخاب ${chapterLabel(ch)} برای حذف`}
                                style={{accentColor: '#ef4444', cursor: 'pointer'}}
                              />
                            )}
                            {chapterLabel(ch)}
                          </span>
                          {totalImgs > 0 && (
                            <span style={{fontSize: '0.72rem', color: '#94a3b8'}}>{totalImgs} تصویر</span>
                          )}
                        </div>
                        <div style={{display: 'flex', flexWrap: 'wrap', gap: '4px'}}>
                          {stages.map((st, idx) => {
                            const isNext = idx === nextIdx;
                            return (
                              <span
                                key={st.label}
                                title={st.title}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '2px',
                                  padding: '1px 6px',
                                  borderRadius: '4px',
                                  fontSize: '0.7rem',
                                  fontWeight: 700,
                                  background: st.done
                                    ? 'rgba(16, 185, 129, 0.15)'
                                    : isNext
                                    ? 'rgba(245, 158, 11, 0.14)'
                                    : 'rgba(255, 255, 255, 0.03)',
                                  color: st.done ? '#34d399' : isNext ? '#fbbf24' : '#64748b',
                                  border: st.done
                                    ? '1px solid rgba(16, 185, 129, 0.35)'
                                    : isNext
                                    ? '1px solid rgba(245, 158, 11, 0.35)'
                                    : '1px solid rgba(255, 255, 255, 0.08)',
                                }}
                              >
                                {st.done ? `✓ ${st.label}` : st.label}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="batch-wizard-nav-row">
              <button
                type="button"
                className="batch-btn-compact ghost"
                onClick={() => setPrepStep(2)}
              >
                → بازگشت به مرحله ۲ (افزودن چپتر)
              </button>
            </div>
          </div>
          );
        })()}

        {prepStep === 4 && (
        <section className={`wizard-card${busy ? ' is-processing-lock' : ''}`} aria-live="polite">
          {batchStep === 1 && (
            <>
              {/* هدر مرحله ۴: عنوان و دکمه آغاز پردازش در بالا */}
              <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px'}}>
                <h3 style={{margin: 0, fontSize: '1rem', color: '#f1f5f9'}}>
                  مرحله ۴: استخراج متن — {chapterLabel(activeChapter)}
                </h3>
                <div style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
                  {saveStatus === 'saving' && (
                    <span style={{fontSize: '0.78rem', color: '#fbbf24'}}>در حال ذخیره…</span>
                  )}
                  {saveStatus === 'saved' && (
                    <span style={{fontSize: '0.78rem', color: '#34d399'}}>ذخیره شد ✓</span>
                  )}
                  {!existingExtract && busy === null && (
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={() => void handleExplicitSave()}
                      disabled={Boolean(busy)}
                      title="ذخیره صریح وضعیت چپتر، متن‌ها و کادرها روی دیسک"
                    >
                      💾 ذخیره کار
                    </button>
                  )}
                  {!busy && (
                    <button
                      type="button"
                      className="batch-btn-compact primary"
                      onClick={() => {
                        if (existingExtract) {
                          setReprocessConfirmOpen(true);
                          return;
                        }
                        startProcessing();
                      }}
                      disabled={(!activeChapter?.sourcePath || folderFiles.length === 0) && files.length === 0}
                      title={existingExtract
                        ? 'استخراج دوبارهٔ تصویرها؛ خروجی نو جای خروجی قبلی همین چپتر را می‌گیرد'
                        : 'شروع استخراج متن تصویرها'}
                    >
                      {existingExtract ? 'آغاز پردازش مجدد' : 'آغاز پردازش'}
                    </button>
                  )}
                </div>
              </div>

              {/* نوار پیشرفت در صورت فعال بودن استخراج */}
              {busy === 'extract' && (
                <BatchProgressBar
                  progress={batchProgress}
                  detail={batchProgress.detail || progress}
                  onCancel={handleCancel}
                  cancelPending={cancelPending}
                  ariaLabel="پیشرفت استخراج متن"
                />
              )}

              {/* پیش‌نمایش فهرست فایل‌های چپتر متصل */}
              {!busy && activeChapter?.sourcePath && folderFiles.length > 0 && (
                <div className="batch-folder-card" style={{marginBottom: '16px'}}>
                  <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px'}}>
                    <span style={{fontSize: '0.88rem', color: '#00ffcc', fontWeight: 'bold'}}>
                      فهرست تصاویر چپتر ({folderFiles.length} تصویر):
                    </span>
                    {folderFiles.length > 3 && (
                      <button
                        type="button"
                        className="batch-btn-compact ghost"
                        onClick={() => setShowAllFiles(prev => !prev)}
                        style={{fontSize: '11px', padding: '2px 8px'}}
                      >
                        {showAllFiles ? 'نمایش کمتر ▴' : `مشاهده همه (${folderFiles.length}) ▾`}
                      </button>
                    )}
                  </div>
                  <ul className={`batch-list${showAllFiles ? " is-scrollable" : ""}`} style={{maxHeight: showAllFiles ? '260px' : '110px', margin: 0}}>
                    {(showAllFiles ? folderFiles : folderFiles.slice(0, 3)).map((f, i) => (
                      <li key={f.path || f.name} className="batch-row" style={{padding: '4px 8px', fontSize: '0.84rem'}}>
                        <span dir="ltr">{i + 1}. {f.name}</span>
                        <small className="fonts-note">{f.size ? (f.size / 1024).toFixed(0) + ' KB' : ''}</small>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {failedFiles.length > 0 && (
                <ul className="batch-list" aria-label="فایل‌های خوانده‌نشده">
                  {failedFiles.map(item => (
                    <li key={`${item.order}-${item.file.name}`} className="batch-row is-failed">
                      <span dir="ltr">{item.file.name}</span>
                      <span>خوانده نشد: {item.error}</span>
                    </li>
                  ))}
                </ul>
              )}

              {files.length > 0 && (
                <div className="jobs">
                  <div className="jobs-header" style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px'}}>
                    <h3 style={{margin: 0}}>تصویرهای انتخاب‌شده ({files.length})</h3>
                    {files.length > 3 && (
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => setShowAllFiles(prev => !prev)}
                        style={{fontSize: '12px', padding: '3px 10px'}}
                      >
                        {showAllFiles ? 'بستن فهرست ▴' : `مشاهده همه (${files.length} تصویر) ▾`}
                      </button>
                    )}
                  </div>
                  <ul className={`batch-list${showAllFiles ? " is-scrollable" : ""}`} aria-label="فهرست تصویرها">
                    {(showAllFiles ? files : files.slice(0, 3)).map((file, i) => (
                      <li key={`${file.name}-${file.size}`} className="batch-row">
                        <span dir="ltr">{i + 1}. {file.name}</span>
                        <small className="fonts-note">{(file.size / 1024).toFixed(0)} KB</small>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* نوار ناوبری پایین مرحله ۴: بازگشت سمت راست، مرحلهٔ بعد سمت چپ */}
              {busy === null && (
              <div className="batch-wizard-nav-row" style={{marginTop: '20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px'}}>
                <button
                  type="button"
                  className="batch-btn-compact ghost"
                  onClick={() => setPrepStep(3)}
                  disabled={busy !== null}
                >
                  → بازگشت به مرحله ۳
                </button>
                {pages.length > 0 && (
                  <button
                    type="button"
                    className="batch-btn-compact primary"
                    onClick={() => setBatchStep(2)}
                    disabled={busy !== null}
                  >
                    مرحلهٔ بعد: ترجمهٔ فارسی ←
                  </button>
                )}
              </div>
              )}
            </>
          )}

          {batchStep === 2 && (
            <>
              <div className="step2-header-row">
                <h2 className="wizard-title" style={{margin: 0}}>مرحله ۵: ترجمهٔ فارسی</h2>

                <div style={{display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap'}}>
                  <button
                    type="button"
                    className="filter-words-btn"
                    onClick={() => setSettingsModalOpen(true)}
                    title="تنظیمات واترمارک، متن‌های کج، مدیریت کلمات و قالب پرامپت"
                  >
                    <span className="filter-words-icon">⚙️</span>
                    <span>تنظیمات</span>
                  </button>
                  <button
                      type="button"
                      className="filter-words-btn"
                      style={{background: 'rgba(0, 255, 204, 0.12)', borderColor: '#00ffcc'}}
                      onClick={() => void handleExplicitSave()}
                      disabled={Boolean(busy)}
                      title="ذخیره متن ترجمه‌شده، متن انگلیسی و کادربندی‌ها روی دیسک"
                    >
                      <span className="filter-words-icon">💾</span>
                      <span>{saveStatus === 'saving' ? 'در حال ذخیره…' : saveStatus === 'saved' ? 'ذخیره شد ✓' : 'ذخیره کار'}</span>
                    </button>
                </div>
              </div>

              {settingsModalOpen && (
                <div className="filter-modal-backdrop" onClick={() => setSettingsModalOpen(false)}>
                  <div
                    className="filter-modal settings-modal"
                    onClick={event => event.stopPropagation()}
                    role="dialog"
                    aria-modal="true"
                    aria-label="تنظیمات ترجمه"
                  >
                    <div className="filter-modal-header">
                      <div style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
                        <span style={{fontSize: '1.2rem'}}>⚙️</span>
                        <h3 style={{margin: 0, fontSize: '1.05rem', color: '#00ffcc'}}>تنظیمات ترجمه</h3>
                      </div>
                      <button
                        type="button"
                        className="icon-button close"
                        onClick={() => setSettingsModalOpen(false)}
                        aria-label="بستن"
                      >
                        ✕
                      </button>
                    </div>

                    <div className="batch-settings-grid" style={{marginTop: '12px'}}>
                  {/* اعلام و تنظیم رفتار متن تبلیغاتی؛ همراه شماره‌گذاری انجام می‌شود */}
                  <div className="promo-setting" role="group" aria-label="رفتار متن تبلیغاتی">
                    <div className="promo-setting-header">
                      <div className="promo-setting-info">
                        <span className="promo-setting-title">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{display: 'inline-block', verticalAlign: 'text-bottom', marginInlineEnd: '4px'}}>
                            <path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/>
                            <path d="M7 7h.01"/>
                          </svg>
                          واترمارک:
                        </span>
                      </div>
                      <div className="promo-options">
                        <button
                          type="button"
                          disabled={busy !== null || updatingSettings}
                          className={promoAction === 'remove' ? 'is-active' : ''}
                          aria-pressed={promoAction === 'remove'}
                          onClick={() => void choosePromo('remove')}
                        >
                          حذف کامل
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null || updatingSettings}
                          className={promoAction === 'replace' ? 'is-active' : ''}
                          aria-pressed={promoAction === 'replace'}
                          onClick={() => void choosePromo('replace')}
                        >
                          جایگزینی با {PROMO_SITE}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* فیلتر متن‌های مایل و کج (جلوه‌های صوتی) */}
                  <div className="promo-setting" role="group" aria-label="فیلتر متن‌های مایل و کج">
                    <div className="promo-setting-header">
                      <div className="promo-setting-info">
                        <span className="promo-setting-title">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{display: 'inline-block', verticalAlign: 'text-bottom', marginInlineEnd: '4px'}}>
                            <circle cx="12" cy="12" r="10"/>
                            <path d="m4.93 4.93 14.14 14.14"/>
                          </svg>
                          متن‌های کج:
                        </span>
                      </div>
                      <div className="promo-options">
                        <button
                          type="button"
                          disabled={busy !== null || updatingSettings}
                          className={filterSlanted ? 'is-active' : ''}
                          aria-pressed={filterSlanted}
                          onClick={() => void chooseFilterSlanted(true)}
                        >
                          حذف متن‌های کج
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null || updatingSettings}
                          className={!filterSlanted ? 'is-active' : ''}
                          aria-pressed={!filterSlanted}
                          onClick={() => void chooseFilterSlanted(false)}
                        >
                          شناسایی همه
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      className="filter-words-btn"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        setFilterModalOpen(true);
                      }}
                      title="مدیریت کلمات و عبارات فیلترشده در استخراج انگلیسی"
                    >
                      <span className="filter-words-icon">⚙️</span>
                      <span>مدیریت کلمات</span>
                    </button>

                    <button
                      type="button"
                      className="filter-words-btn prompt-template-btn"
                      onClick={() => {
                        setPromptDraft(customPrompt);
                        setPromptSaveStatus('');
                        setSettingsModalOpen(false);
                        setPromptModalOpen(true);
                      }}
                      title="مدیریت و شخصی‌سازی قالب پرامپت ترجمه هوش مصنوعی"
                    >
                      <span className="filter-words-icon">📜</span>
                      <span>قالب پرامپت</span>
                    </button>

                    
                  </div>
                    </div>

                    <div className="filter-modal-footer">
                      <button type="button" className="ghost small" onClick={() => setSettingsModalOpen(false)}>
                        بستن پنجره
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {pages.length > 0 && (
                <div className="step2-split-container">
                  {/* ستون اول: تصاویر و پیش‌نمایش صفحات با کادرهای OCR */}
                  <div className="step2-pane step2-image-pane">
                    <div className="step2-pane-header">
                      <h3 className="step2-pane-title">
                        <span>🖼️</span>
                        <span>تصاویر فصل ({pages.length} صفحه)</span>
                      </h3>
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => setPreviewModalOpen(true)}
                        aria-label="بزرگ‌نمایی"
                        title="بزرگ‌نمایی پیوستهٔ فصل"
                      >
                        بزرگ‌نمایی تصویر
                      </button>
                    </div>

                    <div
                      ref={imageScrollRef}
                      onScroll={handleImageScroll}
                      className="step2-image-scroll batch-stream"
                      tabIndex={0}
                      role="region"
                      aria-label="پیش‌نمایش پیوستهٔ صفحات با کادرهای OCR"
                    >
                      {pages.map((p, idx) => (
                        <div
                          key={p.jobId}
                          ref={el => {
                            if (el) pageRefs.current.set(p.page, el);
                            else pageRefs.current.delete(p.page);
                          }}
                          className="batch-stream-item"
                          data-page={p.page}
                        >
                          <span className="batch-stream-tag">{idx + 1}. {p.name}</span>
                          <img
                            src={`/api/jobs/${p.jobId}/display/ocr?width=800&v=${chapterVersion}`}
                            alt={`صفحهٔ ${p.page}: ${p.name}`}
                            loading="lazy"
                          />
                        </div>
                      ))}
                    </div>

                    <div className="wizard-nav" style={{marginTop: 'auto', paddingTop: '6px', borderTop: '1px solid rgba(255, 255, 255, 0.08)'}}>
                      <button type="button" className="ghost" disabled={busy !== null} onClick={() => setBatchStep(1)}>
                        → مرحلهٔ قبل: انتخاب تصویر
                      </button>
                      <button
                        type="button"
                        className="ocr"
                        disabled={busy !== null || (needsTranslation && !translated.trim())}
                        onClick={() => {
                          const alreadyCleaned = pages.length > 0 && pages.every(p => p.state === 'done');
                          setBatchStep(3);
                          if (!alreadyCleaned) {
                            void run(undefined, 'clean');
                          }
                        }}
                      >
                        ذخیرهٔ ترجمه و ادامه ←
                      </button>
                    </div>
                  </div>

                  {/* ستون دوم: متون و ترجمهٔ همگام */}
                  <div className="step2-pane step2-text-pane">
                    <div className="step2-pane-header">
                      <h3 className="step2-pane-title">
                        <span>📝</span>
                        <span>متن و ترجمه</span>
                      </h3>
                      <div style={{display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap'}}>
                        <button
                          type="button"
                          className={`sync-scroll-btn ${syncScroll ? 'active' : ''}`}
                          onClick={() => setSyncScroll(s => !s)}
                          title="اتصال و همگام‌سازی اسکرول بین تصاویر و متن‌ها"
                        >
                          <span>{syncScroll ? '🔗' : '⛓️‍💥'}</span>
                          <span>اسکرول همگام: {syncScroll ? 'فعال' : 'غیرفعال'}</span>
                        </button>

                        <button
                          type="button"
                          className={`ocr small${copied === 'prompt' ? ' is-copied' : ''}`}
                          onClick={() => void copyPrompt(true)}
                          title="متن همراه پرامپت ترجمه برای هوش مصنوعی"
                        >
                          {copied === 'prompt' ? 'کپی شد ✓' : 'کپی با پرامپت'}
                        </button>
                        <button
                          type="button"
                          className={`ghost small${copied === 'text' ? ' is-copied' : ''}`}
                          onClick={() => void copyPrompt(false)}
                          title="فقط متن‌های استخراج‌شده بدون پرامپت"
                        >
                          {copied === 'text' ? 'کپی شد ✓' : 'کپی متن'}
                        </button>
                      </div>
                    </div>

                    <div className="step2-text-scroll">
                      <div className="step2-textarea-box">
                        <textarea
                          ref={persianTextRef}
                          className="batch-text"
                          dir="rtl"
                          aria-label="متن ترجمه‌شده (فارسی)"
                          value={translated}
                          placeholder="متن ترجمه‌شده (فارسی) را اینجا وارد کنید..."
                          onPaste={() => {
                            pendingPasteSyncRef.current = true;
                          }}
                          onChange={event => setTranslated(event.target.value)}
                        />
                      </div>

                      <div className="step2-textarea-box">
                        <textarea
                          ref={englishTextRef}
                          className="batch-text"
                          readOnly
                          dir="ltr"
                          aria-label="متن استخراج‌شده (انگلیسی)"
                          placeholder="متن استخراج‌شده (انگلیسی)"
                          value={combined}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {batchStep === 3 && (
            <>
              <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', marginBottom: '12px'}}>
                <h2 className="wizard-title" style={{margin: 0}}>مرحله ۶: پاک‌سازی</h2>
                {!busy && (
                  <div style={{display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap'}}>
                    <button
                      type="button"
                      className="filter-words-btn"
                      style={{background: 'rgba(0, 255, 204, 0.12)', borderColor: '#00ffcc'}}
                      onClick={() => void handleExplicitSave()}
                      disabled={Boolean(busy)}
                      title="ذخیره وضعیت پاک‌سازی دستی و پروژه روی دیسک"
                    >
                      <span className="filter-words-icon">💾</span>
                      <span>{saveStatus === 'saving' ? 'در حال ذخیره…' : saveStatus === 'saved' ? 'ذخیره شد ✓' : 'ذخیره کار'}</span>
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ocr"
                      disabled={needsTranslation && !translated.trim()}
                      onClick={() => void run(undefined, 'clean')}
                      title="اجرای مجدد پاک‌سازی برای همهٔ صفحات"
                    >
                      آغاز پردازش مجدد
                    </button>
                  </div>
                )}
              </div>

              {!busy && failedPages.length > 0 && (
                <div className="wizard-nav start">
                  <button
                    type="button"
                    className="ghost"
                    disabled={needsTranslation && !translated.trim()}
                    onClick={() => void run(failedPages.map(page => page.jobId), 'clean')}
                  >
                    تلاش دوباره برای صفحه‌های ناموفق ({failedPages.length})
                  </button>
                </div>
              )}

              {busy === 'apply' && (
                <BatchProgressBar
                  progress={batchProgress}
                  detail={batchProgress.detail || progress}
                  onCancel={handleCancel}
                  cancelPending={cancelPending}
                  ariaLabel="پیشرفت پاک‌سازی دسته‌ای"
                />
              )}

              {pages.length > 0 && (
                <div style={{background: 'rgba(255,255,255,0.02)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', padding: '12px 14px', marginBottom: '12px'}}>
                  <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px'}}>
                    <h3 style={{margin: 0, fontSize: '13px', color: '#9bf3cc'}}>
                      وضعیت صفحات فصل ({pages.filter(p => p.state === 'done').length} از {pages.length} آماده)
                    </h3>
                    {pages.length > 3 && (
                      <button
                        type="button"
                        className="batch-btn-compact ghost"
                        onClick={() => setShowAllCleanList(prev => !prev)}
                        style={{fontSize: '11px', padding: '2px 8px'}}
                      >
                        {showAllCleanList ? 'بستن فهرست ▴' : `مشاهده همه (${pages.length} تصویر) ▾`}
                      </button>
                    )}
                  </div>
                  <ul className={`batch-list${showAllCleanList ? " is-scrollable" : ""}`} style={{maxHeight: showAllCleanList ? '260px' : '110px', margin: 0}} aria-label="فهرست وضعیت پاک‌سازی صفحات">
                    {(showAllCleanList ? pages : pages.slice(0, 3)).map(page => (
                      <li key={page.jobId} className={`batch-row is-${page.state}`} style={{padding: '4px 8px', fontSize: '0.84rem'}}>
                        <span dir="ltr">{page.page}. {page.name}{geometryDirty[page.jobId] && <em className="batch-dirty-tag"> کادر ویرایش‌شده</em>}</span>
                        <span className="batch-row-state">
                          {page.state === 'done'
                            ? (isPlainPage(page) ? 'بدون متن (همان تصویر اصلی)' : 'آماده ✓')
                            : page.state === 'running'
                            ? 'در حال کار…'
                            : page.state === 'failed'
                            ? `ناموفق: ${page.error}`
                            : (busy === 'apply' ? 'در صف انتظار…' : 'متن استخراج شد')}
                          {page.state === 'failed' && (
                            <button
                              type="button"
                              className="ghost small"
                              disabled={busy !== null || (needsTranslation && !translated.trim())}
                              onClick={() => void run([page.jobId], 'clean')}
                            >
                              تلاش دوباره
                            </button>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {!busy && pages.length > 0 && renderManualToolbar()}

              {pages.length > 0 && (
                <div className="clean-preview-wrap">
                  <div className="clean-preview-header" style={{display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap'}}>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={() => setCleanPreviewOpen(v => !v)}
                      aria-expanded={cleanPreviewOpen}
                    >
                      {cleanPreviewOpen ? '▼ بستن پیش‌نمایش لایو' : '◀ مشاهدهٔ تصویر لایو'}
                    </button>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={() => {
                        setPreviewModalKind('clean');
                        setPreviewModalOpen(true);
                      }}
                      aria-label="بزرگ‌نمایی"
                      title="بزرگ‌نمایی پیوستهٔ فصل"
                    >
                      بزرگ‌نمایی تصویر
                    </button>
                  </div>
                  {cleanPreviewOpen && (
                  <div
                    className="clean-stream-zoom40"
                    tabIndex={0}
                    role="region"
                    aria-label="پیش‌نمایش پیوستهٔ تصویرهای پاک‌شدهٔ فصل"
                  >
                    {pages.map((p, idx) => (
                      <div key={p.jobId} className="batch-stream-item" style={{position: 'relative'}}>
                        <span className="batch-stream-tag">
                          {idx + 1}. {p.name}
                          {p.state === 'done' ? (isPlainPage(p) ? ' (بدون متن)' : ' ✓') : ''}
                        </span>
                        <img
                          src={
                            p.state === 'done'
                              ? `/api/jobs/${p.jobId}/display/clean?width=800&v=${chapterVersion}`
                              : `/api/jobs/${p.jobId}/display/ocr?width=800&v=${chapterVersion}`
                          }
                          alt={`صفحهٔ ${p.page}: ${p.name}`}
                          loading="lazy"
                        />
                        {manualTool !== 'none' && (
                          <ManualCleanOverlay
                            jobId={p.jobId}
                            pageIndex={idx}
                            pageName={`صفحهٔ ${p.page}`}
                            tool={manualTool}
                            brushSize={brushSize}
                            textPreview={customText}
                            textStyle={{fontSize: customFontSize, color: customColor, stroke: customStroke, align: customAlign}}
                            onTextBoxResize={(scale) => setCustomFontSize(s => Math.max(10, Math.min(100, Math.round(s * scale))))}
                            clearSignal={clearSignal}
                            activeJobId={activeSelection?.jobId}
                            onSelectionChange={sel => {
                              if (sel) {
                                setActiveSelection(sel);
                              } else if (activeSelection?.jobId === p.jobId) {
                                setActiveSelection(null);
                              }
                            }}
                            onCleanDone={() => setChapterVersion(Date.now())}
                          />
                        )}
                      </div>
                    ))}
                  </div>
                  )}
                </div>
              )}

              {!busy && (
                <div className="wizard-nav">
                  <button type="button" className="ghost" onClick={() => setBatchStep(2)}>
                    → مرحلهٔ قبل: ترجمهٔ فارسی
                  </button>
                  <button
                    type="button"
                    className="batch-btn-compact ocr"
                    disabled={needsTranslation && !translated.trim()}
                    onClick={() => {
                      setBatchStep(4);
                      if (!renderDone) {
                        void run(undefined, 'render');
                      }
                    }}
                  >
                    ادامه و درج ترجمه ←
                  </button>
                </div>
              )}
            </>
          )}

          {batchStep === 4 && (
            <>
              <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', marginBottom: '8px'}}>
                <h2 className="wizard-title" style={{margin: 0}}>مرحله ۷: درج ترجمه</h2>
              </div>

              {!busy && (
                <div className="wizard-nav start" style={{justifyContent: 'flex-start'}}>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      setPreviewModalKind('render');
                      setPreviewModalOpen(true);
                    }}
                    title="نمایش پیوستهٔ تصویرهای ترجمه‌شدهٔ تمام صفحات"
                  >
                    بزرگ‌نمایی تصویر
                  </button>
                  {failedPages.length > 0 && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={needsTranslation && !translated.trim()}
                      onClick={() => void run(failedPages.map(page => page.jobId), 'render')}
                    >
                      تلاش دوباره برای صفحه‌های ناموفق ({failedPages.length})
                    </button>
                  )}
                </div>
              )}

              {busy === 'apply' && (
                <BatchProgressBar
                  progress={batchProgress}
                  detail={batchProgress.detail || progress}
                  onCancel={handleCancel}
                  cancelPending={cancelPending}
                  ariaLabel="پیشرفت درج ترجمه"
                />
              )}

              {(busy === 'apply' || failedPages.length > 0) && (
                <ul className="batch-list">
                  {pages.map(page => (
                    <li key={page.jobId} className={`batch-row is-${page.state}`}>
                      <span>{page.page}. {page.name}{geometryDirty[page.jobId] && <em className="batch-dirty-tag"> کادر ویرایش‌شده</em>}</span>
                      <span className="batch-row-state">
                        {page.state === 'done'
                          ? (isPlainPage(page) ? 'بدون متن (همان تصویر اصلی)' : 'آماده ✓')
                          : page.state === 'running'
                          ? 'در حال کار…'
                          : page.state === 'failed'
                          ? `ناموفق: ${page.error}`
                          : (busy === 'apply' ? 'در صف انتظار…' : 'متن استخراج شد')}
                        {page.state === 'failed' && (
                          <button
                            type="button"
                            className="ghost small"
                            disabled={busy !== null || (needsTranslation && !translated.trim())}
                            onClick={() => void run([page.jobId], 'render')}
                          >
                            تلاش دوباره
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {/* نمایش تعاملی صفحات فصل با امکان ویرایش چیدمان متن‌ها، فونت، اندازه و پاک‌سازی پشت متن */}
              {!busy && pages.some(p => p.state === 'done') ? (
                <>
                  {renderManualToolbar()}
                  <div id="stage7-text-editor-slot" style={{position: 'sticky', top: '8px', zIndex: 8}} />
                  <div className="chapter-view" aria-label="نمای فصل و ویرایش متن‌ها">
                    {pages.filter(page => page.state === 'done').map(page => (
                      <ChapterPage
                        key={page.jobId}
                        jobId={page.jobId}
                        label={page.name}
                        index={page.page}
                        version={chapterVersion}
                        plain={isPlainPage(page)}
                        tool={manualTool}
                        brushSize={brushSize}
                        textPreview={customText}
                            textStyle={{fontSize: customFontSize, color: customColor, stroke: customStroke, align: customAlign}}
                            onTextBoxResize={(scale) => setCustomFontSize(s => Math.max(10, Math.min(100, Math.round(s * scale))))}
                        clearSignal={clearSignal}
                        activeJobId={activeSelection?.jobId}
                        onSelectionChange={setActiveSelection}
                        onCleanDone={() => {
                          setChapterVersion(Date.now());
                        }}
                      />
                    ))}
                  </div>
                </>
              ) : pages.length > 0 && (
                <div>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setRenderPreviewOpen(v => !v)}
                    style={{width: 'fit-content', padding: '4px 10px', fontSize: '12px', marginBottom: renderPreviewOpen ? '8px' : '0'}}
                  >
                    {renderPreviewOpen ? '▼ بستن پیش‌نمایش لایو' : '◀ مشاهدهٔ تصویر لایو'}
                  </button>
                  {renderPreviewOpen && (
                <figure className="preview-card" style={{'--preview-ratio': '3 / 4'} as React.CSSProperties}>
                  <figcaption>
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => {
                        setPreviewModalKind('render');
                        setPreviewModalOpen(true);
                      }}
                      aria-label="بزرگ‌نمایی"
                      title="بزرگ‌نمایی پیوستهٔ فصل"
                    >
                      بزرگ‌نمایی تصویر
                    </button>
                  </figcaption>
                  <div
                    className="preview-thumb is-scroll batch-stream"
                    tabIndex={0}
                    role="region"
                    aria-label="پیش‌نمایش پیوستهٔ تصویرهای ترجمه‌شدهٔ فصل"
                  >
                    {pages.map((p, idx) => (
                      <div key={p.jobId} className="batch-stream-item">
                        <span className="batch-stream-tag">
                          {idx + 1}. {p.name}
                          {p.state === 'done' ? (isPlainPage(p) ? ' (بدون متن)' : ' ✓') : ''}
                        </span>
                        <img
                          src={
                            p.state === 'done'
                              ? (isPlainPage(p)
                                  ? `/api/jobs/${p.jobId}/display/source?width=800&v=${chapterVersion}`
                                  : `/api/jobs/${p.jobId}/display/render?width=800&v=${chapterVersion}`)
                              : `/api/jobs/${p.jobId}/display/clean?width=800&v=${chapterVersion}`
                          }
                          alt={`صفحهٔ ${p.page}: ${p.name}`}
                          loading="lazy"
                        />
                      </div>
                    ))}
                  </div>
                  {pages.length > 3 && (
                    <div style={{display: 'flex', justifyContent: 'center', padding: '6px'}}>
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => setShowAllRenderPages(v => !v)}
                      >
                        {showAllRenderPages ? 'بستن فهرست ▴' : `مشاهده همه (${pages.length} تصویر) ▾`}
                      </button>
                    </div>
                  )}
                </figure>
                  )}
                </div>
              )}

              {busy === 'export' && (
                <Overlay label="در حال ساخت فایل ZIP خروجی">
                  <div style={{display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%'}}>
                    <div style={{
                      background: '#0b1220',
                      border: '1px solid rgba(0, 255, 204, 0.35)',
                      borderRadius: '14px',
                      padding: '22px 24px',
                      maxWidth: '440px',
                      width: '90vw',
                      boxShadow: '0 20px 50px rgba(0, 0, 0, 0.65)',
                    }}>
                      <h3 style={{margin: '0 0 14px', fontSize: '15px', color: '#9bf3cc', textAlign: 'center'}}>
                        در حال ساخت فایل ZIP خروجی…
                      </h3>
                      <BatchProgressBar
                        progress={batchProgress}
                        detail={batchProgress.detail || progress}
                        ariaLabel="پیشرفت ساخت ZIP خروجی"
                      />
                      <div style={{display: 'flex', justifyContent: 'flex-end', marginTop: '12px'}}>
                        <button
                          type="button"
                          className="batch-btn-compact ghost"
                          onClick={() => {
                            exportAbortRef.current?.abort();
                            setBusy(null);
                          }}
                        >
                          لغو
                        </button>
                      </div>
                    </div>
                  </div>
                </Overlay>
              )}

              {!busy && (
                <div className="wizard-nav">
                  <button type="button" className="ghost" onClick={() => setBatchStep(3)}>
                    → مرحلهٔ قبل: پاک‌سازی
                  </button>
                  <button
                    type="button"
                    className="ocr"
                    disabled={doneCount === 0}
                    onClick={() => void exportZip('site')}
                  >
                    دانلود ZIP الگوی سایت (پوشهٔ چپتر)
                  </button>
                </div>
              )}
            </>
          )}
        </section>
        )}
      </section>

      {activeProjectId && (
        <MultiChapterQueueModal
          open={queueModalOpen}
          projectId={activeProjectId}
          onClose={() => setQueueModalOpen(false)}
          onRunningChange={running => setQueueRunning(running)}
          onJobsChanged={onBackgroundJobsChanged}
          onChaptersUpdated={() => {
            void fetch(`/api/projects/${activeProjectId}/chapters`)
              .then(r => (r.ok ? r.json() : null))
              .then(list => {
                if (Array.isArray(list)) setChapters(list);
              })
              .catch(() => {});
          }}
        />
      )}

      <BatchOcrModal
        open={previewModalOpen}
        onClose={() => {
          setPreviewModalOpen(false);
          // مودال پیش از بستن، کادرهای ذخیره‌نشده را نوشته است؛ پس با نسخهٔ تازه
          // تصویرهای مرحله با همین کادرها دوباره خوانده می‌شوند.
          if (Object.values(geometryDirtyRef.current).some(Boolean)) {
            setChapterVersion(Date.now());
          }
        }}
        pages={pages}
        chapterVersion={chapterVersion}
        kind={previewModalKind}
        fontsList={fontsList}
        onPageCleaned={jobId => {
          setPages(prev => prev.map(p => (p.jobId === jobId ? {...p, manualCleaned: true, noText: false} : p)));
        }}
        onCleanDone={() => setChapterVersion(Date.now())}
        onGeometryDirty={markGeometry}
        onImagesRefresh={() => setChapterVersion(Date.now())}
      />

      {filterModalOpen && (
        <div className="filter-modal-backdrop" onClick={() => setFilterModalOpen(false)}>
          <div className="filter-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="مدیریت کلمات فیلترشده">
            <div className="filter-modal-header">
              <div style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
                <span style={{fontSize: '1.2rem'}}>⚙️</span>
                <h3 style={{margin: 0, fontSize: '1.05rem', color: '#00ffcc'}}>مدیریت کلمات و عبارات فیلترشده (بلک‌لیست)</h3>
              </div>
              <button type="button" className="icon-button close" onClick={() => setFilterModalOpen(false)} aria-label="بستن">
                ✕
              </button>
            </div>

            <p style={{margin: '8px 0 12px', fontSize: '0.85rem', color: '#94a3b8', lineHeight: 1.5}}>
              کلماتی که در این لیست فعال باشند، از استخراج انگلیسی در باکس ترجمه کنار گذاشته می‌شوند.
            </p>

            <form onSubmit={handleAddFilterWord} className="filter-add-form">
              <input
                type="text"
                className="filter-input"
                placeholder="افزودن کلمه یا عبارت جدید (مثال: VORTEX SCANS یا BOOM)..."
                value={newFilterWord}
                onChange={e => setNewFilterWord(e.target.value)}
              />
              <button type="submit" className="primary small" disabled={!newFilterWord.trim()}>
                افزودن ➕
              </button>
            </form>

            <div className="filter-toolbar">
              <input
                type="search"
                className="filter-search"
                placeholder="🔍 جستجو در کلمات..."
                value={filterSearch}
                onChange={e => setFilterSearch(e.target.value)}
              />

              {selectedFilterIds.length > 0 && (
                <div className="filter-bulk-actions">
                  <span style={{fontSize: '0.8rem', color: '#00ffcc'}}>{selectedFilterIds.length} مورد انتخاب شده:</span>
                  <button type="button" className="ghost small" onClick={() => handleBulkToggle(true)}>فعال‌سازی ▶️</button>
                  <button type="button" className="ghost small" onClick={() => handleBulkToggle(false)}>غیرفعال‌سازی ⏸️</button>
                  <button type="button" className="ghost small danger" onClick={handleBulkDelete}>حذف 🗑️</button>
                </div>
              )}
            </div>

            <div className="filter-table-wrap">
              <table className="filter-table">
                <thead>
                  <tr>
                    <th style={{width: '36px', textAlign: 'center'}}>
                      <input
                        type="checkbox"
                        checked={filteredWordsList.length > 0 && selectedFilterIds.length === filteredWordsList.length}
                        onChange={e => handleSelectAllFilters(e.target.checked)}
                        aria-label="انتخاب همه"
                      />
                    </th>
                    <th>کلمه یا عبارت</th>
                    <th style={{width: '90px', textAlign: 'center'}}>وضعیت</th>
                    <th style={{width: '70px', textAlign: 'center'}}>عملیات</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredWordsList.length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{textAlign: 'center', padding: '24px', color: '#64748b'}}>
                        {filterWords.length === 0 ? 'هنوز کلمه‌ای فیلتر نشده است.' : 'هیچ کلمه‌ای با این جستجو پیدا نشد.'}
                      </td>
                    </tr>
                  ) : (
                    filteredWordsList.map(item => {
                      const isSelected = selectedFilterIds.includes(item.id);
                      return (
                        <tr key={item.id} className={isSelected ? 'is-selected' : ''}>
                          <td style={{textAlign: 'center'}}>
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={e => {
                                if (e.target.checked) setSelectedFilterIds(prev => [...prev, item.id]);
                                else setSelectedFilterIds(prev => prev.filter(i => i !== item.id));
                              }}
                            />
                          </td>
                          <td style={{fontWeight: 500, color: item.enabled ? '#f1f5f9' : '#64748b'}} dir="auto">
                            {item.word}
                          </td>
                          <td style={{textAlign: 'center'}}>
                            <button
                              type="button"
                              className={`filter-status-pill ${item.enabled ? 'is-enabled' : 'is-disabled'}`}
                              onClick={() => handleToggleFilterWord(item.id)}
                              title={item.enabled ? 'کلیک برای غیرفعال‌سازی' : 'کلیک برای فعال‌سازی'}
                            >
                              {item.enabled ? 'فعال' : 'غیرفعال'}
                            </button>
                          </td>
                          <td style={{textAlign: 'center'}}>
                            <button
                              type="button"
                              className="icon-button trash small"
                              onClick={() => handleDeleteFilterWord(item.id)}
                              title="حذف از لیست"
                              aria-label="حذف از لیست"
                            >
                              🗑️
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div className="filter-modal-footer">
              <span style={{fontSize: '0.8rem', color: '#64748b'}}>
                مجموع کلمات: {filterWords.length} ({filterWords.filter(f => f.enabled).length} فعال)
              </span>
              <button type="button" className="ghost small" onClick={() => setFilterModalOpen(false)}>
                بستن پنجره
              </button>
            </div>
          </div>
        </div>
      )}

      {promptModalOpen && (
        <div className="filter-modal-backdrop" onClick={() => setPromptModalOpen(false)}>
          <div
            className="filter-modal prompt-modal"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="مدیریت قالب پرامپت ترجمه"
          >
            <div className="filter-modal-header">
              <div style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
                <span style={{fontSize: '1.2rem'}}>📜</span>
                <h3 style={{margin: 0, fontSize: '1.05rem', color: '#00ffcc'}}>مدیریت قالب پرامپت ترجمه</h3>
              </div>
              <button
                type="button"
                className="icon-button close"
                onClick={() => setPromptModalOpen(false)}
                aria-label="بستن"
              >
                ✕
              </button>
            </div>

            <p style={{margin: '8px 0 10px', fontSize: '0.85rem', color: '#94a3b8', lineHeight: 1.6}}>
              قالب اصلی دستورالعمل ترجمه را می‌توانید در کادر زیر شخصی‌سازی کنید. این متن در مرورگر ذخیره می‌شود و هنگام کلیک روی «کپی با پرامپت»، قوانین متن تبلیغاتی و لیست متون استخراج‌شده به‌صورت هوشمند به ادامهٔ آن افزوده خواهند شد.
            </p>

            <div className="prompt-modal-editor-wrap">
              <textarea
                className="prompt-modal-textarea"
                dir="auto"
                value={promptDraft}
                onChange={e => {
                  setPromptDraft(e.target.value);
                  setPromptSaveStatus('');
                }}
                placeholder="قالب پرامپت ترجمه را اینجا وارد کنید..."
                aria-label="متن قالب پرامپت"
              />
              <div className="prompt-modal-meta">
                <span>{promptDraft.split('\n').length} خط · {promptDraft.length.toLocaleString('fa-IR')} کاراکتر</span>
                {promptSaveStatus && (
                  <span style={{color: '#00ffcc', fontWeight: 600}}>{promptSaveStatus}</span>
                )}
              </div>
            </div>

            <div className="filter-modal-footer">
              <div style={{display: 'flex', gap: '8px', alignItems: 'center'}}>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => {
                    setPromptDraft(DEFAULT_TRANSLATION_PROMPT);
                    setPromptSaveStatus('به پیش‌فرض اولیه بازگردانده شد (جهت ذخیره، روی ذخیره تغییرات بزنید).');
                  }}
                  title="بازنشانی متن به قالب پیش‌فرض کارخانه"
                >
                  بازنشانی به پیش‌فرض 🔄
                </button>
                <button
                  type="button"
                  className="ghost small"
                  onClick={async () => {
                    await copyToClipboard(promptDraft);
                    setPromptSaveStatus('متن قالب کپی شد ✓');
                    setTimeout(() => setPromptSaveStatus(''), 2500);
                  }}
                  title="کپی کردن متن همین قالب در کلیپ‌بورد"
                >
                  کپی قالب 📋
                </button>
              </div>

              <div style={{display: 'flex', gap: '8px', alignItems: 'center'}}>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setPromptModalOpen(false)}
                >
                  بستن
                </button>
                <button
                  type="button"
                  className="primary small"
                  onClick={() => {
                    const trimmed = promptDraft.trim() || DEFAULT_TRANSLATION_PROMPT;
                    setCustomPrompt(trimmed);
                    saveStoredPromptTemplate(trimmed);
                    setPromptSaveStatus('قالب پرامپت با موفقیت ذخیره شد ✓');
                    setTimeout(() => {
                      setPromptSaveStatus('');
                      setPromptModalOpen(false);
                    }, 600);
                  }}
                >
                  ذخیره تغییرات 💾
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {reprocessConfirmOpen && (
        <Overlay label="تأیید پردازش مجدد" onBackdropClick={() => setReprocessConfirmOpen(false)}>
          <div style={{
            background: '#0e1726',
            border: '1px solid #7f1d1d',
            borderRadius: '10px',
            padding: '20px',
            maxWidth: '460px',
            width: '92%',
            margin: 'auto',
            boxShadow: '0 10px 40px rgba(0,0,0,0.6)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}>
            <h3 style={{margin: 0, fontSize: '1.05rem', color: '#fca5a5'}}>
              🔁 آغاز پردازش مجدد؟
            </h3>
            <p style={{margin: 0, color: '#e2e8f0', fontSize: '0.86rem', lineHeight: 1.9}}>
              نتیجهٔ تازه جای نتیجهٔ قبلی ({pages.length} صفحه) را در همین چپتر می‌گیرد و ترجمهٔ فعلی پاک می‌شود.
              {' '}اگر فقط دستت خورده، «انصراف» را بزن.
            </p>
            <div style={{display: 'flex', gap: '8px', justifyContent: 'flex-end'}}>
              <button
                type="button"
                className="batch-btn-compact ghost"
                onClick={() => setReprocessConfirmOpen(false)}
                autoFocus
              >
                انصراف
              </button>
              <button
                type="button"
                className="batch-btn-compact"
                style={{background: '#ef4444', color: '#fff', borderColor: '#ef4444', fontWeight: 700}}
                onClick={() => {
                  setReprocessConfirmOpen(false);
                  startProcessing();
                }}
              >
                بله، پردازش مجدد
              </button>
            </div>
          </div>
        </Overlay>
      )}

      {chapterCreateOpen && activeProjectMeta && (
        <ChapterCreateModal
          open={chapterCreateOpen}
          projectName={activeProjectMeta.name}
          nextChapterNumber={
            (chapters.reduce((max, c) => Math.max(max, c.chapterNumber || 0), 0) || 1) + 1
          }
          onClose={() => setChapterCreateOpen(false)}
          onCreateChapter={async (chData, files) => {
            const res = await fetch(`/api/projects/${activeProjectMeta.id}/chapters`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({
                name: chData.name,
                chapter_number: chData.chapterNumber,
                source_path: chData.sourcePath,
                source_mode: chData.sourceMode,
              }),
            });
            if (!res.ok) throw new Error('خطا در ایجاد چپتر');
            const newCh = await res.json();
            setChapters(prev => [...prev, {id: newCh.id, name: newCh.name, chapterNumber: newCh.chapterNumber}]);
            await handleSwitchChapter(newCh.id);
            setChapterCreateOpen(false);
          }}
        />
      )}
      {conflictPage && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="تعارض نسخهٔ ترجمه"
          data-overlay="modal"
        >
          <div
            role="alertdialog"
            aria-modal="true"
            style={{
              background: '#0f172a',
              border: '1px solid #f59e0b',
              borderRadius: '12px',
              padding: '24px 28px',
              maxWidth: '440px',
              width: '90%',
              margin: 'auto',
              color: '#f1f5f9',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              textAlign: 'center',
            }}
          >
            <div style={{fontSize: '1.05rem', fontWeight: 700, color: '#fbbf24'}}>
              تغییر منبع ترجمه
            </div>
            <div style={{fontSize: '0.94rem', color: '#e2e8f0'}}>
              منبع ترجمه این صفحه عوض شده است؛ متن را مرور و دوباره ذخیره کنید
            </div>
            <div style={{display: 'flex', justifyContent: 'center', gap: '10px', marginTop: '4px'}}>
              <button
                type="button"
                className="batch-btn-compact primary"
                onClick={async () => {
                  const target = conflictPage;
                  try {
                    const res = await call(
                      `/api/jobs/${target.page.jobId}/translation-source?promo=${promoAction}`,
                      undefined,
                      'منبع ترجمه',
                    );
                    const freshSource = await res.json();
                    setPages(prev =>
                      prev.map((p, idx) =>
                        idx === target.index
                          ? {
                              ...p,
                              revision: freshSource.revision ?? p.revision,
                              text: typeof freshSource.text === 'string' ? freshSource.text : p.text,
                              state: 'extracted',
                              error: undefined,
                            }
                          : p,
                      ),
                    );
                    setConflictPage(null);
                  } catch (err) {
                    setMessage(err instanceof Error ? err.message : 'خطا در بارگذاری منبع تازه');
                  }
                }}
              >
                بارگذاری منبع تازه
              </button>
              <button
                type="button"
                className="batch-btn-compact ghost"
                onClick={() => setConflictPage(null)}
              >
                بستن
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
