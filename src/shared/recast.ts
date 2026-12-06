export const resolutions = ['480p', '720p', '1080p'] as const;
export type Resolution = typeof resolutions[number];

export const limits = {
  minSeconds: 4,
  minSourceFps: 16,
  maxReferences: 8,
  sourceBytes: 100 * 1024 * 1024,
  referenceBytes: 10 * 1024 * 1024,
  promptCharacters: 10_000,
};

/**
 * The Higgsfield object-swap models Recast can use. Rates are list prices in 1/10,000 USD per second.
 * https://open.higgsfield.ai/models/higgsfield/genjutsu-light/object-swap/v1.0
 * https://open.higgsfield.ai/models/higgsfield/genjutsu/object-swap/v1.0
 */
export const recastModels = {
  'genjutsu-light': {
    name: 'Genjutsu Light', short: 'Light', path: '/higgsfield/genjutsu-light/object-swap/v1.0',
    maxSeconds: 15, minPixels: 0, summary: '4–15 s · keeps audio',
    rates: { '480p': 739, '720p': 1471, '1080p': 2936 },
  },
  genjutsu: {
    name: 'Genjutsu', short: 'Genjutsu', path: '/higgsfield/genjutsu/object-swap/v1.0',
    // Genjutsu trims sources past 30 s itself but bills the full source length, so longer clips are refused.
    maxSeconds: 30, minPixels: 409_600, summary: '4–30 s · higher quality',
    rates: { '480p': 1540, '720p': 3446, '1080p': 8346 },
  },
} as const satisfies Record<string, {
  name: string; short: string; path: string; maxSeconds: number; minPixels: number; summary: string; rates: Record<Resolution, number>;
}>;

export type RecastModel = keyof typeof recastModels;
export const recastModelIds = Object.keys(recastModels) as RecastModel[];
export const defaultRecastModel: RecastModel = 'genjutsu-light';
export const imageTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;

export function isResolution(value: unknown): value is Resolution {
  return resolutions.some(resolution => resolution === value);
}

export function isRecastModel(value: unknown): value is RecastModel {
  return recastModelIds.some(model => model === value);
}

/** Checks a source clip's length and frame size against a model's limits. */
export function recastSourceIssue(model: RecastModel, { seconds, width, height }: VideoInfo): string | undefined {
  const { name, maxSeconds, minPixels } = recastModels[model];
  if (seconds < limits.minSeconds || seconds > maxSeconds) {
    return model === 'genjutsu-light'
      ? `${name} accepts 4–15 second clips. Shorten it in Trim, or choose Genjutsu (up to 30 s).`
      : `${name} accepts 4–${maxSeconds} second clips. Shorten it in Trim.`;
  }
  if (width * height < minPixels) {
    return `${name} needs at least ${minPixels.toLocaleString('en-US')} pixels per frame, such as 480×854 or 640×640. `
      + `This clip is ${width}×${height}. Choose Genjutsu Light or a larger export.`;
  }
}

export function estimateCost(seconds: number, rate: number): number {
  return Math.ceil(seconds) * rate;
}

export type VideoInfo = { seconds: number; width: number; height: number };

export function aspectLabel({ width, height }: VideoInfo): string {
  for (const [w, h] of [[9, 16], [16, 9], [1, 1], [4, 3], [3, 4], [4, 5], [5, 4]]) {
    if (Math.abs((width / height) / (w / h) - 1) <= 0.01) return w + ':' + h;
  }
  let a = width;
  let b = height;
  while (b) [a, b] = [b, a % b];
  return width / a + ':' + height / a;
}

export const statusLabels = {
  pending: 'Waiting locally',
  uploading: 'Uploading',
  submitting: 'Submitting',
  queued: 'Queued at Higgsfield',
  processing: 'Processing',
  saving: 'Saving result',
  ready: 'Ready',
  failed: 'Failed',
  moderated: 'Moderation rejected',
  canceled: 'Canceled',
  paused: 'Needs attention',
  unconfirmed: 'Submission unconfirmed',
  deleting: 'Deletion pending',
} as const;

export type JobStatus = keyof typeof statusLabels;
export const activeStatuses: readonly JobStatus[] = ['pending', 'uploading', 'submitting', 'queued', 'processing', 'saving'];

export type AssetLink = { name: string; url: string };
export type JobSummary = {
  id: string;
  createdAt: string;
  sourceName: string;
  sourceInfo: VideoInfo;
  model: RecastModel;
  resolution: Resolution;
  estimate: number;
  status: JobStatus;
};

export type JobDetail = JobSummary & {
  prompt: string;
  source: AssetLink;
  references: AssetLink[];
  output?: AssetLink & { info: VideoInfo; downloadUrl: string };
  issue?: string;
  requestId?: string;
};

export type AppConfig = {
  configured: boolean;
  limits: typeof limits;
  models: typeof recastModels;
  resolutions: readonly Resolution[];
};
