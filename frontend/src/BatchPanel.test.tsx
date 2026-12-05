import {beforeEach, describe, expect, it, vi} from 'vitest';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import React, {useState} from 'react';
import {BatchPanel, buildBatchText, isPlainPage, saveSkippedTranslations, skippedTranslationPages, splitBatchText, STAGES, stage, withMemoryRetry} from './BatchPanel';
import type {BatchPage} from './BatchPanel';
import {toFaDigits} from './chapterLabel';

describe('قالب متن دسته‌ای', () => {
  it('متن همهٔ صفحه‌ها با تیتر ساخته و دوباره تکه می‌شود', () => {
    const text = buildBatchText([
      {page: 1, name: 'a.png', jobId: 'x', revision: 'r', text: '[1] (لحن: فریاد) HI\n[2] YO', state: 'extracted'},
      {page: 2, name: 'b.png', jobId: 'y', revision: 'r', text: '[1] BYE', state: 'extracted'},
    ]);
    expect(text).toContain('=== 001 | a.png ===');
    const parts = splitBatchText(text.replace('HI', 'سلام').replace('BYE', 'خداحافظ'));
    expect(parts.get(1)).toBe('[1] (لحن: فریاد) سلام\n[2] YO');
    expect(parts.get(2)).toBe('[1] خداحافظ');
  });

  it('صفحهٔ بدون تیتر نادیده و CRLF پذیرفته می‌شود', () => {
    const parts = splitBatchText('متن سرگردان\r\n=== 003 | c.png ===\r\n[1] الف');
    expect([...parts.keys()]).toEqual([3]);
    expect(parts.get(3)).toBe('[1] الف');
  });

  it('اعداد فارسی، تیتر بدون نام فایل و متن تک‌صفحهٔ بدون تیتر پشتیبانی می‌شوند', () => {
    const persianParts = splitBatchText('=== ۰۰۲ | b.png ===\r\n[1] متن ۲\r\n=== ۳ ===\r\n[1] متن ۳');
    expect(persianParts.get(2)).toBe('[1] متن ۲');
    expect(persianParts.get(3)).toBe('[1] متن ۳');

    const fallbackParts = splitBatchText('[1] متن صفحه اول');
    expect(fallbackParts.get(1)).toBe('[1] متن صفحه اول');

    const emptyPageParts = splitBatchText('=== 001 | a.png ===\r\n=== 002 | b.png ===\r\n[1] متن');
    expect(emptyPageParts.get(1)).toBe('');
    expect(emptyPageParts.get(2)).toBe('[1] متن');
  });
});

const pageFixture = (overrides: Partial<BatchPage>): BatchPage => ({
  page: 1, name: 'a.png', jobId: 'a', revision: 'r1', text: '[1] X', state: 'extracted', ...overrides,
});

describe('ذخیرهٔ ترجمهٔ صفحه‌های بیرون از اجرای هدفمند', () => {
  it('فقط صفحه‌های ویرایش‌نشده و دارای متن را انتخاب می‌کند', () => {
    const pages = [
      pageFixture({page: 1, jobId: 'a'}),
      pageFixture({page: 2, jobId: 'b'}),
      pageFixture({page: 3, jobId: 'c', text: '', noText: true}),
    ];
    expect(skippedTranslationPages(pages, ['b']).map(page => page.jobId)).toEqual(['a']);
    expect(skippedTranslationPages(pages, undefined)).toEqual([]);
  });

  it('ترجمهٔ صفحهٔ ویرایش‌نشده را ذخیره می‌کند و به صفحهٔ هدف دست نمی‌زند', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      ({ok: true, status: 200, json: async () => ({translations: {1: 'x'}})}));
    vi.stubGlobal('fetch', fetchMock);
    const pages = [pageFixture({page: 1, jobId: 'job-a'}), pageFixture({page: 2, jobId: 'job-b'})];
    const texts = new Map([[1, '[1] یک'], [2, '[1] دو']]);

    expect(await saveSkippedTranslations(pages, ['job-b'], texts, 'replace')).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/jobs/job-a/translations');
    vi.unstubAllGlobals();
  });
});

type ChapterPageFixture = {
  page: number;
  name: string;
  jobId: string;
  revision: string;
  text: string;
  state: 'extracted' | 'done';
};

const PROJECT_CHAPTERS = [
  {id: 'chap_01', name: 'چپتر ۱', chapterNumber: 1, step: 1, totalPages: 1, donePages: 0, sourcePath: '/chapters/chap_01'},
  {id: 'chap_02', name: 'چپتر ۲', chapterNumber: 2, step: 1, totalPages: 0, donePages: 0, sourcePath: '/chapters/chap_02'},
];

/**
 * API پروژه و چپترها را شبیه‌سازی می‌کند تا جادوگر از مرحلهٔ انتخاب پروژه تا محیط
 * پردازش کار کند. صفحه‌های چپتر همان چیزی است که بک‌اند برای چپتر فعال برمی‌گرداند.
 */
function mockProjectApi(
  chapterPages: ChapterPageFixture[] = [],
  translated = '',
  extra?: (url: string, init?: RequestInit) => unknown,
) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const extraResult = extra?.(url, init);
    if (extraResult !== undefined) return extraResult as never;
    if (url === '/api/projects') {
      return {ok: true, status: 200, json: async () => [{id: 'proj_test', name: 'Solo Leveling', totalChapters: 2}]};
    }
    if (url === '/api/projects/proj_test') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'proj_test',
          name: 'Solo Leveling',
          activeChapterId: 'chap_01',
          chapters: PROJECT_CHAPTERS,
          pages: [],
          step: 1,
          sourceMode: 'folder',
          sourcePath: '',
        }),
      };
    }
    if (url === '/api/projects/proj_test/chapters') {
      return {ok: true, status: 200, json: async () => PROJECT_CHAPTERS};
    }
    if (url.startsWith('/api/projects/proj_test/chapters/chap_')) {
      if (url.endsWith('/activate')) return {ok: true, status: 200, json: async () => ({})};
      const chapterId = url.split('/').pop();
      const isSecond = chapterId === 'chap_02';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: chapterId,
          name: isSecond ? 'چپتر ۲' : 'چپتر ۱',
          chapterNumber: isSecond ? 2 : 1,
          step: 1,
          pages: isSecond ? [] : chapterPages,
          translated: isSecond ? '' : translated,
          outFiles: [],
          sourcePath: isSecond ? '/chapters/chap_02' : '/chapters/chap_01',
        }),
      };
    }
    if (url === '/api/projects/scan-folder') {
      // چپتر پیش‌فرض تصویر دارد؛ تست‌هایی که کادر آپلود را می‌خواهند این را override می‌کنند.
      return {
        ok: true,
        status: 200,
        json: async () => ({files: [{name: 'page1.png', path: '/chapters/chap_01/page1.png', size: 10, extension: '.png'}]}),
      };
    }
    if (url.includes('/layout')) return {ok: true, status: 200, json: async () => ({blocks: []})};
    return {ok: true, status: 200, json: async () => ({})};
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** مثل هدر برنامه، پروژهٔ انتخاب‌شده را به پنل می‌دهد تا جادوگر مراحل را کامل کند. */
function WizardHarness({
  prompt = 'p',
  ...rest
}: Omit<React.ComponentProps<typeof BatchPanel>, 'prompt'> & {prompt?: string}) {
  const [projectId, setProjectId] = useState<string | null>(null);
  return (
    <BatchPanel
      {...rest}
      prompt={prompt}
      activeProjectId={projectId}
      onActiveProjectChange={setProjectId}
    />
  );
}

/** جادوگر جدید: انتخاب پروژه ← افزودن چپتر ← انتخاب چپتر ← محیط پردازش تصاویر */
async function openWorkspace(chapterNumber: 1 | 2 = 1) {
  fireEvent.click(await screen.findByText('Solo Leveling'));
  fireEvent.click(await screen.findByRole('button', {name: /ادامه به مرحله ۳/}));
  fireEvent.click(await screen.findByText(`چپتر ${toFaDigits(chapterNumber)}`));
  await screen.findByRole('heading', {name: /مرحله ۴: استخراج متن/});
}

/** رویداد pointer سازگار با jsdom؛ PointerEvent آن clientX را منتقل نمی‌کند. */
function pointerDown(target: HTMLElement) {
  const event = new Event('pointerdown', {bubbles: true, cancelable: true});
  Object.assign(event, {clientX: 10, clientY: 10, pointerId: 1, isPrimary: true, button: 0});
  act(() => {target.dispatchEvent(event);});
}

/** رفتن به یکی از هشت مرحلهٔ پروژه با ستون مراحل */
function gotoBatchStep(index: number, title: string) {
  if (!screen.queryByRole('complementary', {name: 'مراحل پردازش دسته‌ای'})) {
    fireEvent.click(screen.getByRole('button', {name: /نمایش مراحل/}));
  }
  fireEvent.click(screen.getByRole('button', {name: new RegExp(`${index}\\s*${title}`)}));
}

describe('ورود به مرحلهٔ ۴', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('برای چپتر دارای تصویر، فهرست تصاویر نمایش داده می‌شود و کادر انتخاب فولدر نمی‌آید', async () => {
    mockProjectApi();
    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();

    expect(screen.getByText(/فهرست تصاویر چپتر/i)).toBeInTheDocument();
    expect(screen.queryByText(/انتخاب فولدر یا رها کردن تصاویر/i)).toBeNull();
  });

  it('چپتر بدون تصویر مرحلهٔ ۴ را باز نمی‌کند و با پیام خطا در مرحلهٔ ۳ می‌ماند', async () => {
    mockProjectApi([], '', url => (url === '/api/projects/scan-folder'
      ? {ok: true, status: 200, json: async () => ({files: []})}
      : undefined));
    render(<WizardHarness onClose={() => {}} />);

    fireEvent.click(await screen.findByText('Solo Leveling'));
    fireEvent.click(await screen.findByRole('button', {name: /ادامه به مرحله ۳/}));
    fireEvent.click(await screen.findByText('چپتر ۱'));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/هیچ تصویری ندارد/);
    expect(screen.getByRole('heading', {name: /مرحله ۳: انتخاب چپتر/})).toBeInTheDocument();
    expect(screen.queryByRole('heading', {name: /مرحله ۴: استخراج متن/})).toBeNull();
  });

  it('چپتر با صفحات استخراجشدهٔ قبلی ولی پوشهٔ تصاویر خالی هم مرحلهٔ ۴ را باز نمی‌کند', async () => {
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job_1', revision: 'r1', text: '[1] متن قدیمی', state: 'extracted'}],
      '',
      url => (url === '/api/projects/scan-folder' ? {ok: true, status: 200, json: async () => ({files: []})} : undefined),
    );
    render(<WizardHarness onClose={() => {}} />);

    fireEvent.click(await screen.findByText('Solo Leveling'));
    fireEvent.click(await screen.findByRole('button', {name: /ادامه به مرحله ۳/}));
    fireEvent.click(await screen.findByText('چپتر ۱'));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/هیچ تصویری ندارد/);
    expect(screen.getByRole('heading', {name: /مرحله ۳: انتخاب چپتر/})).toBeInTheDocument();
    expect(screen.queryByText(/انتخاب فولدر یا رها کردن تصاویر/i)).toBeNull();
  });

  it('در کارت دکمهٔ ریست داخلی وجود ندارد و سیگنال ریست از هدر پذیرفته می‌شود', async () => {
    let resetDone = false;
    mockProjectApi();
    const {rerender} = render(
      <WizardHarness onClose={() => {}} onReset={() => {resetDone = true;}} />
    );
    await openWorkspace();
    expect(screen.queryByRole('button', {name: 'ریست پردازش دسته‌ای'})).not.toBeInTheDocument();

    // ارسال سیگنال ریست از هدر برنامه
    rerender(
      <WizardHarness onClose={() => {}} resetSignal={1} onReset={() => {resetDone = true;}} />
    );
    await waitFor(() => expect(resetDone).toBe(true));
  });

  it('دکمهٔ استخراج متن نام کوتاه دارد و دکمهٔ لغو پردازش همراه با پروگرس‌بار عملیات را کنسل می‌کند', async () => {
    let resolveJob: (() => void) | null = null;
    mockProjectApi([], '', url => {
      if (url.startsWith('/api/jobs')) {
        return new Promise(resolve => {
          resolveJob = () => resolve({
            ok: true,
            status: 200,
            json: async () => ({jobId: 'job-1', height: 1000}),
          });
        });
      }
      return undefined;
    });

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    const extractBtn = screen.getByRole('button', {name: 'آغاز پردازش'});
    expect(extractBtn).toBeInTheDocument();
    expect(screen.getByRole('button', {name: '→ بازگشت به مرحله ۳'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: '💾 ذخیره کار'})).toBeInTheDocument();

    fireEvent.click(extractBtn);
    const stopBtn = await screen.findByRole('button', {name: 'لغو پردازش'});
    expect(stopBtn).toBeInTheDocument();

    const progressBar = await screen.findByRole('progressbar', {name: 'پیشرفت استخراج متن'});
    expect(progressBar).toBeInTheDocument();

    // در حین پردازش دکمه‌های بازگشت به مرحله ۳ و ذخیره کار پنهان می‌مانند
    expect(screen.queryByRole('button', {name: '→ بازگشت به مرحله ۳'})).toBeNull();
    expect(screen.queryByRole('button', {name: '💾 ذخیره کار'})).toBeNull();

    fireEvent.click(stopBtn);
    expect(screen.getByText('در حال لغو…')).toBeInTheDocument();

    if (resolveJob) (resolveJob as () => void)();

    await waitFor(() => {
      expect(screen.getByText(/عملیات استخراج متن متوقف شد/i)).toBeInTheDocument();
    });
  });

  it('کلیک روی کپی با پرامپت بازخورد بصری «کپی شد ✓» می‌دهد', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      value: {writeText},
      configurable: true,
    });

    mockProjectApi(
      [{page: 1, name: '1.png', jobId: 'j1', revision: 'r1', text: '[1] Hello', state: 'extracted'}],
      '',
    );

    render(<WizardHarness onClose={() => {}} prompt="TRANSLATE_PROMPT" />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    const copyPromptBtn = await screen.findByRole('button', {name: 'کپی با پرامپت'});
    expect(copyPromptBtn).toBeInTheDocument();

    fireEvent.click(copyPromptBtn);

    await waitFor(() => {
      expect(screen.getByRole('button', {name: 'کپی شد ✓'})).toBeInTheDocument();
      expect(screen.getByRole('button', {name: 'کپی شد ✓'})).toHaveClass('is-copied');
    });
    expect(writeText).toHaveBeenCalled();

    Object.defineProperty(navigator, 'clipboard', {
      value: origClipboard,
      configurable: true,
    });
  });

  it('در مرحلهٔ ۲ در کارت اصلی باکسی پیوسته از همهٔ تصاویر فصل با پیش‌نمایش OCR و قابلیت زوم نمایش داده می‌شود', async () => {
    mockProjectApi([
      {page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'},
      {page: 2, name: 'page2.png', jobId: 'job-p2', revision: 'r2', text: '[1] Line 2', state: 'extracted'},
    ]);

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    // سایدبار نباید پیش‌نمایش داشته باشد
    expect(document.querySelector('.sidebar .sidebar-previews')).toBeNull();

    // باکس پیش‌نمایش در کارت اصلی حضور دارد
    const previewRegion = screen.getByRole('region', {name: 'پیش‌نمایش پیوستهٔ صفحات با کادرهای OCR'});
    expect(previewRegion).toBeInTheDocument();
    expect(previewRegion.closest('.wizard-card')).not.toBeNull();

    // تمام تصاویر چسبیده به هم رندر شده‌اند
    const images = screen.getAllByRole('img');
    const ocrImages = images.filter(img => img.getAttribute('src')?.includes('/display/ocr'));
    expect(ocrImages).toHaveLength(2);
    expect(ocrImages[0]).toHaveAttribute('src', expect.stringContaining('/api/jobs/job-p1/display/ocr?width=800'));
    expect(ocrImages[1]).toHaveAttribute('src', expect.stringContaining('/api/jobs/job-p2/display/ocr?width=800'));

    // کلیک روی دکمهٔ بزرگ‌نمایی، مودال را باز می‌کند
    const zoomBtn = screen.getByRole('button', {name: 'بزرگ‌نمایی'});
    fireEvent.click(zoomBtn);
    expect(screen.getByRole('dialog', {name: 'پیش‌نمایش پیوستهٔ کادرهای OCR فصل'})).toBeInTheDocument();

    // زوم اولیه ۴۰٪ است
    expect(screen.getByText('40٪')).toBeInTheDocument();

    // بزرگ‌تر (+) به ۵۰٪ و سپس ۱۰۰٪ می‌رود
    const zoomInBtn = screen.getByRole('button', {name: 'بزرگ‌تر'});
    fireEvent.click(zoomInBtn);
    expect(screen.getByText('50٪')).toBeInTheDocument();
    fireEvent.click(zoomInBtn);
    expect(screen.getByText('100٪')).toBeInTheDocument();

    // کوچک‌تر (−) به ۵۰٪، ۴۰٪، ۳۰٪ و ۲۰٪ می‌رود
    const zoomOutBtn = screen.getByRole('button', {name: 'کوچک‌تر'});
    fireEvent.click(zoomOutBtn);
    expect(screen.getByText('50٪')).toBeInTheDocument();
    fireEvent.click(zoomOutBtn);
    expect(screen.getByText('40٪')).toBeInTheDocument();
    fireEvent.click(zoomOutBtn);
    expect(screen.getByText('30٪')).toBeInTheDocument();
    fireEvent.click(zoomOutBtn);
    expect(screen.getByText('20٪')).toBeInTheDocument();
    expect(zoomOutBtn).toBeDisabled();

    // بستن مودال با کلید Escape
    fireEvent.keyDown(window, {key: 'Escape'});
    expect(screen.queryByRole('dialog', {name: 'پیش‌نمایش پیوستهٔ کادرهای OCR فصل'})).not.toBeInTheDocument();
  });

  it('بعد از ویرایش کادر و بستن ویرایشگر، تصویرهای مرحله با نسخهٔ تازه خوانده می‌شوند', async () => {
    const calls: {url: string; method: string; body?: any}[] = [];
    mockProjectApi(
      [
        {page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'},
        {page: 2, name: 'page2.png', jobId: 'job-p2', revision: 'r2', text: '[1] Line 2', state: 'extracted'},
      ],
      '',
      (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({url, method, body});
        if (url.endsWith('/ocr-boxes') && method === 'GET') {
          return {ok: true, status: 200, json: async () => ({
            jobId: url.split('/')[3], width: 1280, height: 1730, geometryRevision: '',
            lines: [{number: 1, block: 1, box: [10, 10, 200, 60], overridden: false, text: 'Hello'}],
            blocks: [{number: 1, lines: [1], box: [10, 10, 200, 60], overridden: false}],
          })};
        }
        if (url.endsWith('/ocr-boxes') && method === 'PUT') {
          return {ok: true, status: 200, json: async () => ({ok: true, boxes: {1: body.lines[1]}, blockBoxes: {}})};
        }
        return undefined;
      },
    );

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    const stepImages = () => screen.getAllByRole('img')
      .map(img => img.getAttribute('src') ?? '')
      .filter(src => src.includes('/display/ocr'));
    const before = stepImages();
    expect(before).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', {name: 'بزرگ‌نمایی'}));
    fireEvent.click(await screen.findByRole('button', {name: 'ویرایش کادرها'}));

    // یک خط را انتخاب و با کلید جهت‌نما ویرایش می‌کنیم؛ بعد بی‌درنگ مودال بسته می‌شود
    // تا ذخیرهٔ قطعی هنگام بستن (نه debounce) آزمایش شود.
    const line = (await screen.findAllByRole('button', {name: 'کادر خط ۱'}))[0];
    pointerDown(line);
    // انتخاب خط باید بنشیند؛ کلید جهت‌نما روی وضعیتِ انتخاب‌شده حساب می‌کند.
    await waitFor(() => expect(line).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.keyDown(line, {key: 'ArrowLeft'});
    fireEvent.click(screen.getByRole('button', {name: 'بستن ✕'}));

    await waitFor(() => {
      const puts = calls.filter(call => call.method === 'PUT' && call.url.endsWith('/ocr-boxes'));
      expect(puts).toHaveLength(1);
      expect(puts[0].body.lines['1']).toEqual([9, 10, 199, 60]);
    });
    // با بسته‌شدن، نسخهٔ پیش‌نمایش عوض می‌شود و تصویرهای مرحله دوباره خوانده می‌شوند.
    await waitFor(() => expect(stepImages()[0]).not.toBe(before[0]));
    expect(stepImages()).toHaveLength(2);
  });

  it('با «پایان ویرایش کادرها» همان مودال بزرگ‌نمایی تصویرها را با نسخهٔ تازه می‌خواند', async () => {
    const calls: {url: string; method: string; body?: any}[] = [];
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'}],
      '',
      (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({url, method, body});
        if (url.endsWith('/ocr-boxes') && method === 'GET') {
          return {ok: true, status: 200, json: async () => ({
            jobId: 'job-p1', width: 1280, height: 1730, geometryRevision: '',
            lines: [{number: 1, block: 1, box: [10, 10, 200, 60], overridden: false, text: 'Hello'}],
            blocks: [{number: 1, lines: [1], box: [10, 10, 200, 60], overridden: false}],
          })};
        }
        if (url.endsWith('/ocr-boxes') && method === 'PUT') {
          return {ok: true, status: 200, json: async () => ({ok: true, boxes: {1: body.lines[1]}, blockBoxes: {}})};
        }
        return undefined;
      },
    );

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');
    fireEvent.click(screen.getByRole('button', {name: 'بزرگ‌نمایی'}));

    const dialog = await screen.findByRole('dialog', {name: 'پیش‌نمایش پیوستهٔ کادرهای OCR فصل'});
    const modalImages = () => within(dialog).getAllByRole('img')
      .map(img => img.getAttribute('src') ?? '')
      .filter(src => src.includes('/display/ocr'));
    const before = modalImages();
    expect(before).toHaveLength(1);

    fireEvent.click(await screen.findByRole('button', {name: 'ویرایش کادرها'}));
    const line = await screen.findByRole('button', {name: 'کادر خط ۱'});
    pointerDown(line);
    await waitFor(() => expect(line).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.keyDown(line, {key: 'ArrowLeft'});

    // بدون بستن مودال، پایان ویرایش باید ذخیره کند و تصویر همان مودال را تازه بخواند.
    fireEvent.click(screen.getByRole('button', {name: 'پایان ویرایش کادرها'}));

    await waitFor(() => {
      const puts = calls.filter(call => call.method === 'PUT' && call.url.endsWith('/ocr-boxes'));
      expect(puts).toHaveLength(1);
      expect(puts[0].body.lines['1']).toEqual([9, 10, 199, 60]);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', {name: 'ویرایش کادرها'})).toBeInTheDocument();
      expect(modalImages()[0]).not.toBe(before[0]);
    });
    expect(screen.getByRole('dialog', {name: 'پیش‌نمایش پیوستهٔ کادرهای OCR فصل'})).toBeInTheDocument();
  });

  it('شروع صریح پاک‌سازی در مرحلهٔ ۵ همهٔ صفحه‌ها را پاک‌سازی می‌کند، حتی با کادر ویرایش‌شده', async () => {
    const calls: {url: string; method: string}[] = [];
    mockProjectApi(
      [
        {page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'},
        {page: 2, name: 'page2.png', jobId: 'job-p2', revision: 'r2', text: '[1] Line 2', state: 'extracted'},
      ],
      '=== 001 | page1.png ===\n[1] یک\n\n=== 002 | page2.png ===\n[1] دو',
      (url, init) => {
        const method = init?.method ?? 'GET';
        calls.push({url, method});
        if (url.endsWith('/ocr-boxes') && method === 'GET') {
          return {ok: true, status: 200, json: async () => ({
            jobId: url.split('/')[3], width: 1280, height: 1730, geometryRevision: '',
            lines: [{number: 1, block: 1, box: [10, 10, 200, 60], overridden: false, text: 'Hello'}],
            blocks: [{number: 1, lines: [1], box: [10, 10, 200, 60], overridden: false}],
          })};
        }
        if (url.endsWith('/ocr-boxes') && method === 'PUT') {
          return {ok: true, status: 200, json: async () => ({ok: true, boxes: {1: [9, 10, 199, 60]}, blockBoxes: {}})};
        }
        if (url.endsWith('/translations')) {
          return {ok: true, status: 200, json: async () => ({translations: {1: 'یک'}})};
        }
        return undefined;
      },
    );

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    // کادر صفحهٔ ۱ را دستی جابه‌جا می‌کنیم تا صفحه «کادر ویرایش‌شده» شود.
    fireEvent.click(screen.getAllByRole('button', {name: 'بزرگ‌نمایی'})[0]);
    fireEvent.click(await screen.findByRole('button', {name: 'ویرایش کادرها'}));
    const line = (await screen.findAllByRole('button', {name: 'کادر خط ۱'}))[0];
    pointerDown(line);
    await waitFor(() => expect(line).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.keyDown(line, {key: 'ArrowLeft'});
    fireEvent.click(screen.getByRole('button', {name: 'بستن ✕'}));
    await waitFor(() => expect(calls.some(call => call.method === 'PUT' && call.url.endsWith('/ocr-boxes'))).toBe(true));

    // شروع صریح پاک‌سازی نباید به همان یک صفحهٔ ویرایش‌شده محدود شود.
    fireEvent.click(screen.getByRole('button', {name: 'ذخیرهٔ ترجمه و ادامه ←'}));

    await waitFor(() => {
      const cleaned = calls.filter(call => call.method === 'POST' && call.url.endsWith('/clean'))
        .map(call => call.url);
      expect(cleaned).toEqual(['/api/jobs/job-p1/clean', '/api/jobs/job-p2/clean']);
    });
  });

  it('در مرحلهٔ ۲ تنظیمات واترمارک و متن‌های کج با کلیک عوض شده و درخواست مناسب ارسال می‌شود', async () => {
    const fetchCalls: {url: string; body?: any}[] = [];
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'}],
      '',
      (url, init) => {
        let parsedBody: any = undefined;
        if (typeof init?.body === 'string') {
          try { parsedBody = JSON.parse(init.body); } catch {}
        }
        fetchCalls.push({url, body: parsedBody});
        if (url.includes('/translation-source')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              revision: 'rev-updated',
              items: [{number: 1, text: 'Line updated'}],
            }),
          };
        }
        if (url.includes('/ocr-settings')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ok: true, filterSlanted: parsedBody?.filterSlanted ?? true}),
          };
        }
        return undefined;
      },
    );

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    // این تنظیمات صفحه را شلوغ نمی‌کنند و فقط داخل مودال «تنظیمات» هستند
    expect(screen.queryByRole('group', {name: 'رفتار متن تبلیغاتی'})).toBeNull();
    fireEvent.click(screen.getByRole('button', {name: /تنظیمات/}));

    const settingsDialog = await screen.findByRole('dialog', {name: 'تنظیمات ترجمه'});
    expect(within(settingsDialog).getByRole('group', {name: 'رفتار متن تبلیغاتی'})).toBeInTheDocument();
    expect(within(settingsDialog).getByRole('group', {name: 'فیلتر متن‌های مایل و کج'})).toBeInTheDocument();

    // کلیک روی «حذف کامل» واترمارک
    const removePromoBtn = screen.getByRole('button', {name: 'حذف کامل'});
    fireEvent.click(removePromoBtn);

    await waitFor(() => {
      expect(fetchCalls.some(c => c.url.includes('/translation-source?promo=remove'))).toBe(true);
    });
    expect(localStorage.getItem('t4-promo')).toBe('remove');

    // پیش‌فرض تازه «شناسایی همه» است؛ اول حذف کج را می‌زنیم و بعد دوباره شناسایی همه.
    fireEvent.click(screen.getByRole('button', {name: 'حذف متن‌های کج'}));
    await waitFor(() => {
      expect(fetchCalls.some(c => c.url.includes('/ocr-settings') && c.body?.filterSlanted === true)).toBe(true);
    });
    expect(localStorage.getItem('t4-filter-slanted')).toBe('true');

    fireEvent.click(screen.getByRole('button', {name: 'شناسایی همه'}));
    await waitFor(() => {
      expect(fetchCalls.some(c => c.url.includes('/ocr-settings') && c.body?.filterSlanted === false)).toBe(true);
    });
    expect(localStorage.getItem('t4-filter-slanted')).toBe('false');
  });

  it('در مرحلهٔ ۶ (پاک‌سازی) دکمه‌های متناقض و متن‌های توضیحی اضافه حذف شده و دکمه‌های اقدام مانند حالت تک‌تصویر همسان هستند', async () => {
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'}],
      '=== 001 | page1.png ===\n[1] ترجمه',
    );

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(6, 'پاک‌سازی');

    expect(await screen.findByRole('heading', {name: 'مرحله ۶: پاک‌سازی'})).toBeInTheDocument();

    // هیچ پاراگراف توضیحی پر سر و صدایی نباید باشد
    expect(document.querySelector('.wizard-help')).toBeNull();

    // هیچ دکمهٔ تکراری در بالای لیست نباید باشد
    expect(screen.queryByRole('button', {name: 'اجرای پاک‌سازی دسته‌ای'})).toBeNull();
    expect(screen.queryByRole('button', {name: 'اجرای کامل (پاک‌سازی و درج ترجمه)'})).toBeNull();
    expect(screen.queryByRole('button', {name: 'فقط پاک‌سازی'})).toBeNull();

    // دکمه‌های بالای کارت
    expect(screen.queryByRole('button', {name: 'بزرگ‌نمایی تصویرهای پاک‌شده'})).toBeNull();
    expect(screen.getByRole('button', {name: 'آغاز پردازش مجدد'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'بزرگ‌نمایی'})).toBeInTheDocument();

    // ابزارهای پاک‌سازی و ترمیم دستی
    expect(screen.getByRole('button', {name: '🖌️ قلم‌مو'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: '🔲 کادر انتخابی'})).toBeInTheDocument();

    // فعال‌کردن قلم‌مو
    fireEvent.click(screen.getByRole('button', {name: '🖌️ قلم‌مو'}));
    expect(screen.getByRole('button', {name: '🖌️ قلم‌مو'})).toHaveClass('is-active');

    // دکمه‌های ناوبری پایین کارت
    expect(screen.getByRole('button', {name: '→ مرحلهٔ قبل: ترجمهٔ فارسی'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'ادامه و درج ترجمه ←'})).toBeInTheDocument();
  });

  it('مراحل ۵ و ۷ دکمه‌های ناوبری همسان با حالت تک‌تصویر دارند', async () => {
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'done'}],
      '=== 001 | page1.png ===\n[1] ترجمه',
    );

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();

    // رفتن به مرحلهٔ ۵ (ترجمه)
    gotoBatchStep(5, 'ترجمهٔ فارسی');
    expect(screen.getByRole('heading', {name: 'مرحله ۵: ترجمهٔ فارسی'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'ذخیرهٔ ترجمه و ادامه ←'})).toBeInTheDocument();

    // رفتن به مرحلهٔ ۷ از ستون مراحل
    gotoBatchStep(7, 'درج ترجمه');
    expect(screen.getByRole('heading', {name: 'مرحله ۷: درج ترجمه'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'بزرگ‌نمایی تصویر'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'دانلود ZIP الگوی سایت (پوشهٔ چپتر)'})).toBeInTheDocument();
  });

  it('دانلود خروجی مرحلهٔ ۷ از آدرس خود سرور انجام می‌شود، نه blob', async () => {
    const posted: string[] = [];
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'done'}],
      '=== 001 | page1.png ===\n[1] ترجمه',
      (url, init) => {
        if (url === '/api/batch/export/stage') {
          posted.push(String(init?.method));
          return {
            ok: true, status: 200,
            json: async () => ({exportId: 'e1', count: 1, bytes: 10,
              url: '/api/batch/export/file/e1.zip', stale: ['page1.png']}),
          };
        }
        return undefined;
      },
    );
    const clicked: Array<{href: string; download: string}> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({href: this.getAttribute('href') ?? '', download: this.getAttribute('download') ?? ''});
    });

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(7, 'درج ترجمه');
    fireEvent.click((await screen.findAllByRole('button', {name: 'دانلود ZIP الگوی سایت (پوشهٔ چپتر)'}))[0]);

    await waitFor(() => expect(clicked).toHaveLength(1));
    // آدرس همان فایلی است که سرور ساخته؛ دانلود در WebView2 هم به فایل تبدیل می‌شود.
    expect(posted).toEqual(['POST']);
    expect(clicked[0]).toEqual({href: '/api/batch/export/file/e1.zip?filename=Chapter%201.zip', download: 'Chapter 1.zip'});
    // صفحهٔ کهنه فقط گزارش می‌شود و خروجی ساخته می‌شود.
    expect(await screen.findByText(/صفحه تازه نبود/)).toBeInTheDocument();
    clickSpy.mockRestore();
  });

  it('ZIP الگوی سایت را داخل پوشهٔ شمارهٔ چپتر می‌سازد', async () => {
    const bodies: Array<{folder?: string}> = [];
    mockProjectApi(
      [{page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'done'}],
      '=== 001 | page1.png ===\n[1] ترجمه',
      (url, init) => {
        if (url === '/api/batch/export/stage') {
          bodies.push(JSON.parse(String(init?.body ?? '{}')) as {folder?: string});
          return {
            ok: true, status: 200,
            json: async () => ({exportId: 'e2', count: 1, bytes: 10,
              url: '/api/batch/export/file/e2.zip', stale: [], warnings: []}),
          };
        }
        return undefined;
      },
    );
    const clicked: Array<{href: string; download: string}> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({href: this.getAttribute('href') ?? '', download: this.getAttribute('download') ?? ''});
    });

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(7, 'درج ترجمه');
    fireEvent.click((await screen.findAllByRole('button', {name: 'دانلود ZIP الگوی سایت (پوشهٔ چپتر)'}))[0]);

    await waitFor(() => expect(clicked).toHaveLength(1));
    // پوشهٔ چپتر از شمارهٔ چپتر می‌آید (در دادهٔ آزمایش «چپتر ۱»).
    expect(bodies[0].folder).toBe('1');
    expect(clicked[0]).toEqual({href: '/api/batch/export/file/e2.zip?filename=Chapter%201.zip', download: 'Chapter 1.zip'});
    clickSpy.mockRestore();
  });

  it('مرحله‌های ۱ تا ۳ ستون مراحل فقط نمایشی‌اند و کلیک رویشان مرحله را عوض نمی‌کند', async () => {
    mockProjectApi([
      {page: 1, name: 'page1.png', jobId: 'job-p1', revision: 'r1', text: '[1] Line 1', state: 'extracted'},
    ]);
    render(<WizardHarness onClose={() => {}} />);

    const nonClickable = ['1 انتخاب پروژه', '2 افزودن یا دانلود چپتر', '3 انتخاب چپتر'];

    // مرحلهٔ آماده‌سازی: آمار فصل و راهنمای کد مرحله‌ها هنوز معنی ندارند.
    expect(screen.queryByLabelText('خلاصه وضعیت فصل')).toBeNull();
    expect(screen.queryByText('راهنمای کد مرحله‌ها')).toBeNull();

    // مرحلهٔ آماده‌سازی: سه مرحلهٔ اول غیرفعال‌اند و کلیک رویشان مرحله را عوض نمی‌کند.
    fireEvent.click(await screen.findByRole('button', {name: /نمایش مراحل/}));
    expect(screen.queryByLabelText('خلاصه وضعیت فصل')).toBeNull();
    expect(screen.queryByText('راهنمای کد مرحله‌ها')).toBeNull();
    for (const name of nonClickable) {
      expect(screen.getByRole('button', {name})).toBeDisabled();
    }
    fireEvent.click(screen.getByRole('button', {name: '3 انتخاب چپتر'}));
    expect(screen.getByRole('heading', {name: /مرحله ۱: انتخاب یا ایجاد پروژه/})).toBeInTheDocument();

    // در محیط پردازش هم غیرفعال می‌مانند، ولی مرحله‌های پردازش کلیک‌پذیرند.
    await openWorkspace();
    if (!screen.queryByRole('complementary', {name: 'مراحل پردازش دسته‌ای'})) {
      fireEvent.click(screen.getByRole('button', {name: /نمایش مراحل/}));
    }
    const sidebar = screen.getByRole('complementary', {name: 'مراحل پردازش دسته‌ای'});
    for (const name of [/انتخاب پروژه$/, /افزودن یا دانلود چپتر$/]) {
      expect(within(sidebar).getByRole('button', {name})).toBeDisabled();
    }
    expect(within(sidebar).getByRole('button', {name: /انتخاب چپتر$/})).toBeEnabled();
    // در محیط پردازش، آمار تکراری ستون حذف شده و راهنمای کد مرحله‌ها نمایش داده می‌شود.
    expect(screen.queryByLabelText('خلاصه وضعیت فصل')).toBeNull();
    expect(screen.getByText('راهنمای کد مرحله‌ها')).toBeInTheDocument();
    expect(within(sidebar).getByRole('button', {name: /ترجمهٔ فارسی$/})).not.toBeDisabled();
    fireEvent.click(within(sidebar).getByRole('button', {name: /افزودن یا دانلود چپتر$/}));
    expect(screen.getByRole('heading', {name: /مرحله ۴: استخراج متن/})).toBeInTheDocument();
  });
});

describe('صفحه‌های بدون متن', () => {
  it('در فهرست ترجمه نمی‌آیند و بدون ترجمه «آماده» حساب می‌شوند', () => {
    const pages = [
      {page: 1, name: 'a.png', jobId: 'x', revision: 'r', text: '', state: 'extracted' as const},
      {page: 2, name: 'b.png', jobId: 'y', revision: 'r', text: '[1] HI', state: 'extracted' as const},
    ];
    expect(isPlainPage(pages[0])).toBe(true);
    expect(isPlainPage(pages[1])).toBe(false);
    const text = buildBatchText(pages);
    expect(text).not.toContain('a.png');
    expect(text).toContain('=== 002 | b.png ===');
  });
});

describe('مرحله‌های دسته‌ای و تلاش دوباره', () => {
  it('هر مرحله کد و نام یکتا دارد', () => {
    const codes = Object.values(STAGES).map(item => item[0]);
    const titles = Object.values(STAGES).map(item => item[1]);
    expect(new Set(codes).size).toBe(codes.length);
    expect(new Set(titles).size).toBe(titles.length);
    expect(stage('clean', '3 از 40 · a.webp')).toBe('«B2» پاک‌سازی متن اصلی — 3 از 40 · a.webp');
  });

  it('خطای کمبود حافظه با صبر دوباره زده می‌شود و خطای دیگر نه', async () => {
    class Mem extends Error {status = 507;}
    let calls = 0;
    const waits: number[] = [];
    const ok = await withMemoryRetry(async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('حافظه کم'), {status: 507});
      return 'done';
    }, seconds => waits.push(seconds), () => false, async () => undefined);
    expect(ok).toBe('done');
    expect(calls).toBe(3);
    expect(waits.length).toBeGreaterThan(0);
    void Mem;
    await expect(withMemoryRetry(async () => {throw new Error('ترجمه نیست');}, () => undefined,
      () => false, async () => undefined)).rejects.toThrow('ترجمه نیست');
  });
});

describe('مدیریت چندچپتری در BatchPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('چپترهای پروژه در مرحله ۳ فهرست می‌شوند و انتخاب هر کدام آن را فعال می‌کند', async () => {
    const fetchMock = mockProjectApi();

    render(<WizardHarness onClose={() => {}} />);

    // مرحله ۱: انتخاب پروژه با کلیک روی کارت
    fireEvent.click(await screen.findByText('Solo Leveling'));

    // مرحله ۲: افزودن یا دانلود چپتر
    expect(await screen.findByRole('heading', {name: /مرحله ۲: افزودن یا دانلود چپترها/})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: /دانلود خودکار از آدرس اینترنتی/})).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', {name: /ادامه به مرحله ۳/}));

    // مرحله ۳: هر دو چپتر (۱ و ۲) با امکان انتخاب رندر می‌شوند
    expect(await screen.findByRole('heading', {name: /مرحله ۳: انتخاب چپتر/})).toBeInTheDocument();
    expect(screen.getByText('چپتر ۱')).toBeInTheDocument();
    expect(screen.getByText('چپتر ۲')).toBeInTheDocument();

    // سوئیچ به چپتر ۲
    fireEvent.click(screen.getByText('چپتر ۲'));

    await screen.findByRole('heading', {name: /مرحله ۴: استخراج متن/});
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/projects/proj_test/chapters/chap_02/activate'),
    ).toBe(true);
  });

  it('دکمهٔ قالب پرامپت مدال مدیریت قالب را باز می‌کند و امکان ذخیره و شخصی‌سازی پرامپت وجود دارد', async () => {
    mockProjectApi([
      {page: 1, name: '1.png', jobId: 'j1', revision: 'r1', text: '[1] Test', state: 'extracted'},
    ]);

    render(<WizardHarness onClose={() => {}} prompt="FALLBACK_PROMPT" />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    fireEvent.click(await screen.findByRole('button', {name: /تنظیمات/}));
    expect(await screen.findByRole('dialog', {name: 'تنظیمات ترجمه'})).toBeInTheDocument();

    const promptBtn = await screen.findByRole('button', {name: /قالب پرامپت/i});
    expect(promptBtn).toBeInTheDocument();

    fireEvent.click(promptBtn);

    expect(screen.getByRole('dialog', {name: 'مدیریت قالب پرامپت ترجمه'})).toBeInTheDocument();
    const textarea = screen.getByLabelText('متن قالب پرامپت') as HTMLTextAreaElement;
    expect(textarea.value).toContain('دستورالعمل ترجمه');

    // ویرایش پرامپت
    fireEvent.change(textarea, {target: {value: 'CUSTOM_TEMPLATE_FOR_TEST'}});

    const saveBtn = screen.getByRole('button', {name: /ذخیره تغییرات/i});
    fireEvent.click(saveBtn);

    expect(localStorage.getItem('t4-prompt-template')).toBe('CUSTOM_TEMPLATE_FOR_TEST');
  });

  it('لغو استخراج فقط jobهای همین اجرا را حذف می‌کند و DELETE /api/jobs?mode=batch نمی‌زند', async () => {
    mockProjectApi([]);
    const baseFetch = globalThis.fetch;
    const deleteCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'DELETE') {
        deleteCalls.push(url);
        return new Response(JSON.stringify({ok: true}), {status: 200});
      }
      if (url.includes('/api/jobs') && !url.includes('/ocr') && method === 'POST') {
        return new Response(JSON.stringify({id: 'job_run_1', jobId: 'job_run_1'}), {status: 200});
      }
      if (url.includes('/ocr') && method === 'POST') {
        return new Promise<Response>(resolve =>
          setTimeout(() => resolve(new Response(JSON.stringify({ok: true, text: ''}), {status: 200})), 80),
        );
      }
      return baseFetch(input, init);
    });

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();

    const startBtn = await screen.findByRole('button', {name: /آغاز پردازش/i});
    fireEvent.click(startBtn);

    const cancelBtn = await screen.findByRole('button', {name: 'لغو پردازش'});
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(deleteCalls).toContain('/api/jobs/job_run_1');
    });
    expect(deleteCalls).not.toContain('/api/jobs?mode=batch');
  });

  it('در خطای ۴۰۹ هنگام ذخیرهٔ ترجمه، مودال تعارض نمایش داده می‌شود و هیچ POST دومی به /translations زده نمی‌شود', async () => {
    mockProjectApi([
      {page: 1, name: '1.png', jobId: 'j_409', revision: 'rev_old', text: '[1] Hello', state: 'extracted'},
    ]);
    const baseFetch = globalThis.fetch;
    let translationPostCount = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url === '/api/jobs/j_409/translations' && method === 'POST') {
        translationPostCount += 1;
        return new Response(JSON.stringify({detail: 'OCR source revision mismatch'}), {status: 409});
      }
      if (url.startsWith('/api/jobs/j_409/translation-source')) {
        return new Response(JSON.stringify({revision: 'rev_new', text: '[1] Updated'}), {status: 200});
      }
      return baseFetch(input, init);
    });

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    const faTextarea = await screen.findByLabelText('متن ترجمه‌شده (فارسی)');
    fireEvent.change(faTextarea, {target: {value: '=== 001 | 1.png ===\n[1] سلام'}});

    const saveAndContinueBtn = await screen.findByRole('button', {name: /ذخیرهٔ ترجمه و ادامه/i});
    fireEvent.click(saveAndContinueBtn);

    expect(await screen.findByRole('dialog', {name: 'تعارض نسخهٔ ترجمه'})).toBeInTheDocument();
    expect(translationPostCount).toBe(1);

    const reloadBtn = screen.getByRole('button', {name: 'بارگذاری منبع تازه'});
    fireEvent.click(reloadBtn);

    await waitFor(() => {
      expect(screen.queryByRole('dialog', {name: 'تعارض نسخهٔ ترجمه'})).not.toBeInTheDocument();
    });
    expect(translationPostCount).toBe(1);
  });

  it('ذخیرهٔ خودکار localStorage هنگام تایپ سریع debounce می‌شود', async () => {
    mockProjectApi([
      {page: 1, name: '1.png', jobId: 'j_deb', revision: 'r1', text: '[1] Hello', state: 'extracted'},
    ]);
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    render(<WizardHarness onClose={() => {}} />);
    await openWorkspace();
    gotoBatchStep(5, 'ترجمهٔ فارسی');

    const faTextarea = await screen.findByLabelText('متن ترجمه‌شده (فارسی)');
    setItemSpy.mockClear();

    fireEvent.change(faTextarea, {target: {value: 'تست ۱'}});
    fireEvent.change(faTextarea, {target: {value: 'تست ۱۲'}});
    fireEvent.change(faTextarea, {target: {value: 'تست ۱۲۳'}});

    // بلافاصله بعد از تایپ سریع هنوز نباید نوشته باشد
    expect(setItemSpy).not.toHaveBeenCalled();

    // بعد از گذشت پنجرهٔ debounce (600ms) حداکثر یک بار نوشته می‌شود
    await waitFor(
      () => {
        expect(setItemSpy).toHaveBeenCalledTimes(1);
      },
      {timeout: 1500},
    );
    setItemSpy.mockRestore();
  });

  it('در مرحله ۳ چپترهای دارای مرحله ۷ سبز به‌طور پیش‌فرض مخفی می‌شوند و حذف گروهی از دکمه بالا کار می‌کند', async () => {
    const deletedIds: string[] = [];
    const customChapters = [
      {id: 'chap_01', name: 'چپتر ۱', chapterNumber: 1, totalPages: 5, donePages: 5, zipDone: true, cleanReviewed: false},
      {id: 'chap_02', name: 'چپتر ۲', chapterNumber: 2, totalPages: 5, donePages: 2, zipDone: false, cleanReviewed: false},
    ];
    mockProjectApi([], '', (url, init) => {
      if (url === '/api/projects/proj_test/chapters/chap_02' && init?.method === 'DELETE') {
        deletedIds.push('chap_02');
        return {ok: true, status: 200, json: async () => ({ok: true})};
      }
      if (url === '/api/projects/proj_test/chapters') {
        return {ok: true, status: 200, json: async () => customChapters.filter(c => !deletedIds.includes(c.id))};
      }
      if (url === '/api/projects/proj_test/sync') {
        return {ok: true, status: 200, json: async () => ({chapters: customChapters.filter(c => !deletedIds.includes(c.id))})};
      }
      return undefined;
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<WizardHarness onClose={() => {}} />);
    fireEvent.click(await screen.findByText('Solo Leveling'));
    fireEvent.click(await screen.findByRole('button', {name: /ادامه به مرحله ۳/}));

    // پیش‌فرض فقط چپتر ۲ (نیمه‌کاره) دیده می‌شود و چپتر ۱ (مرحله ۷ سبز) مخفی است
    expect(await screen.findByText('چپتر ۲')).toBeInTheDocument();
    expect(screen.queryByText('چپتر ۱')).toBeNull();
    expect(screen.queryByRole('button', {name: 'ورود ↗'})).toBeNull();

    // با «نمایش همه» هر دو دیده می‌شوند
    fireEvent.click(screen.getByRole('button', {name: /نمایش همه/}));
    expect(screen.getByText('چپتر ۱')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: /نیمه‌کاره‌ها/}));
    expect(screen.queryByText('چپتر ۱')).toBeNull();

    // ورود به حالت حذف از دکمه بالا، انتخاب چپتر ۲ و حذف
    fireEvent.click(screen.getByRole('button', {name: /پاک کردن/}));
    fireEvent.click(screen.getByText('چپتر ۲'));
    fireEvent.click(screen.getByRole('button', {name: 'پاک کردن (1)'}));

    await waitFor(() => expect(deletedIds).toEqual(['chap_02']));
    confirmSpy.mockRestore();
  });

  it('در مرحله ۳ با دکمه انجام‌شده می‌توان چپتر نیمه‌کاره را علامت زد تا تیک‌هایش سبز و از فیلتر مخفی شود', async () => {
    const markedIds: string[] = [];
    const customChapters = [
      {id: 'chap_01', name: 'چپتر ۱', chapterNumber: 1, totalPages: 5, donePages: 0, zipDone: false, markedDone: false},
    ];
    mockProjectApi([], '', (url, init) => {
      if (url === '/api/projects/proj_test/chapters/chap_01/save-state' && init?.method === 'POST') {
        markedIds.push('chap_01');
        customChapters[0] = {...customChapters[0], zipDone: true, markedDone: true};
        return {ok: true, status: 200, json: async () => customChapters[0]};
      }
      if (url === '/api/projects/proj_test/chapters') {
        return {ok: true, status: 200, json: async () => [...customChapters]};
      }
      return undefined;
    });

    render(<WizardHarness onClose={() => {}} />);
    fireEvent.click(await screen.findByText('Solo Leveling'));
    fireEvent.click(await screen.findByRole('button', {name: /ادامه به مرحله ۳/}));

    expect(await screen.findByText('چپتر ۱')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', {name: /انجام‌شده/}));
    fireEvent.click(screen.getByText('چپتر ۱'));
    fireEvent.click(screen.getByRole('button', {name: 'تأیید انجام‌شده (1)'}));

    await waitFor(() => expect(markedIds).toEqual(['chap_01']));
    await waitFor(() => expect(screen.queryByText('چپتر ۱')).toBeNull());
  });

  it('از مراحل ۴ تا ۷ می‌توان مستقیماً روی مرحله ۳ (انتخاب چپتر) در نوار مراحل کلیک کرد', async () => {
    mockProjectApi([{page: 1, name: '001.png', jobId: 'j1', revision: 'r1', text: '[1] Hello', state: 'extracted'}]);
    render(<WizardHarness onClose={() => {}} />);

    fireEvent.click(await screen.findByText('Solo Leveling'));
    fireEvent.click(await screen.findByRole('button', {name: /ادامه به مرحله ۳/}));
    fireEvent.click(await screen.findByText('چپتر ۱'));

    // در مرحله ۴ یا ۵ هستیم
    expect(await screen.findByRole('button', {name: /3\. انتخاب چپتر/})).toBeEnabled();
    fireEvent.click(screen.getByRole('button', {name: /3\. انتخاب چپتر/}));

    expect(await screen.findByRole('heading', {name: /مرحله ۳: انتخاب چپتر/})).toBeInTheDocument();
  });

  it('در مرحله ۱ دکمه اطلاعات مودال بدون تعداد چپتر را باز می‌کند و دکمه کپی بدون پیام به حالت کپی شد می‌رود', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {value: {writeText}, configurable: true});
    mockProjectApi([], '', url => (
      url === '/api/projects'
        ? {ok: true, status: 200, json: async () => [{id: 'proj_test', name: 'Solo Leveling', totalChapters: 2, storagePath: 'C:\\manhwa\\Solo Leveling'}]}
        : undefined
    ));

    render(<WizardHarness onClose={() => {}} />);

    const infoBtn = await screen.findByRole('button', {name: 'مشخصات پروژه Solo Leveling'});
    expect(screen.queryByRole('button', {name: 'انتخاب پروژه ←'})).toBeNull();
    fireEvent.click(infoBtn);

    expect(await screen.findByRole('heading', {name: /مشخصات پروژه: Solo Leveling/})).toBeInTheDocument();
    expect(screen.queryByText(/تعداد چپترها:/)).toBeNull();
    expect(screen.getByText('C:\\manhwa\\Solo Leveling')).toBeInTheDocument();

    const copyBtn = screen.getByRole('button', {name: /کپی آدرس فولدر/});
    fireEvent.click(copyBtn);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('C:\\manhwa\\Solo Leveling'));
    expect(screen.getByRole('button', {name: 'کپی شد'})).toBeDisabled();
    expect(screen.queryByText(/با موفقیت کپی شد/)).toBeNull();

    await waitFor(() => expect(screen.getByRole('button', {name: /کپی آدرس فولدر/})).toBeEnabled(), {timeout: 3500});
  });
});
