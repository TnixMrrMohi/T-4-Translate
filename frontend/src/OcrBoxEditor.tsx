import React, {useEffect, useRef, useState} from 'react';
import {RegionEditor} from './RegionEditor';

/** یک خط OCR با کادر مؤثرش (پیکسل تصویر اصلی به شکل [چپ، بالا، راست، پایین]). */
export type OcrBox = {
  number: number;
  block: number | null;
  box: number[];
  overridden: boolean;
  text: string;
};

/** یک بالن/ناحیه (کادر قرمز) و شمارهٔ خطوطی که درون آن هستند. */
export type OcrBlockBox = {number: number; lines: number[]; box: number[] | null; overridden: boolean};

type OcrBoxesDoc = {
  jobId: string; width: number; height: number; geometryRevision: string;
  lines: OcrBox[]; blocks: OcrBlockBox[];
};

type Selection = {kind: 'line' | 'block'; number: number};
type DragMode = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type BlockDrag = {number: number; mode: DragMode; x: number; y: number; origin: number[]; start: Record<number, number[]>; target: number[]};

export interface OcrBoxEditorProps {
  jobId: string;
  /** تصویر بدون کادر (source) که لایهٔ کادرها دقیقاً روی آن می‌نشیند. */
  imageSrc: string;
  imageAlt?: string;
  /** اندازهٔ صفحه؛ اگر صفر باشد از پاسخ سرور خوانده می‌شود. */
  width?: number;
  height?: number;
  /** فعال بودن ویرایش با ماوس/کیبورد (پیش‌فرض روشن). */
  active?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onSaved?: (boxes: OcrBox[]) => void;
  /** کادر این صفحه عوض شده (dirty=true) یا صفحه کاملاً بازسازی شده (dirty=false). */
  onDirty?: (jobId: string, dirty: boolean) => void;
  /** پاک‌سازی/درج این صفحه دوباره انجام شد؛ تصویرهای بیرون از ویرایشگر تازه شوند. */
  onRebuilt?: (jobId: string) => void;
}

const COMMIT_DELAY_MS = 400;
const MIN_SIDE = 8;
const HANDLES: Array<{mode: DragMode; x: number; y: number; cursor: string}> = [
  {mode: 'nw', x: 0, y: 0, cursor: 'nwse-resize'},
  {mode: 'n', x: 0.5, y: 0, cursor: 'ns-resize'},
  {mode: 'ne', x: 1, y: 0, cursor: 'nesw-resize'},
  {mode: 'e', x: 1, y: 0.5, cursor: 'ew-resize'},
  {mode: 'se', x: 1, y: 1, cursor: 'nwse-resize'},
  {mode: 's', x: 0.5, y: 1, cursor: 'ns-resize'},
  {mode: 'sw', x: 0, y: 1, cursor: 'nesw-resize'},
  {mode: 'w', x: 0, y: 0.5, cursor: 'ew-resize'},
];
const fa = (value: number) => String(value).replace(/\d/g, digit => '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]);
const percent = (value: number, total: number) => `${Math.max(0, Math.min(100, (value / Math.max(1, total)) * 100))}%`;
const isBox = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === 4 && value.every(item => Number.isFinite(item));
const union = (boxes: number[][]): number[] | null => boxes.length ? [
  Math.min(...boxes.map(box => box[0])), Math.min(...boxes.map(box => box[1])),
  Math.max(...boxes.map(box => box[2])), Math.max(...boxes.map(box => box[3])),
] : null;

/** جابه‌جایی یک کادر بدون بیرون رفتن از صفحه. */
export function shiftBox(box: number[], dx: number, dy: number, width: number, height: number): number[] {
  const shiftX = box[0] + dx < 0 ? -box[0] : (box[2] + dx > width ? width - box[2] : dx);
  const shiftY = box[1] + dy < 0 ? -box[1] : (box[3] + dy > height ? height - box[3] : dy);
  return [box[0] + shiftX, box[1] + shiftY, box[2] + shiftX, box[3] + shiftY];
}

/** تغییر اندازهٔ یک کادر از یک لبه/گوشه، بدون بیرون رفتن از صفحه (همان ریاضی RegionEditor). */
export function resizeBox(origin: number[], mode: DragMode, dx: number, dy: number, width: number, height: number): number[] {
  let [left, top, right, bottom] = origin;
  if (mode.includes('w')) left += dx;
  if (mode.includes('e')) right += dx;
  if (mode.includes('n')) top += dy;
  if (mode.includes('s')) bottom += dy;
  left = Math.max(0, Math.min(left, right - MIN_SIDE));
  top = Math.max(0, Math.min(top, bottom - MIN_SIDE));
  right = Math.max(left + MIN_SIDE, Math.min(right, width));
  bottom = Math.max(top + MIN_SIDE, Math.min(bottom, height));
  return [left, top, right, bottom];
}

/** کادر را با حفظ نسبت‌هایش از یک محدوده به محدودهٔ دیگر می‌برد (کشیدن کادر قرمز). */
export function remapBox(box: number[], from: number[], to: number[]): number[] {
  const scaleX = (to[2] - to[0]) / Math.max(1, from[2] - from[0]);
  const scaleY = (to[3] - to[1]) / Math.max(1, from[3] - from[1]);
  return [to[0] + (box[0] - from[0]) * scaleX, to[1] + (box[1] - from[1]) * scaleY,
          to[0] + (box[2] - from[0]) * scaleX, to[1] + (box[3] - from[1]) * scaleY].map(value => Math.round(value));
}

async function readError(response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => null) as {detail?: unknown} | null;
  return typeof body?.detail === 'string' ? body.detail : fallback;
}

/**
 * ویرایش دستی کادرهای آبی (هر خط) و قرمز (هر بالن) روی تصویر اصلی.
 *
 * کشیدن هیچ درخواستی نمی‌فرستد؛ فقط در پایان حرکت کادر عوض‌شده در صف می‌رود و پس از
 * یک مکث کوتاه با یک PUT کوچک ذخیره می‌شود. کشیدن کادر قرمز همهٔ خطوط داخلش را با
 * همان جابه‌جایی (و نسبت اندازه) می‌برد. ذخیرهٔ کادر هرگز پاک‌سازی/درج را اجرا نمی‌کند.
 */
export function OcrBoxEditor({jobId, imageSrc, imageAlt = '', width: widthProp = 0, height: heightProp = 0,
                              active = true, onBusyChange, onSaved, onDirty, onRebuilt}: OcrBoxEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const started = useRef(false);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [doc, setDoc] = useState<OcrBoxesDoc | null>(null);
  const [boxes, setBoxes] = useState<Record<number, number[]>>({});
  const [overridden, setOverridden] = useState<Record<number, boolean>>({});
  const [selected, setSelected] = useState<Selection | null>(null);
  const [hideLines, setHideLines] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  // کادرهایی که بعد از یک مکث یک‌جا ذخیره می‌شوند (null = بازگشت به خودکار).
  const pending = useRef<Record<number, number[] | null>>({});
  const timer = useRef<number | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const blockDrag = useRef<BlockDrag | null>(null);
  const lines = doc?.lines ?? [];
  const blocks = doc?.blocks ?? [];
  // آخرین وضعیت برای callbackهایی که بعد از await اجرا می‌شوند.
  const latest = useRef({lines, boxes, overridden});
  latest.current = {lines, boxes, overridden};

  const width = widthProp || doc?.width || 0;
  const height = heightProp || doc?.height || 0;

  const fetchDoc = async (): Promise<OcrBoxesDoc> => {
    const response = await fetch(`/api/jobs/${jobId}/ocr-boxes`);
    if (!response.ok) throw new Error(await readError(response, 'خواندن کادرهای OCR ناموفق بود.'));
    const data = await response.json() as OcrBoxesDoc;
    if (alive.current) {
      setDoc(data);
      setBoxes(Object.fromEntries((data.lines ?? []).filter(line => isBox(line.box)).map(line => [line.number, line.box])));
      setOverridden(Object.fromEntries((data.lines ?? []).filter(line => line.overridden).map(line => [line.number, true])));
    }
    return data;
  };

  // فقط صفحه‌هایی که نزدیک دید هستند کادرها را از سرور می‌خواهند و رسم می‌کنند.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const host = hostRef.current;
    if (!host) return;
    const observer = new IntersectionObserver(entries => {
      if (alive.current) setVisible(entries.some(entry => entry.isIntersecting));
    }, {rootMargin: '800px 0px'});
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
      // کادر عوض‌شده‌ای که هنوز ذخیره نشده با بسته‌شدن ویرایشگر گم نمی‌شود.
      const payload = pending.current;
      if (Object.keys(payload).length) {
        void fetch(`/api/jobs/${jobId}/ocr-boxes`, {method: 'PUT', keepalive: true,
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({lines: payload})}).catch(() => {});
      }
    };
  }, [jobId]);

  useEffect(() => {
    if (!visible || started.current) return;
    started.current = true;
    fetchDoc().catch(error => {if (alive.current) setNote(error instanceof Error ? error.message : 'خواندن کادرها ناموفق بود.');});
  }, [visible]);

  /** ذخیرهٔ صفِ کادرها؛ درخواست‌ها پشت سر هم اجرا می‌شوند تا پاسخ‌ها روی هم نیفتند. */
  const flush = () => {
    const payload = pending.current;
    pending.current = {};
    timer.current = null;
    if (!Object.keys(payload).length) return;
    chain.current = chain.current.then(async () => {
      if (alive.current) setSaving(true);
      onBusyChange?.(true);
      const resets = Object.values(payload).some(value => value === null);
      try {
        const response = await fetch(`/api/jobs/${jobId}/ocr-boxes`, {
          method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({lines: payload}),
        });
        if (!response.ok) throw new Error(await readError(response, 'ذخیرهٔ کادر ناموفق بود.'));
        let marks = latest.current.overridden;
        if (resets) {
          // کادر خودکارِ خط را فقط سرور می‌داند؛ فهرست تازه خوانده می‌شود.
          await fetchDoc();
        } else {
          const saved = (await response.json().catch(() => ({}))) as {boxes?: Record<string, number[]>};
          if (saved.boxes) {
            marks = Object.fromEntries(Object.keys(saved.boxes).map(key => [Number(key), true]));
            if (alive.current) setOverridden(marks);
          }
        }
        onDirty?.(jobId, true);
        const now = latest.current;
        onSaved?.(now.lines.map(line => ({...line, box: now.boxes[line.number] ?? line.box,
          overridden: Boolean(marks[line.number])})));
        if (alive.current) setNote(resets ? 'کادر خودکار برگشت و پیش‌نمایش بازسازی شد.' : 'کادر ذخیره شد؛ پاک‌سازی و درج تا زمانی که خودتان بخواهید اجرا نمی‌شوند.');
      } catch (error) {
        if (alive.current) setNote(error instanceof Error ? error.message : 'ذخیرهٔ کادر ناموفق بود.');
        await fetchDoc().catch(() => {});
      } finally {
        if (alive.current) setSaving(false);
        onBusyChange?.(false);
      }
    });
  };

  const queue = (number: number, box: number[] | null) => {
    pending.current[number] = box;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, COMMIT_DELAY_MS);
  };

  const select = (kind: Selection['kind'], number: number) => setSelected({kind, number});
  const blockBox = (block: OcrBlockBox) => union(block.lines.map(number => latest.current.boxes[number]).filter(isBox));
  const overriddenCount = Object.values(overridden).filter(Boolean).length;

  const selectedLine = selected?.kind === 'line' ? lines.find(line => line.number === selected.number) ?? null : null;
  const selectedBlock = selected?.kind === 'block'
    ? (blocks.find(block => block.number === selected.number) ?? null)
    : (selectedLine?.block != null ? blocks.find(block => block.number === selectedLine.block) ?? null : null);

  const nudge = (direction: [number, number]) => {
    if (!selected || !width || !height || rebuilding || blockDrag.current) return;
    if (selected.kind === 'line') {
      const box = boxes[selected.number];
      if (!box) return;
      // کادر در وضعیت هم به‌روز می‌شود تا کادر بصری فوراً حرکت کند و
      // فشار بعدی کلید جهت‌نما از پایهٔ تازه محاسبه شود (جمع‌شدن جابه‌جایی‌ها).
      const moved = shiftBox(box, direction[0], direction[1], width, height);
      setBoxes(old => ({...old, [selected.number]: moved}));
      queue(selected.number, moved);
      return;
    }
    const block = blocks.find(item => item.number === selected.number);
    const origin = block ? blockBox(block) : null;
    if (!block || !origin) return;
    const moved = shiftBox(origin, direction[0], direction[1], width, height);
    if (moved.join() === origin.join()) return;
    commitBlock(block.number, origin, moved);
  };

  /** خطوط یک ناحیه را از «مبدأ» به «مقصد» می‌برد و هر کدام را برای ذخیره در صف می‌گذارد. */
  const commitBlock = (number: number, from: number[], to: number[]) => {
    const block = blocks.find(item => item.number === number);
    if (!block) return;
    const moved: Record<number, number[]> = {};
    block.lines.forEach(line => {
      const box = latest.current.boxes[line];
      if (box) moved[line] = remapBox(box, from, to);
    });
    if (!Object.keys(moved).length) return;
    setBoxes(old => ({...old, ...moved}));
    Object.entries(moved).forEach(([line, box]) => queue(Number(line), box));
  };

  const onKey = (event: React.KeyboardEvent) => {
    const delta = event.shiftKey ? 10 : 1;
    const directions: Record<string, [number, number]> = {
      ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, -delta], ArrowDown: [0, delta],
    };
    const direction = directions[event.key];
    if (!direction) return;
    event.preventDefault();
    nudge(direction);
  };

  /** کشیدن کادر قرمز (خودش یا دستگیره‌هایش): خطوط داخلش نسبت به مبدأ لحظهٔ شروع حرکت می‌کنند. */
  const blockDown = (block: OcrBlockBox, mode: DragMode, event: React.PointerEvent) => {
    if (!active || rebuilding || blockBox(block) === null) return;
    select('block', block.number);
    const start: Record<number, number[]> = {};
    block.lines.forEach(line => {
      const box = latest.current.boxes[line];
      if (box) start[line] = box;
    });
    blockDrag.current = {number: block.number, mode, x: event.clientX, y: event.clientY,
                         origin: blockBox(block) ?? [0, 0, 0, 0], start, target: blockBox(block) ?? [0, 0, 0, 0]};
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
  };

  const blockMove = (event: React.PointerEvent) => {
    const state = blockDrag.current;
    const rect = layerRef.current?.getBoundingClientRect();
    if (!state || !rect || rect.width <= 0) return;
    const dx = Math.round((event.clientX - state.x) * (width / rect.width));
    const dy = Math.round((event.clientY - state.y) * (height / rect.height));
    const target = state.mode === 'move' ? shiftBox(state.origin, dx, dy, width, height)
      : resizeBox(state.origin, state.mode, dx, dy, width, height);
    state.target = target;
    // نمایش زنده: خطوط از کادرِ لحظهٔ شروع (نه وضعیت فعلی) بازنگاشت می‌شوند.
    setBoxes(old => ({...old, ...Object.fromEntries(Object.entries(state.start)
      .map(([line, box]) => [Number(line), remapBox(box, state.origin, target)]))}));
  };

  const blockUp = () => {
    const state = blockDrag.current;
    blockDrag.current = null;
    if (!state || state.target.join() === state.origin.join()) return;
    // موقعیت‌های مبنای محاسبه همان لحظهٔ شروع کشیدن است، نه وضعیت زندهٔ فعلی؛
    // وگرنه چون blockMove کادرها را از قبل جابه‌جا کرده، جابه‌جایی دو بار اعمال می‌شود.
    const moved: Record<number, number[]> = {};
    Object.entries(state.start).forEach(([line, box]) => {
      moved[Number(line)] = remapBox(box, state.origin, state.target);
    });
    setBoxes(old => ({...old, ...moved}));
    Object.entries(moved).forEach(([line, box]) => queue(Number(line), box));
  };

  const resetAll = async () => {
    if (!overriddenCount || saving) return;
    setSaving(true);
    onBusyChange?.(true);
    try {
      const response = await fetch(`/api/jobs/${jobId}/ocr-boxes`, {method: 'DELETE'});
      if (!response.ok) throw new Error(await readError(response, 'بازگشت به کادرهای خودکار ناموفق بود.'));
      pending.current = {};
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      await fetchDoc();
      onDirty?.(jobId, true);
      setNote('همهٔ کادرها به حالت خودکار برگشتند؛ پیش‌نمایش بازسازی شد.');
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'بازگشت به کادرهای خودکار ناموفق بود.');
    } finally {
      setSaving(false);
      onBusyChange?.(false);
    }
  };

  /** «پاک‌سازی مجدد این ناحیه»: فقط همان ناحیهٔ همین صفحه، با کادرهای تازه. */
  const reclean = async () => {
    const number = selectedBlock?.number;
    if (number == null || rebuilding) return;
    setRebuilding(true);
    onBusyChange?.(true);
    setNote(`در حال پاک‌سازی مجدد ناحیهٔ ${fa(number)}…`);
    try {
      const response = await fetch(`/api/jobs/${jobId}/clean`, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({areas: [number]}),
      });
      if (!response.ok) throw new Error(await readError(response, 'پاک‌سازی مجدد ناموفق بود.'));
      setNote(`ناحیهٔ ${fa(number)} با کادر تازه پاک‌سازی شد؛ برای نوشتن ترجمه «درج دوبارهٔ ترجمه» را بزنید.`);
      onRebuilt?.(jobId);
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'پاک‌سازی مجدد ناموفق بود.');
    } finally {
      setRebuilding(false);
      onBusyChange?.(false);
    }
  };

  /** «درج دوبارهٔ ترجمه»: اگر پاک‌سازی با کادر تازه هم‌خوان نبود، اول همان صفحه پاک و بعد درج می‌شود. */
  const rerender = async () => {
    if (rebuilding) return;
    setRebuilding(true);
    onBusyChange?.(true);
    setNote('در حال درج دوبارهٔ ترجمه…');
    try {
      let response = await fetch(`/api/jobs/${jobId}/render`, {method: 'POST'});
      if (!response.ok) {
        const detail = await readError(response, 'درج ترجمه ناموفق بود.');
        if (response.status !== 409 || !detail.includes('پاک‌سازی')) throw new Error(detail);
        setNote('پاک‌سازی این صفحه با کادر تازه لازم است؛ در حال پاک‌سازی…');
        const clean = await fetch(`/api/jobs/${jobId}/clean`, {method: 'POST'});
        if (!clean.ok) throw new Error(await readError(clean, 'پاک‌سازی ناموفق بود.'));
        response = await fetch(`/api/jobs/${jobId}/render`, {method: 'POST'});
        if (!response.ok) throw new Error(await readError(response, 'درج ترجمه ناموفق بود.'));
      }
      setNote('ترجمه با کادرهای تازه درج شد.');
      onDirty?.(jobId, false);
      onRebuilt?.(jobId);
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'درج ترجمه ناموفق بود.');
    } finally {
      setRebuilding(false);
      onBusyChange?.(false);
    }
  };

  const position = (box: number[]) => ({
    left: percent(box[0], width), top: percent(box[1], height),
    width: percent(box[2] - box[0], width), height: percent(box[3] - box[1], height),
  });
  const isSelected = (kind: Selection['kind'], number: number) => selected?.kind === kind && selected.number === number;
  const editBox = selectedLine ? boxes[selectedLine.number] : null;

  return (
    <div className="ocr-box-editor" ref={hostRef}>
      <img src={imageSrc} alt={imageAlt} draggable={false} />
      {doc && visible && width > 0 && height > 0 && (
        <div className="ocr-box-layer" ref={layerRef} onClick={event => event.stopPropagation()}
          onPointerDown={event => {if (event.target === event.currentTarget) setSelected(null);}}>
          {blocks.map(block => {
            const box = blockBox(block);
            if (!box) return null;
            const activeBox = isSelected('block', block.number);
            return (
              <div key={`block-${block.number}`} role="button" tabIndex={0} aria-pressed={activeBox}
                className={`ocr-box-block${activeBox ? ' is-active' : ''}`}
                style={position(box)} aria-label={`کادر ناحیهٔ ${fa(block.number)}`}
                onPointerDown={event => blockDown(block, 'move', event)} onPointerMove={blockMove}
                onPointerUp={() => window.setTimeout(blockUp, 0)} onKeyDown={onKey}>
                <span title="کادر قرمز را بکشید تا همهٔ خطوط داخلش با همان جابه‌جایی حرکت کنند">{fa(block.number)}</span>
                {activeBox && HANDLES.map(handle => (
                  <span key={handle.mode} className={`ocr-box-handle ocr-box-handle-${handle.mode}`}
                    aria-label={`دستگیرهٔ ${handle.mode}`} style={{left: `${handle.x * 100}%`, top: `${handle.y * 100}%`, cursor: handle.cursor}}
                    onPointerDown={event => blockDown(block, handle.mode, event)} onPointerMove={blockMove}
                    onPointerUp={() => window.setTimeout(blockUp, 0)} />
                ))}
              </div>
            );
          })}
          {!hideLines && lines.map(line => {
            const box = boxes[line.number];
            if (!box) return null;
            const activeBox = isSelected('line', line.number);
            return (
              <div key={`line-${line.number}`} role="button" tabIndex={0}
                className={`ocr-box-line${overridden[line.number] ? ' is-overridden' : ''}${activeBox ? ' is-active' : ''}`}
                style={position(box)} aria-label={`کادر خط ${fa(line.number)}`} aria-pressed={activeBox}
                title={line.text}
                onPointerDown={() => select('line', line.number)} onKeyDown={onKey}>
                {activeBox && <span>{fa(line.number)}</span>}
              </div>
            );
          })}
          {active && editBox && selectedLine && (
            <RegionEditor box={editBox} pageWidth={width} pageHeight={height} pageRef={layerRef}
              ariaLabel={`ویرایش کادر خط ${fa(selectedLine.number)}`}
              onChange={box => setBoxes(old => ({...old, [selectedLine.number]: box}))}
              onCommit={box => queue(selectedLine.number, box)} />
          )}
          <div className="ocr-box-toolbar" role="toolbar" aria-label="ویرایش کادرهای خطوط و بالن‌ها" onPointerDown={event => event.stopPropagation()}>
            <span>{overriddenCount ? `${fa(overriddenCount)} کادر ویرایش‌شده` : 'کادرها خودکارند'}</span>
            <button type="button" className="ghost small" aria-pressed={hideLines} disabled={saving}
              onClick={() => setHideLines(value => !value)}>
              {hideLines ? 'نمایش کادرهای آبی' : 'پنهان‌کردن کادرهای آبی'}
            </button>
            <button type="button" className="ghost small" disabled={!overriddenCount || saving} onClick={() => void resetAll()}>
              بازگشت همه به خودکار
            </button>
            {selectedLine && (
              <>
                <b>خط {fa(selectedLine.number)}</b>
                <span className="ocr-box-text" title={selectedLine.text}>{selectedLine.text || '(بدون متن)'}</span>
                {overridden[selectedLine.number] && (
                  <button type="button" className="ghost small" disabled={saving} onClick={() => queue(selectedLine.number, null)}>
                    بازگشت به خودکار
                  </button>
                )}
              </>
            )}
            {selected?.kind === 'block' && <b>ناحیهٔ {fa(selected.number)}</b>}
            {selectedBlock && (
              <>
                <button type="button" className="ghost small" disabled={rebuilding || saving} onClick={() => void reclean()}>
                  پاک‌سازی مجدد این ناحیه
                </button>
                <button type="button" className="ocr small" disabled={rebuilding || saving} onClick={() => void rerender()}>
                  درج دوبارهٔ ترجمه
                </button>
              </>
            )}
            {note && <span role="status">{note}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
