export const resolutions = ['480p', '720p', '1080p'] as const;
export type Resolution = typeof resolutions[number];

export const limits = {
  minSeconds: 4,
  maxSeconds: 15,
  minSourceFps: 16,
  maxReferences: 8,
  sourceBytes: 100 * 1024 * 1024,
  referenceBytes: 10 * 1024 * 1024,
  promptCharacters: 10_000,
};

export const listRates = { '480p': 739, '720p': 1471, '1080p': 2936 } satisfies Record<Resolution, number>;
export const imageTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const examplePrompt = 'Replace the main person with the character in the reference images. Preserve the original scene, camera movement, lighting, and performance.';

export function isResolution(value: unknown): value is Resolution {
  return resolutions.some(resolution => resolution === value);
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
} as const;

export type JobStatus = keyof typeof statusLabels;
export const activeStatuses: readonly JobStatus[] = ['pending', 'uploading', 'submitting', 'queued', 'processing', 'saving'];

export type AssetLink = { name: string; url: string };
export type JobSummary = {
  id: string;
  createdAt: string;
  sourceName: string;
  sourceInfo: VideoInfo;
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
  rates: Record<Resolution, number>;
  resolutions: readonly Resolution[];
};
