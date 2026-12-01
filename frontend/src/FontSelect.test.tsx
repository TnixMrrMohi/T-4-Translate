import React from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {describe, expect, it, vi} from 'vitest';
import {FontSelect, type FontChoice} from './FontSelect';

const font = (id: string, family: string, style = 'Regular'): FontChoice => ({
  id, name: `${family} ${style}`.trim(), family, style, file: `${id}.ttf`,
});

const FONTS: FontChoice[] = [
  font('0 Roya', '0 Roya'),
  font('B Roya Bold', 'B Roya Bold', 'Bold'),
  font('0 Farnaz', '0 Farnaz'),
  font('B Farnaz', 'B Farnaz'),
  // وزیرمتن فونت خود برنامه است و از فهرست پنهان می‌شود.
  font('Vazirmatn-Regular', 'Vazirmatn'),
  font('Vazirmatn-Bold', 'Vazirmatn', 'Bold'),
];

function setup(value = '', onChange = vi.fn()) {
  const user = userEvent.setup();
  render(
    <FontSelect
      fonts={FONTS}
      value={value}
      onChange={onChange}
      autoLabel="خودکار (وزیرمتن)"
      ariaLabel="فونت این متن"
    />,
  );
  return {user, onChange};
}

describe('انتخاب‌گر فونت', () => {
  it('وزیرمتن در فهرست نیست و نسخه‌های تکراری یک خانواده یکی شده‌اند', async () => {
    const {user} = setup();

    await user.click(screen.getByLabelText('فونت این متن'));

    expect(screen.queryByRole('option', {name: /وزیرمتن بولد/})).not.toBeInTheDocument();
    expect(screen.getAllByRole('option', {name: 'فرناز'})).toHaveLength(1);
    // خانوادهٔ تک‌فونتی عنوان گروه نمی‌گیرد.
    expect(screen.queryByRole('button', {name: /فرناز/})).not.toBeInTheDocument();
  });

  it('گروه چندوزنی بسته است و با باز شدن، وزن‌ها را نشان می‌دهد', async () => {
    const {user, onChange} = setup();

    await user.click(screen.getByLabelText('فونت این متن'));
    expect(screen.queryByRole('option', {name: 'رؤیا بولد'})).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', {name: /رؤیا/}));
    await user.click(await screen.findByRole('option', {name: 'رؤیا بولد'}));

    expect(onChange).toHaveBeenCalledWith('B Roya Bold');
  });

  it('گروه فونت انتخاب‌شده با باز شدن فهرست باز می‌شود', async () => {
    const {user} = setup('B Roya Bold');

    expect(screen.getByLabelText('فونت این متن')).toHaveTextContent('رؤیا بولد');
    await user.click(screen.getByLabelText('فونت این متن'));

    expect(await screen.findByRole('option', {name: 'رؤیا بولد'})).toHaveAttribute('aria-selected', 'true');
  });

  it('فونت پنهانِ ذخیره‌شده نامش روی دکمه می‌ماند ولی در فهرست نمی‌آید', async () => {
    const {user} = setup('Vazirmatn-Bold');

    expect(screen.getByLabelText('فونت این متن')).toHaveTextContent('وزیرمتن بولد');
    await user.click(screen.getByLabelText('فونت این متن'));

    expect(screen.queryByRole('option', {name: 'وزیرمتن بولد'})).not.toBeInTheDocument();
  });

  it('گزینهٔ خودکار فونت را خالی می‌کند', async () => {
    const {user, onChange} = setup('0 Farnaz');

    await user.click(screen.getByLabelText('فونت این متن'));
    await user.click(screen.getByRole('option', {name: 'خودکار (وزیرمتن)'}));

    expect(onChange).toHaveBeenCalledWith('');
  });
});
