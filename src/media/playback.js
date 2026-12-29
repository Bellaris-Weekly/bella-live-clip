// Seeks can land slightly short of a cut point (stream ends are clamped), so
// positions within EDGE of a cut count as being on it.
const EDGE = 0.05;
const isElementFullscreen = target => {
  const element = target.getRootNode?.().fullscreenElement;
  return element === target || Boolean(element?.contains?.(target));
};
// pause() and source reloads abort pending play requests during normal interaction.
export const playMedia = (media, onError) =>
  media.play().catch(error => {
    if (error.name !== 'AbortError') onError(error.message, true);
  });
export function createPlayback(video, onError, {getRange, position, seek}) {
  let scrubbing = false,
    resume = false,
    timer;
  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const playVideo = () => playMedia(video, onError);
  function constrain(restart = false) {
    const range = getRange();
    if (!range) return true;
    const time = position();
    const atEnd = time >= range.end - EDGE;
    if (atEnd && !restart) {
      clearTimer();
      video.pause();
      if (time !== range.end) seek(range.end);
      return false;
    }
    if (time < range.start - EDGE || atEnd) seek(range.start);
    return true;
  }
  const play = (restart = false) => {
    if (constrain(restart)) void playVideo();
  };
  function check() {
    clearTimer();
    if (scrubbing || video.paused || video.seeking || video.readyState < 2) return;
    const range = getRange();
    if (!range) return;
    if (position() < range.start - EDGE) {
      play();
      return;
    }
    if (!constrain()) return;
    // timeupdate is sparse; schedule the stop against the remaining playback time.
    if (video.playbackRate > 0) timer = setTimeout(check, ((range.end - position()) / video.playbackRate) * 1000);
  }
  video.addEventListener('play', () => {
    if (scrubbing || video.paused || video.seeking || video.readyState < 2) return;
    if (constrain(true) && video.paused) void playVideo();
    check();
  });
  for (const event of ['playing', 'timeupdate', 'seeked', 'ratechange']) video.addEventListener(event, check);
  for (const event of ['pause', 'waiting', 'emptied', 'ended']) video.addEventListener(event, clearTimer);
  video.ownerDocument?.addEventListener('fullscreenchange', check);
  return {
    check,
    begin() {
      clearTimer();
      resume = !video.paused && !video.ended;
      scrubbing = true;
      video.pause();
    },
    end() {
      if (!scrubbing) return;
      scrubbing = false;
      if (resume) play();
      resume = false;
    },
    cancel() {
      clearTimer();
      scrubbing = false;
      resume = false;
      video.pause();
    },
    toggle() {
      if (video.paused) play(true);
      else video.pause();
    },
  };
}

export function bindSurfaceControls(
  surface,
  {onToggle, onError, fullscreenTarget = surface, keyboard = false} = {},
) {
  const fullscreen = () => isElementFullscreen(surface);
  const onClick = event => {
    // Chrome's fullscreen media controls do not reliably toggle on a click on the picture.
    // Cancelling their default keeps one toggle; clicks on the control bar never reach here.
    event.preventDefault();
    if (event.detail === 1) onToggle();
  };
  const onDblClick = () => {
    if (!fullscreen()) void fullscreenTarget.requestFullscreen().catch(error => onError(error.message, true));
  };
  const onKeyDown = event => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      onToggle();
    }
  };
  surface.addEventListener('click', onClick);
  surface.addEventListener('dblclick', onDblClick);
  if (keyboard) surface.addEventListener('keydown', onKeyDown);
  return () => {
    surface.removeEventListener('click', onClick);
    surface.removeEventListener('dblclick', onDblClick);
    if (keyboard) surface.removeEventListener('keydown', onKeyDown);
  };
}

// Keep native media controls, but include the overlay in the fullscreen tree.
export function bindVideoControls(video, playback, onError, {fullscreenTarget = video, exitButton} = {}) {
  const sync = () => {
    video.controls = isElementFullscreen(video);
    // The native fullscreen button targets only <video>, excluding siblings.
    if (fullscreenTarget !== video) video.controlsList?.add('nofullscreen');
  };
  exitButton?.addEventListener('click', () => {
    if (isElementFullscreen(fullscreenTarget))
      void video.ownerDocument.exitFullscreen().catch(error => onError(error.message, true));
  });
  video.ownerDocument.addEventListener('fullscreenchange', sync);
  bindSurfaceControls(video, {
    onToggle: () => playback.toggle(),
    onError,
    fullscreenTarget,
  });
  sync();
}
