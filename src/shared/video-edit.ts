import type { AssetLink, VideoInfo } from './recast.ts';

export const editLimits = {
  minSeconds: 2, maxSeconds: 30, maxFps: 30,
  minAssetBytes: 512, sourceBytes: 200_000_000, keyframeBytes: 10 * 1024 ** 2,
  maxKeyframes: 5, promptCharacters: 1000,
};

export const editPricing = { centsPerSecond: 28, minimumCents: 56 };
export const publicFigureThresholdLabels = { low: 'Low', auto: 'Auto' } as const;
export type PublicFigureThreshold = keyof typeof publicFigureThresholdLabels;
export const defaultPublicFigureThreshold: PublicFigureThreshold = 'low';

export function estimateEdit(seconds: number, pricing = editPricing) {
  return Math.max(pricing.minimumCents, Math.round(seconds * pricing.centsPerSecond));
}

export function editDurationIssue(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < editLimits.minSeconds || seconds > editLimits.maxSeconds) {
    return 'Choose a clip from 2 to 30 seconds.';
  }
}

export function keyframeTimeIssue(times: readonly number[], duration: number) {
  if (times.some(time => !Number.isFinite(time) || time < 0 || time >= duration)) {
    return 'Enter a timestamp within the source clip for each keyframe.';
  }
  if (new Set(times).size !== times.length) return 'Choose a different timestamp for each keyframe.';
}

export const editStatusLabels = {
  pending: 'Waiting locally', uploading: 'Uploading', submitting: 'Submitting',
  queued: 'Queued at Runway', processing: 'Editing', saving: 'Saving result', ready: 'Ready',
  failed: 'Failed', moderated: 'Moderation rejected', canceled: 'Canceled',
  paused: 'Needs attention', unconfirmed: 'Submission unconfirmed',
  deleting: 'Deletion pending',
} as const;

export type EditStatus = keyof typeof editStatusLabels;
export const activeEditStatuses: readonly EditStatus[] = ['pending', 'uploading', 'submitting', 'queued', 'processing', 'saving'];

export type EditConfig = { configured: boolean; limits: typeof editLimits; pricing: typeof editPricing };
export type EditJobSummary = {
  id: string;
  createdAt: string;
  sourceName: string;
  sourceInfo: VideoInfo;
  status: EditStatus;
  estimateCents: number;
  estimatedCredits?: number;
  chargedCredits?: number;
};
export type EditJobDetail = EditJobSummary & {
  prompt: string;
  publicFigureThreshold: PublicFigureThreshold;
  source: AssetLink;
  keyframes: (AssetLink & { seconds: number })[];
  output?: AssetLink & { info: VideoInfo; downloadUrl: string };
  issue?: string;
  taskId?: string;
};
