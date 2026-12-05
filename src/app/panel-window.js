import {constrainRect} from '../ui/panel-geometry.js';
import {createFloatingWindow} from './floating-window.js';

// Everything about where the panel and launcher sit: dragging, resizing and
// keeping both on screen. Positions persist across pages.
export function createPanelWindow({root, get, set}) {
  const $ = id => root.getElementById(id);
  const viewport = () => ({width: innerWidth, height: innerHeight});
  // The editor shows the picture, the timeline and (internally) the marks side by side, so
  // the panel opens large; people who want it smaller resize it once and it stays that way.
  const defaults = () => {
    const width = Math.min(1320, innerWidth - 40),
      height = Math.min(920, innerHeight - 40);
    return constrainRect({left: (innerWidth - width) / 2, top: (innerHeight - height) / 2, width, height}, viewport());
  };
  const panel = createFloatingWindow({
    element: $('panel'),
    header: $('header'),
    get,
    set,
    key: 'windowV3',
    defaults,
    enabled: () => !$('panel').hasAttribute('data-logged-out'),
  });
  const launcher = createFloatingWindow({
    element: $('launcher'),
    get,
    set,
    key: 'launcher',
    resizable: false,
    axis: 'y',
    margin: 12,
    dragThreshold: 4,
  });
  return {
    launcherDragged: launcher.dragged,
    bindMiniWindow: element =>
      createFloatingWindow({
        element,
        header: element.querySelector('.mini-head'),
        get,
        set,
        key: 'miniMarksWindow',
        defaults: () => ({left: innerWidth - 342, top: innerHeight - 404, width: 320, height: 300}),
        minimum: {width: 280, height: 200},
      }),
    dispose() {
      panel();
      launcher();
    },
  };
}
