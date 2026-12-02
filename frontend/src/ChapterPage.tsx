import React, {useCallback, useEffect, useRef, useState} from 'react';
import {TextLayoutEditor} from './TextLayoutEditor';
import type {LayoutBlock, LayoutDoc, TextOverrides} from './TextLayoutEditor';
import {ManualCleanOverlay, SelectionInfo} from './ManualCleanOverlay';

type Adjust = {grow: number; dx: number; dy: number};
const ZERO: Adjust = {grow: 0, dx: 0, dy: 0};

async function detail(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();
    if (typeof body?.detail === 'string') return body.detail;
  } catch {
    // پاسخ JSON نبود.
  }
  return fallback;
}

async function send(path: string, init: RequestInit, what: string): Promise<Response> {
  const response = await fetch(path, init);
  if (!response.ok) throw new Error(`${what}: ${await detail(response, 'ناموفق بود')}`);
  return response;
}

const layoutQueue: Array<() => void> = [];
let layoutActive = 0;
function enqueueLayout<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const runNext = () => {
      if (layoutActive >= 2 || layoutQueue.length === 0) return;
      const next = layoutQueue.shift();
      if (next) next();
    };
    layoutQueue.push(() => {
      layoutActive += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          window.setTimeout(() => {
            layoutActive = Math.max(0, layoutActive - 1);
            runNext();
          }, 120);
        });
    });
    runNext();
  });
}

/**
 * یک صفحهٔ فصل که همان‌جا ویرایش می‌شود: هر متن روی خودِ تصویر انتخاب می‌شود و برای همان متن
 * فونت، اندازه، چرخش، جا، متن/خط‌بندی و «پاک‌سازی مجدد پشت آن» در دسترس است.
 * ویرایشگر فقط وقتی صفحه به دید می‌آید بارگذاری می‌شود تا فصل‌های بلند سنگین نشوند.
 */
export function ChapterPage({
  jobId,
  label,
  index,
  version,
  plain = false,
  tool = 'none',
  brushSize = 35,
  textPreview = '',
  textStyle,
  clearSignal = 0,
  activeJobId = null,
  onSelectionChange,
  onTextBoxResize,
  onCleanDone,
}: {
  jobId: string;
  label: string;
  index: number;
  version: number;
  /** صفحهٔ بدون متن: فقط تصویر اصلی نشان داده می‌شود و چیزی برای ویرایش نیست. */
  plain?: boolean;
  tool?: 'brush' | 'box' | 'patch' | 'text' | 'none';
  brushSize?: number;
  textPreview?: string;
  textStyle?: {
    fontSize?: number;
    color?: string;
    stroke?: boolean;
    align?: 'center' | 'right' | 'left';
    fontFamily?: string;
  };
  clearSignal?: number;
  activeJobId?: string | null;
  onSelectionChange?: (selection: SelectionInfo | null) => void;
  onTextBoxResize?: (scaleRatio: number) => void;
  onCleanDone?: () => void;
}) {
  const holder = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  const [doc, setDoc] = useState<LayoutDoc | null>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [renderVer, setRenderVer] = useState(version);
  const [selected, setSelected] = useState<number | null>(null);

  useEffect(() => {
    if (selected === null) return;
    const onOutside = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.layout-box') || target?.closest('.layout-popover') || target?.closest('.layout-toolbar')) return;
      setSelected(null);
    };
    document.addEventListener('pointerdown', onOutside);
    return () => document.removeEventListener('pointerdown', onOutside);
  }, [selected]);
  const [adjust, setAdjust] = useState<Record<number, Adjust>>({});
  const timer = useRef<number | null>(null);

  useEffect(() => {
    setRenderVer(version);
  }, [version]);

  useEffect(() => {
    if (seen || !holder.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setSeen(true);
        observer.disconnect();
      }
    }, {rootMargin: '1200px'});
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, [seen]);

  const loadDoc = useCallback(async () => {
    try {
      const response = await enqueueLayout(() => send(`/api/jobs/${jobId}/layout`, {}, 'چیدمان'));
      setDoc(await response.json());
    } catch {
      setDoc(old => old ?? {jobId, width: 0, height: 0, blocks: [], fonts: [], layout: {}});
    }
  }, [jobId]);

  useEffect(() => {
    if (seen && !plain) void loadDoc();
  }, [seen, plain, loadDoc, version]);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  /** درج دوبارهٔ خروجی (پس از تغییر چیدمان یا پاک‌سازی). */
  const rerender = useCallback(async () => {
    setBusy('در حال درج خروجی…');
    try {
      await send(`/api/jobs/${jobId}/render`, {method: 'POST'}, 'درج ترجمه');
      setRenderVer(Date.now());
      setNote('خروجی این صفحه به‌روز شد.');
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'درج ناموفق بود.');
    } finally {
      setBusy('');
    }
  }, [jobId]);

  const commitLayout = useCallback(async (next: TextOverrides) => {
    setDoc(old => (old ? {...old, layout: next} : old));
    try {
      await send(`/api/jobs/${jobId}/layout`, {
        method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({blocks: next}),
      }, 'ذخیرهٔ چیدمان');
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'ذخیره ناموفق بود.');
      return;
    }
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void rerender().then(loadDoc);
    }, 650);
  }, [jobId, rerender, loadDoc]);

  const current = (number: number) => adjust[number] ?? ZERO;
  const change = (number: number, patch: Partial<Adjust>) =>
    setAdjust(old => ({...old, [number]: {...(old[number] ?? ZERO), ...patch}}));

  const recleanBlock = async (block: LayoutBlock) => {
    const value = current(block.number);
    const body: Record<string, unknown> = {areas: [block.number]};
    if (value.grow) body.grow = {[block.number]: value.grow};
    if (value.dx || value.dy) body.shift = {[block.number]: [value.dx, value.dy]};
    setBusy('در حال پاک‌سازی مجدد این ناحیه…');
    try {
      await send(`/api/jobs/${jobId}/clean`, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
      }, 'پاک‌سازی مجدد');
      await send(`/api/jobs/${jobId}/render`, {method: 'POST'}, 'درج ترجمه');
      setRenderVer(Date.now());
      setNote(`پشت متن ${block.number.toLocaleString('fa-IR')} دوباره پاک و خروجی به‌روز شد.`);
      await loadDoc();
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'پاک‌سازی ناموفق بود.');
    } finally {
      setBusy('');
    }
  };

  const num = (value: number) => value.toLocaleString('fa-IR');

  return (
    <figure className="chapter-page" ref={holder} style={{position: 'relative'}}>
      <figcaption>
        <span dir="ltr">{index}. {label}</span>
        <span className="chapter-actions">
          {busy && <span className="chapter-busy" role="status">{busy}</span>}
        </span>
      </figcaption>

      {plain || !doc || doc.blocks.length === 0 ? (
        <div style={{position: 'relative', width: '100%', lineHeight: 0}}>
          <img alt={`صفحهٔ ${index}${plain || !doc || doc.blocks.length === 0 ? ' (بدون متن)' : ''}`}
            src={plain ? `/api/jobs/${jobId}/display/source?width=1000&v=${version}` : `/api/jobs/${jobId}/display/render?width=1000&v=${version}`} />
          {tool !== 'none' && (
            <ManualCleanOverlay
              jobId={jobId}
              pageIndex={index}
              pageName={label}
              tool={tool}
              brushSize={brushSize}
              textPreview={textPreview}
              textStyle={textStyle}
              onTextBoxResize={onTextBoxResize}
              clearSignal={clearSignal}
              activeJobId={activeJobId}
              onSelectionChange={onSelectionChange}
              onCleanDone={() => {
                onCleanDone?.();
                void rerender().then(loadDoc);
              }}
            />
          )}
        </div>
      ) : (
        <div style={{position: 'relative', width: '100%'}}>
          <TextLayoutEditor
            tall
            floating
            ghost
            imageUrl={`/api/jobs/${jobId}/display/render?width=1400&v=${renderVer}`}
            imageAlt={`خروجی صفحهٔ ${index}؛ روی هر متن کلیک کنید`}
            width={doc.width}
            height={doc.height}
            blocks={doc.blocks}
            fonts={doc.fonts}
            value={doc.layout}
            disabled={busy !== '' || tool !== 'none'}
            onCommit={next => void commitLayout(next)}
            onSelect={setSelected}
            stageExtra={(block, scale) => {
              if (!block) return null;
              const box = block.area && block.area.length === 4 ? block.area : block.bbox;
              const value = current(block.number);
              const left = (box[0] + value.dx - value.grow) * scale;
              const top = (box[1] + value.dy - value.grow) * scale;
              const width = Math.max(8, (box[2] - box[0] + 2 * value.grow) * scale);
              const height = Math.max(8, (box[3] - box[1] + 2 * value.grow) * scale);
              return <div className="chapter-area" aria-hidden="true"
                style={{left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`}} />;
            }}
            toolbarExtra={block => block && selected === block.number && (
              <button type="button" className="ocr small" disabled={busy !== ''}
                onClick={() => void recleanBlock(block)}>پاک‌سازی مجدد پشت این متن</button>
            )}
          />
          {tool !== 'none' && (
            <ManualCleanOverlay
              jobId={jobId}
              pageIndex={index}
              pageName={label}
              tool={tool}
              brushSize={brushSize}
              textPreview={textPreview}
              textStyle={textStyle}
              onTextBoxResize={onTextBoxResize}
              clearSignal={clearSignal}
              activeJobId={activeJobId}
              onSelectionChange={onSelectionChange}
              onCleanDone={() => {
                onCleanDone?.();
                void rerender().then(loadDoc);
              }}
            />
          )}
        </div>
      )}
      {note && <p className="wizard-note" role="status">{note}</p>}
    </figure>
  );
}

export default ChapterPage;
