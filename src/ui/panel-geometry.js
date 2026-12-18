import {clamp} from '../shared/math.js';

export function constrainPosition(pos, size, viewport, margin = 0) {
  return {
    left: clamp(pos.left, margin, Math.max(margin, viewport.width - margin - size.width)),
    top: clamp(pos.top, margin, Math.max(margin, viewport.height - margin - size.height)),
  };
}

export function constrainRect(rect, viewport, minimum = {width: 360, height: 480}, margin = 10) {
  const maxW = Math.max(1, viewport.width - margin * 2);
  const maxH = Math.max(1, viewport.height - margin * 2);
  const width = clamp(rect.width, Math.min(minimum.width, maxW), maxW);
  const height = clamp(rect.height, Math.min(minimum.height, maxH), maxH);
  return {
    width,
    height,
    ...constrainPosition(rect, {width, height}, viewport, margin),
  };
}

export function resizeRect(rect, edge, dx, dy, viewport, minimum = {width: 360, height: 480}, margin = 10) {
  let {left, top, width, height} = rect;
  const minW = Math.min(minimum.width, Math.max(1, viewport.width - margin * 2)),
    minH = Math.min(minimum.height, Math.max(1, viewport.height - margin * 2));
  if (edge.includes('e')) width = clamp(width + dx, minW, viewport.width - margin - left);
  if (edge.includes('s')) height = clamp(height + dy, minH, viewport.height - margin - top);
  if (edge.includes('w')) {
    const shift = clamp(dx, margin - left, width - minW);
    left += shift;
    width -= shift;
  }
  if (edge.includes('n')) {
    const shift = clamp(dy, margin - top, height - minH);
    top += shift;
    height -= shift;
  }
  return {left, top, width, height};
}
