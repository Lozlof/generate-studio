import { recastModels } from './recast.ts';
import type { AssetLink, VideoInfo } from './recast.ts';
import { editLimits } from './video-edit.ts';

export const trimLimits = { sourceBytes: 2_000_000_000, minSeconds: 0.5 };
export const trimSourceTypes = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
export const trimAccept = [...trimSourceTypes, '.mp4', '.mov', '.webm'].join(',');

export const trimStatusLabels = {
  pending: 'Waiting locally', trimming: 'Trimming', saving: 'Saving result', ready: 'Ready',
  failed: 'Failed', paused: 'Needs attention', deleting: 'Deletion pending',
} as const;

export type TrimStatus = keyof typeof trimStatusLabels;
export const activeTrimStatuses: readonly TrimStatus[] = ['pending', 'trimming', 'saving'];

export type TrimConfig = { configured: boolean; limits: typeof trimLimits };

export type TrimJobSummary = {
  id: string;
  createdAt: string;
  status: TrimStatus;
  sourceName: string;
  start: number;
  end: number;
  progress?: number;
};

export type TrimJobDetail = TrimJobSummary & {
  issue?: string;
  sourceInfo: VideoInfo;
  source: AssetLink;
  output?: AssetLink & { info: VideoInfo; downloadUrl: string };
};

/** Rounds a time to whole milliseconds, as the server stores it. */
export const roundTime = (seconds: number) => Math.round(seconds * 1000) / 1000;

export function trimRangeIssue(start: number, end: number, duration: number): string | undefined {
  if (![start, end, duration].every(Number.isFinite)) return 'Enter a start and end time in seconds.';
  if (start < 0 || end > duration + 0.001) return 'Choose a range within the video.';
  if (end - start < trimLimits.minSeconds) return 'Select at least half a second.';
}

/** Which workspaces accept a clip of this length. */
export function trimFits(seconds: number) {
  return {
    light: seconds >= recastModels['genjutsu-light'].minSeconds && seconds <= recastModels['genjutsu-light'].maxSeconds,
    genjutsu: seconds >= recastModels.genjutsu.minSeconds && seconds <= recastModels.genjutsu.maxSeconds,
    minimax: seconds >= recastModels.minimax.minSeconds && seconds <= recastModels.minimax.maxSeconds,
    edit: seconds >= editLimits.minSeconds && seconds <= editLimits.maxSeconds,
  };
}

/** Formats seconds as m:ss.s, for example 0:05.0. */
export function clockTime(seconds: number) {
  const tenths = Math.round(seconds * 10);
  const minutes = Math.floor(tenths / 600);
  const rest = (tenths - minutes * 600) / 10;
  return minutes + ':' + rest.toFixed(1).padStart(4, '0');
}

/**
 * The name of a trimmed clip: the source name without its extension, plus the range in seconds,
 * for example `clip (1.0s–3.0s).mp4`. Colons are avoided because browsers and Windows replace them.
 */
export function trimmedName(source: string, start: number, end: number) {
  const base = source.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim() || 'clip';
  const time = (seconds: number) => (Math.round(seconds * 10) / 10).toFixed(1) + 's';
  return base.slice(0, 150) + ' (' + time(start) + '–' + time(end) + ').mp4';
}
