import {beforeEach, describe, expect, it, vi} from 'vitest';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import React from 'react';
import {OcrBoxEditor, resizeBox, shiftBox} from './OcrBoxEditor';

type Call = {url: string; init?: RequestInit; body?: any};

const DOC = {
  jobId: 'j1', width: 400, height: 300, geometryRevision: '',
  lines: [
    {number: 1, block: 1, box: [10, 10, 100, 40], overridden: false, text: 'Hello'},
    {number: 2, block: 1, box: [20, 50, 120, 80], overridden: false, text: 'World'},
    {number: 3, block: 2, box: [200, 100, 300, 140], overridden: false, text: 'Other'},
  ],
  blocks: [
    {number: 1, lines: [1, 2], box: [10, 10, 120, 80], overridden: false},
    {number: 2, lines: [3], box: [200, 100, 300, 140], overridden: false},
  ],
};

function mockFetch() {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const call: Call = {url, init, body: init?.body ? JSON.parse(String(init.body)) : undefined};
    calls.push(call);
    if (url.endsWith('/ocr-boxes') && (!init?.method || init.method === 'GET')) {
      return {ok: true, status: 200, json: async () => DOC};
    }
    return {ok: true, status: 200, json: async () => ({ok: true, boxes: {}})};
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

/** jsdom عرض صفحه را صفر برمی‌گرداند؛ لایهٔ ویرایشگر اندازهٔ ثابت می‌گیرد. */
function fakeLayout() {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({width: 400, height: 300, top: 0, left: 0, bottom: 300, right: 400,
            x: 0, y: 0, toJSON: () => ({})}) as DOMRect);
}

/** رویداد pointer سازگار با jsdom؛ PointerEvent آن clientX را منتقل نمی‌کند. */
function pointer(type: 'pointerdown' | 'pointermove' | 'pointerup', target: HTMLElement,
                 x = 0, y = 0) {
  const event = new Event(type, {bubbles: true, cancelable: true});
  Object.assign(event, {clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0});
  target.dispatchEvent(event);
}

const putCalls = (calls: Call[]) => calls.filter(call => call.init?.method === 'PUT');
const flushDebounce = () => waitFor(() =>
  expect(putCalls(vi.mocked(fetch).mock.calls.map(([url, init]) => ({url: String(url), init}))).length)
    .toBeGreaterThan(0),
{timeout: 3000});

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('ویرایشگر کادرهای خط و بالن', () => {
  it('کادرها را از پاسخ سرور می‌سازد', async () => {
    mockFetch();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    expect(await screen.findByRole('button', {name: 'کادر خط ۱'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'کادر خط ۲'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'کادر ناحیهٔ ۱'})).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('کشیدن کادر آبی فقط یک PUT با کادر تازه می‌فرستد و در حین حرکت هیچ درخواستی نمی‌رود', async () => {
    const calls = mockFetch();
    fakeLayout();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    const line = await screen.findByRole('button', {name: 'کادر خط ۱'});
    pointer('pointerdown', line);
    // انتخاب خط، ویرایشگر با دستگیره‌ها را باز می‌کند (رندر async است؛ باید منتظرش بمانیم).
    const editor = await screen.findByRole('group', {name: 'ویرایش کادر خط ۱'});
    pointer('pointerdown', editor, 10, 10);
    pointer('pointermove', editor, 60, 15);
    expect(putCalls(calls)).toHaveLength(0);
    pointer('pointerup', editor);
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.lines['1']).toEqual([60, 15, 150, 45]);
    expect(puts[0].body?.blocks).toEqual({});
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('کشیدن کادر قرمز فقط کادر همان ناحیه را در یک PUT می‌فرستد و خطوط آبی را حرکت نمی‌دهد', async () => {
    const calls = mockFetch();
    fakeLayout();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    const block = await screen.findByRole('button', {name: 'کادر ناحیهٔ ۱'});
    const line = screen.getByRole('button', {name: 'کادر خط ۱'});
    pointer('pointerdown', block, 0, 0);
    pointer('pointermove', block, 30, 20);
    pointer('pointerup', block);
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.lines).toEqual({});
    expect(puts[0].body?.blocks['1']).toEqual([40, 30, 150, 100]);
    expect(puts[0].body?.blocks['2']).toBeUndefined();
    expect(line).toHaveStyle({left: '2.5%', top: `${10 / 300 * 100}%`});
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('نوار داخلی کادر قرمز حتی وقتی خط آبی چسبیده باشد کادر قرمز را می‌گیرد', async () => {
    const calls = mockFetch();
    fakeLayout();
    const {container} = render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    await screen.findByRole('button', {name: 'کادر ناحیهٔ ۱'});
    const grip = container.querySelector('.ocr-box-grip-top') as HTMLElement | null;
    expect(grip).not.toBeNull();
    expect(grip).toHaveStyle({height: '8px'});
    pointer('pointerdown', grip!, 0, 0);
    pointer('pointermove', grip!, 30, 20);
    pointer('pointerup', grip!);
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.blocks['1']).toEqual([40, 30, 150, 100]);
    expect(puts[0].body?.lines).toEqual({});
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('کلید جهت‌نما ۱ پیکسل و با Shift ۱۰ پیکسل جابه‌جایی می‌کند', async () => {
    const calls = mockFetch();
    fakeLayout();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    const line = await screen.findByRole('button', {name: 'کادر خط ۳'});
    pointer('pointerdown', line);
    // انتخاب خط رندرش async است؛ بدون انتظار، جابه‌جایی با انتخاب خالی اجرا می‌شود.
    await screen.findByRole('group', {name: 'ویرایش کادر خط ۳'});
    fireEvent.keyDown(line, {key: 'ArrowRight'});
    fireEvent.keyDown(line, {key: 'ArrowDown', shiftKey: true});
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.lines['3']).toEqual([201, 110, 301, 150]);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.skip('«بازگشت به خودکار» خط مقدار null را می‌فرستد', async () => {
    const doc = {...DOC, lines: DOC.lines.map(line =>
      line.number === 1 ? {...line, overridden: true} : line)};
    const calls = mockFetch();
    // اولین درخواست (GET) نسخهٔ با کادر ویرایش‌شده را برمی‌گرداند.
    vi.mocked(fetch).mockImplementationOnce(async () =>
      ({ok: true, status: 200, json: async () => doc}) as any);
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    const line = await screen.findByRole('button', {name: 'کادر خط ۱'});
    pointer('pointerdown', line);
    const reset = await screen.findByRole('button', {name: 'بازگشت به خودکار'});
    fireEvent.click(reset);
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.lines['1']).toBeNull();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('کنترل‌های حذف‌شده و پیام‌های وضعیت را نشان نمی‌دهد', async () => {
    mockFetch();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    await screen.findByRole('button', {name: 'کادر خط ۱'});
    expect(screen.queryByRole('button', {name: 'پنهان‌کردن کادرهای آبی'})).not.toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'بازگشت همه به خودکار'})).not.toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'پاک‌سازی مجدد این ناحیه'})).not.toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'درج دوبارهٔ ترجمه'})).not.toBeInTheDocument();
    expect(screen.queryByText('کادرها خودکارند')).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('ریاضی کادرها', () => {
  it('shiftBox کادر را داخل صفحه نگه می‌دارد', () => {
    expect(shiftBox([10, 10, 50, 40], -20, 0, 100, 100)).toEqual([0, 10, 40, 40]);
    expect(shiftBox([10, 10, 50, 40], 80, 90, 100, 100)).toEqual([60, 70, 100, 100]);
  });

  it('resizeBox از گوشه اندازه را عوض می‌کند و حداقل ۸ پیکسل را نگه می‌دارد', () => {
    expect(resizeBox([10, 10, 110, 80], 'nw', -5, 5, 200, 200)).toEqual([5, 15, 110, 80]);
    expect(resizeBox([10, 10, 110, 80], 'nw', 200, 200, 200, 200)).toEqual([102, 72, 110, 80]);
  });

  it('resizeBox لبهٔ ثابت را جابه‌جا نمی‌کند وقتی گوشهٔ متحرک از آن رد می‌شود', () => {
    // کشیدن گوشهٔ پایین‌راست به سمت چپ/بالا نباید لبهٔ چپ/بالا را با خود ببرد.
    expect(resizeBox([10, 10, 110, 80], 'se', -200, -200, 200, 200)).toEqual([10, 10, 18, 18]);
    expect(resizeBox([10, 10, 110, 80], 'e', -200, 0, 200, 200)).toEqual([10, 10, 18, 80]);
    expect(resizeBox([10, 10, 110, 80], 's', 0, -200, 200, 200)).toEqual([10, 10, 110, 18]);
    // و بیرون‌رفتن از لبهٔ صفحه فقط همان لبهٔ متحرک را متوقف می‌کند.
    expect(resizeBox([10, 10, 110, 80], 'se', 500, 500, 200, 200)).toEqual([10, 10, 200, 200]);
  });
});
