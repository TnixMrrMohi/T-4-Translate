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
type BlockDrag = {number: number; mode: DragMode; x: number; y: number; origin: number[]; target: number[]};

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
  /** تابع «همین حالا هر کادر ذخیره‌نشده را بنویس و تا پایانش صبر کن» را به والد می‌دهد. */
  onFlushReady?: (flush: () => Promise<void>) => (() => void) | void;
}

const COMMIT_DELAY_MS = 400;
const MIN_SIDE = 8;
/** ضخامت نوار داخلی دور کادر قرمز برای گرفتنش، حتی وقتی خط آبی چسبیده است. */
export const GRIP_PX = 8;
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

/** تغییر اندازهٔ یک کادر از یک لبه/گوشه، بدون بیرون رفتن از صفحه (همان ریاضی RegionEditor).
 *
 * هر لبهٔ متحرک فقط بین لبهٔ مقابل (به‌فاصلهٔ MIN_SIDE) و لبهٔ صفحه محدود می‌شود؛
 * پس کشیدن یک گوشه به بیرونِ لبهٔ مقابل، لبهٔ ثابت را جابه‌جا نمی‌کند.
 */
export function resizeBox(origin: number[], mode: DragMode, dx: number, dy: number, width: number, height: number): number[] {
  let [left, top, right, bottom] = origin;
  if (mode.includes('w')) left = Math.max(0, Math.min(left + dx, right - MIN_SIDE));
  if (mode.includes('e')) right = Math.min(width, Math.max(right + dx, left + MIN_SIDE));
  if (mode.includes('n')) top = Math.max(0, Math.min(top + dy, bottom - MIN_SIDE));
  if (mode.includes('s')) bottom = Math.min(height, Math.max(bottom + dy, top + MIN_SIDE));
  return [left, top, right, bottom];
}

async function readError(response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => null) as {detail?: unknown} | null;
  return typeof body?.detail === 'string' ? body.detail : fallback;
}

/**
 * ویرایش دستی کادرهای آبی (هر خط) و قرمز (هر بالن) روی تصویر اصلی.
 *
 * دو لایه مستقل‌اند: جابه‌جایی خط آبی فقط همان خط را عوض می‌کند و جابه‌جایی کادر
 * قرمز فقط ناحیهٔ پاک‌سازی همان بلوک را. کشیدن هیچ درخواستی نمی‌فرستد؛ فقط در پایان
 * حرکت یک PUT کوچک با همان کادرهای عوض‌شده می‌رود. ذخیرهٔ کادر هرگز پاک‌سازی یا
 * درج ترجمه را اجرا نمی‌کند.
 */
export function OcrBoxEditor({jobId, imageSrc, imageAlt = '', width: widthProp = 0, height: heightProp = 0,
                              active = true, onBusyChange, onSaved, onDirty, onFlushReady}: OcrBoxEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const started = useRef(false);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [doc, setDoc] = useState<OcrBoxesDoc | null>(null);
  const [boxes, setBoxes] = useState<Record<number, number[]>>({});
  const [blockBoxes, setBlockBoxes] = useState<Record<number, number[]>>({});
  const [overridden, setOverridden] = useState<Record<number, boolean>>({});
  const [selected, setSelected] = useState<Selection | null>(null);
  const [error, setError] = useState('');
  // کادرهایی که بعد از یک مکث با یک PUT ذخیره می‌شوند (null = بازگشت به خودکار).
  const pendingLines = useRef<Record<number, number[] | null>>({});
  const pendingBlocks = useRef<Record<number, number[] | null>>({});
  const timer = useRef<number | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const blockDrag = useRef<BlockDrag | null>(null);
  const lines = doc?.lines ?? [];
  const blocks = doc?.blocks ?? [];
  // آخرین وضعیت برای callbackهایی که بعد از await اجرا می‌شوند.
  const latest = useRef({lines, boxes, blockBoxes, overridden});
  latest.current = {lines, boxes, blockBoxes, overridden};

  const width = widthProp || doc?.width || 0;
  const height = heightProp || doc?.height || 0;

  const fetchDoc = async (): Promise<OcrBoxesDoc> => {
    const response = await fetch(`/api/jobs/${jobId}/ocr-boxes`);
    if (!response.ok) throw new Error(await readError(response, 'خواندن کادرهای OCR ناموفق بود.'));
    const data = await response.json() as OcrBoxesDoc;
    if (alive.current) {
      setDoc(data);
      setBoxes(Object.fromEntries((data.lines ?? []).filter(line => isBox(line.box)).map(line => [line.number, line.box])));
      const blockMap: Record<number, number[]> = {};
      for (const block of data.blocks ?? []) {
        if (isBox(block.box)) blockMap[block.number] = block.box;
      }
      setBlockBoxes(blockMap);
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
      const linesPayload = pendingLines.current;
      const blocksPayload = pendingBlocks.current;
      if (Object.keys(linesPayload).length || Object.keys(blocksPayload).length) {
        void fetch(`/api/jobs/${jobId}/ocr-boxes`, {method: 'PUT', keepalive: true,
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({lines: linesPayload, blocks: blocksPayload})}).catch(() => {});
      }
    };
  }, [jobId]);

  useEffect(() => {
    if (!visible || started.current) return;
    started.current = true;
    fetchDoc().catch(error => {
      if (alive.current) setError(error instanceof Error ? error.message : 'خواندن کادرها ناموفق بود.');
    });
  }, [visible]);

  /** ذخیرهٔ صف؛ درخواست‌ها پشت سر هم اجرا می‌شوند تا پاسخ‌ها روی هم نیفتند. */
  const flush = () => {
    const linePayload = pendingLines.current;
    const blockPayload = pendingBlocks.current;
    pendingLines.current = {};
    pendingBlocks.current = {};
    timer.current = null;
    if (!Object.keys(linePayload).length && !Object.keys(blockPayload).length) return;
    chain.current = chain.current.then(async () => {
      onBusyChange?.(true);
      const resets = [...Object.values(linePayload), ...Object.values(blockPayload)].some(value => value === null);
      try {
        const response = await fetch(`/api/jobs/${jobId}/ocr-boxes`, {
          method: 'PUT', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({lines: linePayload, blocks: blockPayload}),
        });
        if (!response.ok) throw new Error(await readError(response, 'ذخیرهٔ کادر ناموفق بود.'));
        let marks = latest.current.overridden;
        if (resets) {
          // کادر خودکار را فقط سرور می‌داند؛ فهرست تازه خوانده می‌شود.
          await fetchDoc();
        } else {
          const saved = (await response.json().catch(() => ({}))) as {
            boxes?: Record<string, number[]>; blockBoxes?: Record<string, number[]>;
          };
          if (saved.boxes) {
            marks = Object.fromEntries(Object.keys(saved.boxes).map(key => [Number(key), true]));
            if (alive.current) setOverridden(marks);
          }
          if (saved.blockBoxes && alive.current) {
            setBlockBoxes(Object.fromEntries(Object.entries(saved.blockBoxes)
              .filter(([, box]) => isBox(box)).map(([key, box]) => [Number(key), box])));
          }
        }
        if (alive.current) setError('');
        onDirty?.(jobId, true);
        const now = latest.current;
        onSaved?.(now.lines.map(line => ({...line, box: now.boxes[line.number] ?? line.box,
          overridden: Boolean(marks[line.number])})));
      } catch (error) {
        if (alive.current) setError(error instanceof Error ? error.message : 'ذخیرهٔ کادر ناموفق بود.');
        await fetchDoc().catch(() => {});
      } finally {
        onBusyChange?.(false);
      }
    });
  };

  /** همهٔ کادرهای صف را بی‌درنگ می‌نویسد و تا پایان درخواست صبر می‌کند؛ والد پیش از
   * تازه‌کردن پیش‌نمایش همین را صدا می‌زند تا ذخیره قطعی شود (بدون تأخیر زمانی). */
  const flushNow = async () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    flush();
    await chain.current;
  };
  const flushNowRef = useRef(flushNow);
  flushNowRef.current = flushNow;
  const registerFlush = useRef(onFlushReady);
  registerFlush.current = onFlushReady;
  useEffect(() => {
    const register = registerFlush.current;
    if (!register) return;
    const unsubscribe = register(() => flushNowRef.current());
    return typeof unsubscribe === 'function' ? unsubscribe : undefined;
  }, []);

  const schedule = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, COMMIT_DELAY_MS);
  };
  const queueLine = (number: number, box: number[] | null) => {
    pendingLines.current[number] = box;
    schedule();
  };
  const queueBlock = (number: number, box: number[] | null) => {
    pendingBlocks.current[number] = box;
    schedule();
  };

  const select = (kind: Selection['kind'], number: number) => setSelected({kind, number});
  const blockBox = (block: OcrBlockBox) => latest.current.blockBoxes[block.number]
    ?? (isBox(block.box) ? block.box : union(block.lines.map(number => latest.current.boxes[number]).filter(isBox)));

  const selectedLine = selected?.kind === 'line' ? lines.find(line => line.number === selected.number) ?? null : null;
  const selectedBlock = selected?.kind === 'block'
    ? (blocks.find(block => block.number === selected.number) ?? null)
    : (selectedLine?.block != null ? blocks.find(block => block.number === selectedLine.block) ?? null : null);

  const nudge = (direction: [number, number]) => {
    if (!selected || !width || !height || blockDrag.current) return;
    if (selected.kind === 'line') {
      const box = boxes[selected.number];
      if (!box) return;
      // کادر در وضعیت هم به‌روز می‌شود تا کادر بصری فوراً حرکت کند و
      // فشار بعدی کلید جهت‌نما از پایهٔ تازه محاسبه شود (جمع‌شدن جابه‌جایی‌ها).
      const moved = shiftBox(box, direction[0], direction[1], width, height);
      setBoxes(old => ({...old, [selected.number]: moved}));
      queueLine(selected.number, moved);
      return;
    }
    const block = blocks.find(item => item.number === selected.number);
    const origin = block ? blockBox(block) : null;
    if (!block || !origin) return;
    const moved = shiftBox(origin, direction[0], direction[1], width, height);
    if (moved.join() === origin.join()) return;
    setBlockBoxes(old => ({...old, [block.number]: moved}));
    queueBlock(block.number, moved);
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

  /** کشیدن کادر قرمز فقط همان ناحیه را عوض می‌کند؛ خطوط آبی داخلش دست نمی‌خورند. */
  const blockDown = (block: OcrBlockBox, mode: DragMode, event: React.PointerEvent) => {
    const origin = blockBox(block);
    if (!active || !origin) return;
    select('block', block.number);
    blockDrag.current = {number: block.number, mode, x: event.clientX, y: event.clientY,
                         origin, target: origin};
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
    setBlockBoxes(old => ({...old, [state.number]: target}));
  };

  const blockUp = () => {
    const state = blockDrag.current;
    blockDrag.current = null;
    if (!state || state.target.join() === state.origin.join()) return;
    queueBlock(state.number, state.target);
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
                <span>{fa(block.number)}</span>
              </div>
            );
          })}
          {lines.map(line => {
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
          {/* نوار داخلی کادر قرمز بالای کادرهای آبی رسم می‌شود تا وقتی یک خط آبی به لبهٔ
              ناحیه چسبیده، باز هم گرفتن کادر قرمز با موس ممکن باشد. دستگیره‌های تغییر
              اندازهٔ کادر قرمز هم همین‌جا و بالاتر از این نوارها می‌آیند. */}
          {blocks.map(block => {
            const box = blockBox(block);
            if (!box) return null;
            const [left, top, right, bottom] = box;
            const spanX = percent(right - left, width);
            const spanY = percent(bottom - top, height);
            const gripStyle = {
              top: {left: percent(left, width), top: percent(top, height), width: spanX, height: GRIP_PX},
              bottom: {left: percent(left, width), top: `calc(${percent(bottom, height)} - ${GRIP_PX}px)`,
                       width: spanX, height: GRIP_PX},
              left: {left: percent(left, width), top: `calc(${percent(top, height)} + ${GRIP_PX}px)`,
                     width: GRIP_PX, height: `calc(${spanY} - ${GRIP_PX * 2}px)`},
              right: {left: `calc(${percent(right, width)} - ${GRIP_PX}px)`,
                      top: `calc(${percent(top, height)} + ${GRIP_PX}px)`,
                      width: GRIP_PX, height: `calc(${spanY} - ${GRIP_PX * 2}px)`},
            } as const;
            return (
              <React.Fragment key={`grip-${block.number}`}>
                {(Object.keys(gripStyle) as Array<keyof typeof gripStyle>).map(side => (
                  <span key={side} className={`ocr-box-grip ocr-box-grip-${side}`} style={gripStyle[side]}
                    data-block={block.number} aria-hidden="true"
                    onPointerDown={event => blockDown(block, 'move', event)} onPointerMove={blockMove}
                    onPointerUp={() => window.setTimeout(blockUp, 0)} />
                ))}
                {isSelected('block', block.number) && HANDLES.map(handle => (
                  <span key={handle.mode} className={`ocr-box-handle ocr-box-handle-${handle.mode}`}
                    aria-label={`دستگیرهٔ ${handle.mode}`}
                    style={{left: percent(left + (right - left) * handle.x, width),
                            top: percent(top + (bottom - top) * handle.y, height), cursor: handle.cursor}}
                    onPointerDown={event => blockDown(block, handle.mode, event)} onPointerMove={blockMove}
                    onPointerUp={() => window.setTimeout(blockUp, 0)} />
                ))}
              </React.Fragment>
            );
          })}
          {active && editBox && selectedLine && (
            <RegionEditor box={editBox} pageWidth={width} pageHeight={height} pageRef={layerRef}
              ariaLabel={`ویرایش کادر خط ${fa(selectedLine.number)}`}
              onChange={box => setBoxes(old => ({...old, [selectedLine.number]: box}))}
              onCommit={box => queueLine(selectedLine.number, box)} />
          )}
          {(selectedLine || selected?.kind === 'block' || error) && (
            <div className="ocr-box-toolbar" role="toolbar" aria-label="ویرایش کادرهای خطوط و نواحی" onPointerDown={event => event.stopPropagation()}>
              {selectedLine && (
                <>
                  <b>خط {fa(selectedLine.number)}</b>
                  <span className="ocr-box-text" title={selectedLine.text}>{selectedLine.text || '(بدون متن)'}</span>
                  {overridden[selectedLine.number] && (
                    <button type="button" className="ghost small" onClick={() => queueLine(selectedLine.number, null)}>
                      بازگشت به خودکار
                    </button>
                  )}
                </>
              )}
              {selected?.kind === 'block' && <b>ناحیهٔ {fa(selected.number)}</b>}
              {error && <span role="alert">{error}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
