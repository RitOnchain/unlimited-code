/**
 * A handle on the edge of a panel that resizes it: by dragging, with the arrow keys, or back to the default
 * with a double click. It writes to layoutSizes while it moves and saves once it is let go.
 */
import { useRef, useState } from 'preact/hooks';
import { DEFAULT_LAYOUT, LAYOUT_LIMITS, clampPanel, clampShare, saveLayout } from './layout';
import type { LayoutSizes } from './layout';
import { layoutSizes } from './state';

type Part = keyof LayoutSizes;

export function Splitter(props: {
  part: Part;
  /** the edge of its panel the handle sits on */
  edge: 'left' | 'right' | 'top';
  label: string;
  /** total: the length being shared, in px. other: the width of the panel on the far side (side panels only). */
  measure: () => { total: number; other: number };
}) {
  const { part, edge } = props;
  const [dragging, setDragging] = useState(false);
  const from = useRef({ at: 0, size: 0, total: 1, other: 0 });
  const isShare = part === 'preview' || part === 'console';
  const vertical = edge !== 'top';
  const limit = LAYOUT_LIMITS[part];
  const size = layoutSizes.value[part];

  const set = (wanted: number, total: number, other: number): void => {
    const next = part === 'preview' || part === 'console' ? clampShare(part, wanted) : clampPanel(part, wanted, total, other);
    if (next !== layoutSizes.peek()[part]) layoutSizes.value = { ...layoutSizes.peek(), [part]: next };
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const { total, other } = props.measure();
    from.current = { at: vertical ? event.clientX : event.clientY, size: layoutSizes.peek()[part], total: Math.max(1, total), other };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    document.documentElement.classList.add('shell-resizing');
    setDragging(true);
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (!dragging) return;
    const start = from.current;
    // a handle on the right edge grows its panel when it moves right; on the left or top edge it is the other way round
    const moved = ((vertical ? event.clientX : event.clientY) - start.at) * (edge === 'right' ? 1 : -1);
    set(isShare ? start.size + moved / start.total : start.size + moved, start.total, start.other);
  };
  const stop = (): void => {
    if (!dragging) return;
    setDragging(false);
    document.documentElement.classList.remove('shell-resizing');
    saveLayout(layoutSizes.peek());
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const { total, other } = props.measure();
    const step = isShare ? 0.04 : 16;
    const grow = edge === 'right' ? 'ArrowRight' : edge === 'left' ? 'ArrowLeft' : 'ArrowUp';
    const shrink = edge === 'right' ? 'ArrowLeft' : edge === 'left' ? 'ArrowRight' : 'ArrowDown';
    const now = layoutSizes.peek()[part];
    if (event.key === grow) set(now + step, total, other);
    else if (event.key === shrink) set(now - step, total, other);
    else if (event.key === 'Home') set(limit.min, total, other);
    else if (event.key === 'End') set(limit.max, total, other);
    else if (event.key === 'Enter') set(DEFAULT_LAYOUT[part], total, other);
    else return;
    event.preventDefault();
    saveLayout(layoutSizes.peek());
  };

  const percent = (value: number): number => Math.round(value * 100);
  return (
    <div
      class={`shell-split ${vertical ? 'col' : 'row'} at-${edge}${dragging ? ' dragging' : ''}`}
      role="separator"
      tabIndex={0}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={props.label}
      aria-valuemin={isShare ? percent(limit.min) : limit.min}
      aria-valuemax={isShare ? percent(limit.max) : limit.max}
      aria-valuenow={isShare ? percent(size) : size}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onDblClick={() => {
        const { total, other } = props.measure();
        set(DEFAULT_LAYOUT[part], total, other);
        saveLayout(layoutSizes.peek());
      }}
      onKeyDown={onKeyDown}
    />
  );
}
