import React, {useRef} from 'react';

/** ویرایشگر مشترک کادر یک ناحیه: ۸ دستگیره، کشیدن کل کادر و به‌روزرسانی زنده. */
export function RegionEditor({box, pageWidth, pageHeight, pageRef, disabled = false, ariaLabel,
                              onChange, onCommit}: {
  box: number[]; pageWidth: number; pageHeight: number;
  pageRef: React.RefObject<HTMLDivElement | null>; disabled?: boolean; ariaLabel: string;
  onChange: (box: number[]) => void; onCommit: (box: number[]) => void;
}) {
  type DragMode = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
  const drag = useRef<{mode: DragMode; x: number; y: number; box: number[]; moved: boolean} | null>(null);
  const percent = (value: number, total: number) => `${Math.max(0, Math.min(100, (value / Math.max(1, total)) * 100))}%`;
  const points: Array<{mode: DragMode; x: number; y: number; cursor: string}> = [
    {mode: 'nw', x: 0, y: 0, cursor: 'nwse-resize'},
    {mode: 'n', x: 0.5, y: 0, cursor: 'ns-resize'},
    {mode: 'ne', x: 1, y: 0, cursor: 'nesw-resize'},
    {mode: 'e', x: 1, y: 0.5, cursor: 'ew-resize'},
    {mode: 'se', x: 1, y: 1, cursor: 'nwse-resize'},
    {mode: 's', x: 0.5, y: 1, cursor: 'ns-resize'},
    {mode: 'sw', x: 0, y: 1, cursor: 'nesw-resize'},
    {mode: 'w', x: 0, y: 0.5, cursor: 'ew-resize'},
  ];

  const start = (mode: DragMode, event: React.PointerEvent) => {
    if (disabled) return;
    drag.current = {mode, x: event.clientX, y: event.clientY, box: [...box], moved: false};
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
  };

  const move = (event: React.PointerEvent) => {
    const state = drag.current;
    const rect = pageRef.current?.getBoundingClientRect();
    if (!state || !rect || rect.width <= 0) return;
    const dx = Math.round((event.clientX - state.x) * (pageWidth / rect.width));
    const dy = Math.round((event.clientY - state.y) * (pageHeight / rect.height));
    if (!state.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    state.moved = true;
    state.x = event.clientX; state.y = event.clientY;
    let [left, top, right, bottom] = state.box;
    if (state.mode === 'move') {
      left += dx; right += dx; top += dy; bottom += dy;
      const shiftX = left < 0 ? -left : (right > pageWidth ? pageWidth - right : 0);
      const shiftY = top < 0 ? -top : (bottom > pageHeight ? pageHeight - bottom : 0);
      left += shiftX; right += shiftX; top += shiftY; bottom += shiftY;
    } else {
      if (state.mode.includes('w')) left += dx;
      if (state.mode.includes('e')) right += dx;
      if (state.mode.includes('n')) top += dy;
      if (state.mode.includes('s')) bottom += dy;
      left = Math.max(0, Math.min(left, right - 8));
      top = Math.max(0, Math.min(top, bottom - 8));
      right = Math.max(left + 8, Math.min(right, pageWidth));
      bottom = Math.max(top + 8, Math.min(bottom, pageHeight));
    }
    state.box = [left, top, right, bottom];
    onChange(state.box);
  };

  const end = () => {
    const state = drag.current;
    drag.current = null;
    if (state?.moved) onCommit(state.box);
  };

  return (
    <>
      <div
        className="clean-region-editor"
        role="group"
        aria-label={ariaLabel}
        style={{
          left: percent(box[0], pageWidth), top: percent(box[1], pageHeight),
          width: percent(box[2] - box[0], pageWidth), height: percent(box[3] - box[1], pageHeight),
          cursor: disabled ? 'default' : 'move',
        }}
        onPointerDown={event => start('move', event)}
        onPointerMove={move}
        onPointerUp={() => window.setTimeout(end, 0)}
        onClick={event => event.stopPropagation()}
      >
        <span className="clean-hotspot-tag">↔</span>
      </div>
      {points.map(point => {
        const x = box[0] + (box[2] - box[0]) * point.x;
        const y = box[1] + (box[3] - box[1]) * point.y;
        return (
          <span
            key={point.mode}
            className={`clean-handle clean-handle-${point.mode}`}
            aria-label={`دستگیرهٔ ${point.mode}`}
            style={{left: percent(x, pageWidth), top: percent(y, pageHeight), cursor: point.cursor}}
            onPointerDown={event => start(point.mode, event)}
            onPointerMove={move}
            onPointerUp={() => window.setTimeout(end, 0)}
          />
        );
      })}
    </>
  );
}
