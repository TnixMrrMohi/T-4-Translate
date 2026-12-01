import {describe, expect, it} from 'vitest';
import {fontFamilyKey, persianFamilyName, persianFontName} from './fontName';
import {groupFonts, visibleFonts, type FontChoice} from './fontGroups';

const font = (id: string, family: string, style = 'Regular'): FontChoice => ({
  id, name: `${family} ${style}`.trim(), family, style, file: `${id}.ttf`,
});

describe('نام فارسی فونت', () => {
  it('نسخه‌های مختلف یک خانواده یک نام می‌گیرند', () => {
    expect(persianFontName(font('0 Farnaz', '0 Farnaz'))).toBe('فرناز');
    expect(persianFontName(font('B Farnaz', 'B Farnaz'))).toBe('فرناز');
    expect(persianFontName(font('IRFarnaz', 'IRFarnaz'))).toBe('فرناز');
  });

  it('سبک چسبیده به نام جدا و فارسی می‌شود', () => {
    expect(persianFontName(font('0 Koodak Bold', '0 Koodak Bold', 'Bold'))).toBe('کودک بولد');
    expect(persianFontName(font('Kaghaz Alef Bold', 'Kaghaz Alef Bold', 'Bold'))).toBe('کاغذ الف بولد');
    expect(persianFontName(font('Vazirmatn-ExtraBold', 'Vazirmatn', 'ExtraBold'))).toBe('وزیرمتن فوق بولد');
    expect(persianFontName(font('Vazirmatn-Regular', 'Vazirmatn', 'Regular'))).toBe('وزیرمتن');
  });

  it('نام کوتاه‌شده را می‌شناسد و فونت ناشناخته را لاتین نگه می‌دارد', () => {
    expect(persianFontName(font('Far_DastNevis', 'Far_DastNevis'))).toBe('دست‌نویس');
    expect(persianFontName(font('Mj_Ramolah Outline', 'Mj_Ramolah Outline', 'Regular')))
      .toBe('رام‌الله توخالی');
    // فونت نصب‌شدهٔ کاربر بی‌واژه‌نامه است؛ همان نام لاتین خودش می‌ماند.
    expect(persianFontName(font('MyFont', 'MyFont'))).toBe('MyFont Regular');
  });

  it('شناسه و نام خانواده بدون سبک را برمی‌گرداند', () => {
    expect(fontFamilyKey(font('B Farnaz', 'B Farnaz'))).toBe('farnaz');
    expect(fontFamilyKey(font('Vazirmatn-ExtraBold', 'Vazirmatn', 'ExtraBold'))).toBe('vazirmatn');
    expect(persianFamilyName(font('0 Koodak Bold', '0 Koodak Bold', 'Bold'))).toBe('کودک');
  });
});

describe('گروه‌بندی فهرست فونت', () => {
  it('نسخه‌های هم‌نام یک خانواده را یکی می‌کند و وزن‌ها را نگه می‌دارد', () => {
    const groups = groupFonts([
      font('0 Farnaz', '0 Farnaz'), font('B Farnaz', 'B Farnaz'), font('IRFarnaz', 'IRFarnaz'),
      font('Vazirmatn-Regular', 'Vazirmatn'), font('Vazirmatn-Bold', 'Vazirmatn', 'Bold'),
    ]);
    expect(groups.map(group => group.label).sort()).toEqual(['فرناز', 'وزیرمتن'].sort());
    expect(groups.find(group => group.label === 'فرناز')?.fonts).toHaveLength(1);
    const vazir = groups.find(group => group.label === 'وزیرمتن');
    expect(vazir?.fonts.map(item => item.id).sort()).toEqual(['Vazirmatn-Bold', 'Vazirmatn-Regular']);
  });

  it('وزیرمتن از فهرست انتخاب پنهان می‌شود ولی فایل‌هایش می‌مانند', () => {
    const all = [
      font('Vazirmatn-Regular', 'Vazirmatn'), font('Vazirmatn-Bold', 'Vazirmatn', 'Bold'),
      font('0 Farnaz', '0 Farnaz'),
    ];
    expect(visibleFonts(all).map(item => item.id)).toEqual(['0 Farnaz']);
  });

  it('فونت نصب‌شدهٔ کاربر زیر خانوادهٔ خودش جمع می‌شود', () => {
    const groups = groupFonts([
      font('MyFont', 'MyFont'), font('MyFont-Bold', 'MyFont', 'Bold'),
      font('0 Farnaz', '0 Farnaz'),
    ]);
    expect(groups).toHaveLength(2);
    const mine = groups.find(group => group.label === 'MyFont');
    expect(mine?.fonts).toHaveLength(2);
    expect(groups.find(group => group.label === 'فرناز')?.fonts).toHaveLength(1);
  });
});
