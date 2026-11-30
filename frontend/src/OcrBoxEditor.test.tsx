import {beforeEach, describe, expect, it, vi} from 'vitest';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import React from 'react';
import {OcrBoxEditor, remapBox, shiftBox} from './OcrBoxEditor';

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
  expect(putCalls(vi.mocked(fetch).mock.calls.map(([url, init]) => ({url: String(url), init})))
    .some(call => call.url.includes('/ocr-boxes'))).toBe(true),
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('کشیدن کادر قرمز همهٔ خطوط داخلش را با همان جابه‌جایی در یک PUT می‌برد', async () => {
    const calls = mockFetch();
    fakeLayout();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    const block = await screen.findByRole('button', {name: 'کادر ناحیهٔ ۱'});
    pointer('pointerdown', block, 0, 0);
    pointer('pointermove', block, 30, 20);
    pointer('pointerup', block);
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.lines['1']).toEqual([40, 30, 130, 60]);
    expect(puts[0].body?.lines['2']).toEqual([50, 70, 150, 100]);
    expect(puts[0].body?.lines['3']).toBeUndefined();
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

  it('«بازگشت به خودکار» مقدار null را می‌فرستد', async () => {
    const doc = {...DOC, lines: DOC.lines.map(line =>
      line.number === 1 ? {...line, overridden: true} : line)};
    const calls = mockFetch();
    // اولین درخواست (GET) نسخهٔ با کادر ویرایش‌شده را برمی‌گرداند.
    vi.mocked(fetch).mockImplementationOnce(async () =>
      ({ok: true, status: 200, json: async () => doc}) as any);
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    const line = await screen.findByRole('button', {name: 'کادر خط ۱'});
    pointer('pointerdown', line);
    await screen.findByRole('button', {name: 'بازگشت به خودکار'});
    fireEvent.click(screen.getByRole('button', {name: 'بازگشت به خودکار'}));
    await flushDebounce();
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(puts[0].body?.lines['1']).toBeNull();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('«پنهان‌کردن کادرهای آبی» فقط کادرهای آبی را برمی‌دارد', async () => {
    mockFetch();
    render(<OcrBoxEditor jobId="j1" imageSrc="/img.png" />);
    await screen.findByRole('button', {name: 'کادر خط ۱'});
    fireEvent.click(screen.getByRole('button', {name: 'پنهان‌کردن کادرهای آبی'}));
    expect(screen.queryByRole('button', {name: 'کادر خط ۱'})).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'کادر ناحیهٔ ۱'})).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('ریاضی کادرها', () => {
  it('shiftBox کادر را داخل صفحه نگه می‌دارد', () => {
    expect(shiftBox([10, 10, 50, 40], -20, 0, 100, 100)).toEqual([0, 10, 40, 40]);
    expect(shiftBox([10, 10, 50, 40], 80, 90, 100, 100)).toEqual([60, 70, 100, 100]);
  });

  it('remapBox خطوط داخل کادر قرمز را با حفظ نسبت جابه‌جا می‌کند', () => {
    expect(remapBox([20, 50, 120, 80], [10, 10, 120, 80], [110, 10, 220, 80]))
      .toEqual([120, 50, 220, 80]);
  });
});
