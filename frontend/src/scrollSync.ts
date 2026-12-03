import {toEnglishDigits} from './BatchPanel';

const HEADER_REGEX =
  /^(?:[\s\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\\*`]+)?===\s*(?:(?:صفحه|page)\s*)?([0-9۰-۹٠-٩]+)(?:\s*\|\s*.+?)?\s*===/i;

/**
 * خطوط متن را پیمایش کرده و شماره خط شروع هر صفحه را مشخص می‌کند.
 * نگاشت: pageNumber -> 0-based lineIndex
 */
export function findPageLineOffsets(text: string): Map<number, number> {
  const result = new Map<number, number>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = HEADER_REGEX.exec(lines[i].trim());
    if (match) {
      const pageNum = Number(toEnglishDigits(match[1]));
      if (!isNaN(pageNum) && !result.has(pageNum)) {
        result.set(pageNum, i);
      }
    }
  }
  return result;
}

/**
 * اگر صفحهٔ هدف مستقیماً در نگاشت خطوط نباشد (مثلاً صفحهٔ بدون متن یا حذف‌شده توسط هوش مصنوعی)،
 * نزدیک‌ترین صفحهٔ قبلی (و در نبود آن، اولین صفحهٔ بعدی) را برمی‌گرداند.
 */
export function findNearestLineForPage(
  pageLineMap: Map<number, number>,
  targetPage: number
): number | null {
  if (pageLineMap.size === 0) return null;
  const exact = pageLineMap.get(targetPage);
  if (typeof exact === 'number') return exact;

  let bestPrevPage = -Infinity;
  let bestPrevLine: number | null = null;
  let bestNextPage = Infinity;
  let bestNextLine: number | null = null;

  for (const [page, line] of pageLineMap.entries()) {
    if (page < targetPage && page > bestPrevPage) {
      bestPrevPage = page;
      bestPrevLine = line;
    } else if (page > targetPage && page < bestNextPage) {
      bestNextPage = page;
      bestNextLine = line;
    }
  }

  return bestPrevLine ?? bestNextLine;
}

/**
 * با توجه به شماره خط، موقعیت اسکرول را در المان محاسبه می‌کند به‌طوری‌که خط هدف
 * در ابتدای کادر اسکرول قرار گیرد (یا با یک فاصلهٔ مناسب از بالا جهت وضوح بیشتر).
 */
export function estimateScrollTopForLine(
  lineIndex: number,
  totalLines: number,
  scrollHeight: number,
  clientHeight: number
): number {
  if (totalLines <= 1 || scrollHeight <= clientHeight) return 0;
  const approxLineHeight = scrollHeight / totalLines;
  const targetTop = Math.max(0, lineIndex * approxLineHeight - 12);
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  return Math.min(maxScroll, Math.round(targetTop));
}

/**
 * با توجه به موقعیت اسکرول در جعبه متن، صفحهٔ فعال متناظر را تخمین می‌زند.
 */
export function findActivePageFromTextScroll(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  pageLineMap: Map<number, number>,
  totalLines: number
): number | null {
  if (pageLineMap.size === 0 || totalLines <= 0) return null;
  const approxLineHeight = scrollHeight / totalLines;
  const currentLine = (scrollTop + 12) / approxLineHeight;

  let activePage: number | null = null;
  let minDiff = Infinity;

  // صفحه‌ای را انتخاب می‌کنیم که خط آن به خط جاری نزدیک‌ترین و قبل از آن باشد
  for (const [page, line] of pageLineMap.entries()) {
    if (line <= currentLine + 1) {
      const diff = currentLine - line;
      if (diff < minDiff) {
        minDiff = diff;
        activePage = page;
      }
    }
  }

  // اگر چیزی پیدا نشد، اولین صفحه موجود
  if (activePage === null && pageLineMap.size > 0) {
    activePage = Array.from(pageLineMap.keys())[0];
  }

  return activePage;
}

/**
 * با توجه به اسکرول در جعبه تصاویر، صفحهٔ متناظری که در دید کاربر است را می‌یابد.
 */
export function findActivePageFromImageScroll(
  containerScrollTop: number,
  itemOffsets: Array<{page: number; top: number; height: number}>
): number | null {
  if (!itemOffsets.length) return null;

  // نقطه‌ای را در نظر می‌گیریم که کمی پایین‌تر از لبه بالای اسکرول است (مثلاً 100 پیکسل)
  const probePoint = containerScrollTop + 80;

  for (let i = 0; i < itemOffsets.length; i++) {
    const item = itemOffsets[i];
    if (probePoint >= item.top && probePoint <= item.top + item.height) {
      return item.page;
    }
  }

  // اگر به انتهای اسکرول نزدیک باشد، آخرین صفحه
  const last = itemOffsets[itemOffsets.length - 1];
  if (containerScrollTop >= last.top) {
    return last.page;
  }

  return itemOffsets[0].page;
}

interface MirrorCacheEntry {
  text: string;
  width: number;
  font: string;
  lineOffsets: Map<number, number>;
}

const mirrorCache = new WeakMap<HTMLTextAreaElement, MirrorCacheEntry>();

/**
 * موقعیت دقیق scrollTop یک خط مشخص را در `<textarea>` (با در نظر گرفتن شکست خودکار خطوط و جهت RTL/LTR)
 * محاسبه می‌کند و نتیجه را برای همان متن و عرض کش می‌کند.
 */
export function getTextareaLineScrollTop(
  textarea: HTMLTextAreaElement,
  text: string,
  lineIndex: number,
  totalLines: number,
  targetLines?: Iterable<number>
): number {
  const {scrollHeight, clientHeight, clientWidth} = textarea;
  if (totalLines <= 1 || scrollHeight <= clientHeight) return 0;

  if (typeof document === 'undefined' || clientWidth <= 0) {
    return estimateScrollTopForLine(lineIndex, totalLines, scrollHeight, clientHeight);
  }

  const style = window.getComputedStyle(textarea);
  const fontKey = `${style.font}|${style.lineHeight}|${style.direction}`;
  let cached = mirrorCache.get(textarea);

  if (
    !cached ||
    cached.text !== text ||
    cached.width !== clientWidth ||
    cached.font !== fontKey ||
    !cached.lineOffsets.has(lineIndex)
  ) {
    const lineSet = new Set<number>(targetLines ?? []);
    lineSet.add(lineIndex);

    const wrapper = document.createElement('div');
    wrapper.setAttribute('aria-hidden', 'true');
    wrapper.style.position = 'fixed';
    wrapper.style.top = '-99999px';
    wrapper.style.left = '-99999px';
    wrapper.style.visibility = 'hidden';
    wrapper.style.pointerEvents = 'none';

    const mirror = document.createElement('div');
    mirror.style.position = 'relative';
    mirror.style.boxSizing = 'border-box';
    mirror.style.width = `${clientWidth}px`;
    mirror.style.paddingTop = style.paddingTop;
    mirror.style.paddingRight = style.paddingRight;
    mirror.style.paddingBottom = style.paddingBottom;
    mirror.style.paddingLeft = style.paddingLeft;
    mirror.style.fontFamily = style.fontFamily;
    mirror.style.fontSize = style.fontSize;
    mirror.style.fontWeight = style.fontWeight;
    mirror.style.fontStyle = style.fontStyle;
    mirror.style.letterSpacing = style.letterSpacing;
    mirror.style.lineHeight = style.lineHeight;
    mirror.style.wordSpacing = style.wordSpacing;
    mirror.style.textIndent = style.textIndent;
    mirror.style.textTransform = style.textTransform;
    mirror.style.direction = style.direction;
    mirror.style.textAlign = style.textAlign;
    mirror.style.whiteSpace = 'pre-wrap';
    mirror.style.overflowWrap = 'break-word';
    mirror.style.wordWrap = 'break-word';
    mirror.style.tabSize = style.tabSize;

    const lines = text.split(/\r?\n/);
    const markers = new Map<number, HTMLSpanElement>();
    const frag = document.createDocumentFragment();
    let chunk = '';

    for (let i = 0; i < lines.length; i++) {
      if (lineSet.has(i)) {
        if (chunk) {
          frag.appendChild(document.createTextNode(chunk));
          chunk = '';
        }
        const marker = document.createElement('span');
        marker.style.display = 'inline-block';
        marker.style.width = '0px';
        marker.style.height = '0px';
        frag.appendChild(marker);
        markers.set(i, marker);
      }
      chunk += (i < lines.length - 1 ? `${lines[i]}\n` : lines[i]);
    }
    if (chunk) {
      frag.appendChild(document.createTextNode(chunk));
    }

    mirror.appendChild(frag);
    wrapper.appendChild(mirror);
    document.body.appendChild(wrapper);

    const lineOffsets = new Map<number, number>();
    for (const [idx, marker] of markers.entries()) {
      lineOffsets.set(idx, marker.offsetTop);
    }

    document.body.removeChild(wrapper);

    cached = {text, width: clientWidth, font: fontKey, lineOffsets};
    mirrorCache.set(textarea, cached);
  }

  const measuredTop = cached.lineOffsets.get(lineIndex);
  if (typeof measuredTop !== 'number') {
    return estimateScrollTopForLine(lineIndex, totalLines, scrollHeight, clientHeight);
  }

  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  return Math.min(maxScroll, Math.max(0, Math.round(measuredTop - 12)));
}
