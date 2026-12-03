import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, RefObject } from 'react';
import { clockTime, trimLimits } from '../shared/trim.ts';

const frameCount = 10;

/** Draws evenly spaced frames of a video for the filmstrip, using a hidden copy of the video. */
function useFilmstrip(src: string, duration: number) {
  const [frames, setFrames] = useState<string[]>([]);
  useEffect(() => {
    let active = true;
    setFrames([]);
    if (!duration) return;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = src;
    const canvas = document.createElement('canvas');
    const urls: string[] = [];
    const seek = (time: number) => new Promise<void>((resolve, reject) => {
      video.addEventListener('seeked', () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('seek failed')), { once: true });
      video.currentTime = time;
    });
    (async () => {
      await new Promise<void>((resolve, reject) => {
        video.addEventListener('loadeddata', () => resolve(), { once: true });
        video.addEventListener('error', () => reject(new Error('load failed')), { once: true });
      });
      const height = 96;
      canvas.height = height;
      canvas.width = Math.max(1, Math.round(height * video.videoWidth / Math.max(video.videoHeight, 1)));
      const context = canvas.getContext('2d');
      for (let index = 0; index < frameCount && active; index++) {
        await seek(Math.min((index + 0.5) * duration / frameCount, Math.max(duration - 0.05, 0)));
        if (!active || !context) return;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        // Blob URLs, since the studio's Content Security Policy does not allow data: images.
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.7));
        if (!blob) return;
        const frame = URL.createObjectURL(blob);
        urls.push(frame);
        if (!active) return;
        setFrames(current => [...current, frame]);
      }
    })().catch(() => { /* The filmstrip is decorative; the handles still work without it. */ });
    return () => {
      active = false;
      urls.forEach(url => URL.revokeObjectURL(url));
      video.removeAttribute('src');
      video.load();
    };
  }, [src, duration]);
  return frames;
}

/**
 * An iPhone Photos–style trimmer: a filmstrip with yellow start and end handles. Dragging a handle
 * shows that frame in the preview video; Play loops the selected range.
 */
export function Trimmer({ src, video, duration, start, end, disabled, onChange }: {
  src: string;
  video: RefObject<HTMLVideoElement | null>;
  duration: number;
  start: number;
  end: number;
  disabled: boolean;
  onChange: (start: number, end: number) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const dragging = useRef<'start' | 'end' | undefined>(undefined);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(start);
  const frames = useFilmstrip(src, duration);
  const range = useRef({ start, end });
  range.current = { start, end };
  const percent = (seconds: number) => (duration ? seconds / duration * 100 : 0) + '%';

  // While playing, keep the playhead moving and loop back to the start of the selection.
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    let frame = 0;
    const tick = () => {
      const { start: from, end: to } = range.current;
      if (element.currentTime >= to || element.currentTime < from - 0.05) element.currentTime = from;
      setTime(element.currentTime);
      if (!element.paused) frame = requestAnimationFrame(tick);
    };
    const onPlay = () => { setPlaying(true); frame = requestAnimationFrame(tick); };
    const onPause = () => { setPlaying(false); cancelAnimationFrame(frame); setTime(element.currentTime); };
    const onSeeked = () => setTime(element.currentTime);
    element.addEventListener('play', onPlay);
    element.addEventListener('pause', onPause);
    element.addEventListener('seeked', onSeeked);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('play', onPlay);
      element.removeEventListener('pause', onPause);
      element.removeEventListener('seeked', onSeeked);
    };
  }, [video, src]);

  function show(seconds: number) {
    const element = video.current;
    if (element && Number.isFinite(seconds)) element.currentTime = seconds;
    setTime(seconds);
  }

  function move(handle: 'start' | 'end', seconds: number) {
    const value = Math.round(seconds * 100) / 100;
    if (handle === 'start') {
      const next = Math.min(Math.max(value, 0), end - trimLimits.minSeconds);
      onChange(next, end);
      show(next);
    } else {
      const next = Math.max(Math.min(value, duration), start + trimLimits.minSeconds);
      onChange(start, next);
      show(next);
    }
  }

  const timeAt = (clientX: number) => {
    const rect = bar.current!.getBoundingClientRect();
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * duration;
  };

  function grab(handle: 'start' | 'end', event: PointerEvent<HTMLDivElement>) {
    if (disabled) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    video.current?.pause();
    dragging.current = handle;
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    if (dragging.current) move(dragging.current, timeAt(event.clientX));
  }

  function release(event: PointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    dragging.current = undefined;
  }

  function nudge(handle: 'start' | 'end', event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 1 : 0.1;
    const current = handle === 'start' ? start : end;
    const next = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? current - step
      : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? current + step
        : event.key === 'Home' ? 0 : event.key === 'End' ? duration : undefined;
    if (next === undefined || disabled) return;
    event.preventDefault();
    video.current?.pause();
    move(handle, next);
  }

  function togglePlay() {
    const element = video.current;
    if (!element) return;
    if (!element.paused) {
      element.pause();
      return;
    }
    if (element.currentTime < start || element.currentTime >= end - 0.05) element.currentTime = start;
    void element.play();
  }

  const handle = (which: 'start' | 'end') => {
    const value = which === 'start' ? start : end;
    return (
      <div className={'trim-handle trim-handle-' + which} role="slider" tabIndex={disabled ? -1 : 0}
        aria-label={which === 'start' ? 'Trim start' : 'Trim end'} aria-valuemin={0} aria-valuemax={Number(duration.toFixed(1))}
        aria-valuenow={Number(value.toFixed(1))} aria-valuetext={clockTime(value)} aria-disabled={disabled}
        onPointerDown={event => grab(which, event)} onPointerMove={drag} onPointerUp={release} onPointerCancel={release}
        onKeyDown={event => nudge(which, event)}>
        <span aria-hidden="true">{which === 'start' ? '‹' : '›'}</span>
      </div>
    );
  };

  return (
    <div className="trimmer">
      <button type="button" className="trim-play" aria-label={playing ? 'Pause' : 'Play selection'} disabled={disabled} onClick={togglePlay}>
        <span aria-hidden="true">{playing ? '❚❚' : '▶'}</span>
      </button>
      <div className="trim-bar" ref={bar} data-testid="trim-bar" onPointerDown={event => {
        if (disabled || dragging.current) return;
        video.current?.pause();
        show(Math.min(Math.max(timeAt(event.clientX), start), end));
      }}>
        <div className="trim-filmstrip" aria-hidden="true">
          {Array.from({ length: frameCount }, (_, index) => frames[index]
            ? <img key={index} src={frames[index]} alt="" draggable={false} />
            : <span key={index} />)}
        </div>
        <div className="trim-dim" style={{ left: 0, width: percent(start) }} />
        <div className="trim-dim" style={{ left: percent(end), right: 0 }} />
        <div className="trim-selection" style={{ left: percent(start), width: `calc(${percent(end)} - ${percent(start)})` }}>
          {handle('start')}
          {handle('end')}
        </div>
        {time >= start && time <= end && <div className="trim-playhead" style={{ left: percent(time) }} aria-hidden="true" />}
      </div>
    </div>
  );
}
