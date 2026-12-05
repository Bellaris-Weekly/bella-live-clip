import {constrainPosition, constrainRect, resizeRect} from '../ui/panel-geometry.js';

// Shared pointer lifecycle for panels and the launcher; cleanup also ends an active drag.
export function bindWindowDrag(element, {start = () => true, move, end}) {
  let finish;
  const down = event => {
    if (event.button !== 0 || !start(event)) return;
    finish?.();
    const x = event.clientX,
      y = event.clientY;
    const target = event.target.closest?.('button') ?? element;
    target.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    const onMove = next => {
      if (next.pointerId === event.pointerId) move(next.clientX - x, next.clientY - y);
    };
    finish = next => {
      if (next && next.pointerId !== event.pointerId) return;
      element.removeEventListener('pointermove', onMove);
      for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'])
        element.removeEventListener(name, finish);
      finish = null;
      if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId);
      end?.();
    };
    element.addEventListener('pointermove', onMove);
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) element.addEventListener(name, finish);
  };
  element.addEventListener('pointerdown', down);
  return () => {
    finish?.();
    element.removeEventListener('pointerdown', down);
  };
}

export function createFloatingWindow({
  element,
  header = element,
  get,
  set,
  key,
  defaults,
  minimum,
  margin = 10,
  resizable = true,
  axis = 'both',
  dragThreshold = 0,
  enabled = () => true,
}) {
  const viewport = () => ({width: innerWidth, height: innerHeight});
  const measure = () => {
    const box = element.getBoundingClientRect();
    return {
      left: box.left,
      top: box.top,
      width: box.width ?? box.right - box.left,
      height: box.height ?? box.bottom - box.top,
    };
  };

  let rect = resizable ? constrainRect(get(key, defaults()), viewport(), minimum, margin) : null;
  let currentTop = null;
  let positioned = false;
  let moved = false;

  const applyRect = () =>
    Object.assign(element.style, Object.fromEntries(Object.entries(rect).map(([name, value]) => [name, `${value}px`])));
  const applyPosition = pos => {
    const clamped = constrainPosition({left: pos.left ?? 0, top: pos.top ?? 0}, measure(), viewport(), margin);
    if (axis === 'y') {
      currentTop = clamped.top;
      Object.assign(element.style, {
        top: `${clamped.top}px`,
        right: '0px',
        left: 'auto',
        bottom: 'auto',
      });
      return {top: clamped.top};
    }
    Object.assign(element.style, {
      left: `${clamped.left}px`,
      top: `${clamped.top}px`,
      right: 'auto',
      bottom: 'auto',
    });
    return clamped;
  };

  if (resizable) applyRect();
  else {
    const saved = get(key, null);
    if (saved && typeof saved.top === 'number' && (axis === 'y' || typeof saved.left === 'number')) {
      positioned = true;
      applyPosition(saved);
    }
  }

  const bind = (handle, resize) => {
    let initial;
    return bindWindowDrag(handle, {
      start(event) {
        moved = false;
        if (!enabled()) return false;
        if (dragThreshold === 0 && event.target.closest?.('button,input,textarea,select,a,[contenteditable]'))
          return false;
        initial = resizable ? {...rect} : measure();
        return true;
      },
      move(dx, dy) {
        const distance = axis === 'y' ? Math.abs(dy) : Math.abs(dx) + Math.abs(dy);
        if (!moved && distance <= dragThreshold) return;
        moved = true;
        if (dragThreshold > 0 && element.dataset) element.dataset.dragging = 'true';
        if (resizable) {
          rect = resize
            ? resizeRect(initial, handle.dataset.edge, dx, dy, viewport(), minimum, margin)
            : constrainRect({...initial, left: initial.left + dx, top: initial.top + dy}, viewport(), minimum, margin);
          applyRect();
        } else {
          positioned = true;
          applyPosition({left: initial.left + dx, top: initial.top + dy});
        }
      },
      end() {
        if (element.dataset) delete element.dataset.dragging;
        if (!moved && dragThreshold > 0) return;
        if (resizable) set(key, {...rect});
        else if (axis === 'y') set(key, {top: currentTop ?? measure().top});
        else {
          const current = measure();
          set(key, {left: current.left, top: current.top});
        }
      },
    });
  };

  const cleanup = [
    bind(header, false),
    ...(resizable ? [...element.querySelectorAll('[data-edge]')].map(el => bind(el, true)) : []),
  ];
  const onResize = () => {
    if (resizable) {
      rect = constrainRect(rect, viewport(), minimum, margin);
      applyRect();
    } else {
      const box = measure();
      const top = axis === 'y' && currentTop !== null ? currentTop : box.top;
      const outX = axis !== 'y' && box.left + box.width > innerWidth - margin;
      const outY = top < margin || top + box.height > innerHeight - margin;
      if (positioned || outX || outY) {
        positioned = true;
        applyPosition({left: box.left, top});
      }
    }
  };
  window.addEventListener('resize', onResize);
  const dispose = () => {
    cleanup.forEach(stop => stop());
    window.removeEventListener('resize', onResize);
  };
  return Object.assign(dispose, {dragged: () => moved});
}
