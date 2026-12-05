import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {persianFontName} from './fontName';
import {fontCssFamily, loadFont, useFontFaces} from './fontFace';
import {groupFonts, visibleFonts, type FontChoice, type FontGroup} from './fontGroups';

/**
 * انتخاب‌گر فونت با دو هدف:
 *
 * ۱. نام هر فونت فارسی است و *با خودِ همان فونت* کشیده می‌شود؛ `<select>` مرورگر
 *    نمی‌تواند هر گزینه را با فونت خودش رندر کند، پس فهرست با دکمه‌های واقعی ساخته
 *    شده است.
 * ۲. فهرست بر اساس خانواده گروه‌بندی می‌شود؛ وزن‌های یک خانواده زیر سرگروه خودشان
 *    جمع می‌شوند تا ۹۰ فونتِ بستهٔ همراه، فهرستی قابل‌مرور شود.
 */

export type {FontChoice};

type Props = {
  fonts: FontChoice[];
  /** شناسهٔ فونت انتخاب‌شده؛ رشتهٔ خالی یعنی حالت خودکار/پیش‌فرض. */
  value: string;
  onChange: (id: string) => void;
  /** برچسب گزینهٔ بالای فهرست (خودکار / پیش‌فرض). */
  autoLabel: string;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
};

const countLabel = (value: number) => `${value.toLocaleString('fa-IR')} قلم`;

export function FontSelect({
  fonts, value, onChange, autoLabel, ariaLabel, disabled = false, className = '',
}: Props) {
  const [open, setOpen] = useState(false);
  // گروه‌های چندوزنی به‌طور پیش‌فرض بسته‌اند؛ کلیدِ موجود یعنی «باز».
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const boxRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  // خانواده‌های پنهان (فونت خود برنامه) در فهرست نمی‌آیند؛ ولی اگر متنی از قبل با
  // همان فونت ذخیره شده باشد، نامش روی دکمه می‌ماند.
  const visible = useMemo(() => visibleFonts(fonts), [fonts]);
  const groups = useMemo(() => groupFonts(visible), [visible]);
  const selected = useMemo(
    () => (value ? fonts.find(font => font.id === value) : undefined),
    [fonts, value],
  );
  const selectedLabel = selected ? persianFontName(selected) : autoLabel;

  // فونت‌ها فقط وقتی فهرست باز می‌شود خوانده می‌شوند؛ فونتِ انتخاب‌شده همیشه، تا
  // نامش روی خود دکمه از همان ابتدا با فونت درست دیده شود.
  useFontFaces(visible, open);
  useEffect(() => {
    if (selected) void loadFont(selected.id);
  }, [selected]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!boxRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const el = boxRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const menuWidth = Math.min(Math.max(rect.width, 220), Math.max(220, vw - 16));
      const left = Math.max(8, Math.min(rect.left, vw - menuWidth - 8));
      const spaceBelow = vh - rect.bottom - 10;
      const spaceAbove = rect.top - 10;
      const openUp = spaceBelow < 200 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(320, openUp ? spaceAbove : spaceBelow));
      setMenuStyle({
        position: 'fixed',
        left: `${left}px`,
        width: `${menuWidth}px`,
        maxHeight: `${maxHeight}px`,
        zIndex: 2000,
        ...(openUp ? {bottom: `${vh - rect.top + 4}px`, top: 'auto'} : {top: `${rect.bottom + 4}px`, bottom: 'auto'}),
      });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  // با باز شدن فهرست، گروهی که فونت انتخاب‌شده در آن است باز می‌شود.
  useEffect(() => {
    if (!open || !selected) return;
    const group = groups.find(item => item.fonts.some(font => font.id === selected.id));
    if (!group) return;
    setExpandedGroups(current => (current[group.key] ? current : {...current, [group.key]: true}));
  }, [open, selected, groups]);

  const choose = (id: string) => {
    setOpen(false);
    onChange(id);
  };

  const option = (font: FontChoice) => (
    <button
      type="button"
      role="option"
      aria-selected={font.id === value}
      className={`font-select-option${font.id === value ? ' is-active' : ''}`}
      style={{fontFamily: fontCssFamily(font.id)}}
      onClick={() => choose(font.id)}
    >
      {persianFontName(font)}
    </button>
  );

  const groupHead = (group: FontGroup, expanded: boolean) => (
    <button
      type="button"
      className="font-select-group-head"
      aria-expanded={expanded}
      onClick={() => setExpandedGroups(current => ({...current, [group.key]: !expanded}))}
    >
      <span className="font-select-group-name" style={{fontFamily: fontCssFamily(group.fonts[0].id)}}>
        {group.label}
      </span>
      <span className="font-select-group-count">{countLabel(group.fonts.length)}</span>
      <span className="font-select-caret" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
    </button>
  );

  return (
    <div className={`font-select${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
         ref={boxRef}>
      <button
        type="button"
        className="font-select-button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span
          className="font-select-value"
          style={selected ? {fontFamily: fontCssFamily(selected.id)} : undefined}
        >
          {selectedLabel}
        </span>
        <span className="font-select-caret" aria-hidden="true">▾</span>
      </button>
      {open && createPortal(
        <ul
          ref={menuRef}
          className={`font-select-menu${className ? ` ${className}-menu` : ''}`}
          role="listbox"
          aria-label={ariaLabel}
          style={menuStyle}
        >
          <li>
            <button
              type="button"
              role="option"
              aria-selected={value === ''}
              className="font-select-option is-auto"
              onClick={() => choose('')}
            >
              {autoLabel}
            </button>
          </li>
          {groups.map(group => {
            // خانوادهٔ تک‌فونتی عنوان نمی‌خواهد؛ یک ردیف ساده است.
            if (group.fonts.length === 1) {
              return <li key={group.key}>{option(group.fonts[0])}</li>;
            }
            const expanded = expandedGroups[group.key] === true;
            return (
              <li key={group.key} className="font-select-group">
                {groupHead(group, expanded)}
                {expanded && (
                  <ul className="font-select-group-items" role="group" aria-label={group.label}>
                    {group.fonts.map(font => <li key={font.id}>{option(font)}</li>)}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>,
        document.body,
      )}
    </div>
  );
}

export default FontSelect;
