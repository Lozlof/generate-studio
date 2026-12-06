export const resolutions = ['480p', '720p', '1080p'] as const;
export type Resolution = typeof resolutions[number];

export const limits = {
  /** The most references any model takes; each model has its own `maxReferences`. */
  maxReferences: 8,
  sourceBytes: 100 * 1024 * 1024,
  referenceBytes: 10 * 1024 * 1024,
  promptCharacters: 10_000,
};

/** The services Recast sends work to, and the server variable that holds each one's key. */
export const providerNames = { higgsfield: 'Higgsfield', hotapi: 'HotAPI' } as const;
export type Provider = keyof typeof providerNames;
export const providerIds = Object.keys(providerNames) as Provider[];
export const providerKeys: Record<Provider, string> = { higgsfield: 'HF_KEY', hotapi: 'HOTAPI_API_KEY' };

const higgsfieldClip = { provider: 'higgsfield', task: 'Object Swap', minSeconds: 4, maxBytes: 100 * 1024 * 1024, sizeLabel: '100 MiB',
  maxReferences: 8, minBilledSeconds: 0, modes: false, characterTags: false } as const;

export type ModelSpec = {
  name: string; short: string; provider: Provider; task: string; path: string;
  minSeconds: number; maxSeconds: number; maxBytes: number; sizeLabel: string; maxReferences: number;
  minPixels: number; minFps: number; summary: string;
  /** Per second of the source, by output resolution. Models with modes price by mode instead. */
  rates: Partial<Record<Resolution, number>>;
  /** The shortest length the provider bills, in seconds. */
  minBilledSeconds: number;
  promptRequired: boolean;
  /** Whether the model takes the audio and draft settings (Seedance only). */
  options: boolean;
  /** Whether the model takes Normal or Planner instead of an output resolution (MiniMax H3 Recast). */
  modes: boolean;
  /** Whether two or more references must be named <Character1>, <Character2>… in the prompt. */
  characterTags: boolean;
};

/**
 * The models Recast can use. Rates are list prices in 1/10,000 USD per second of the source.
 * https://open.higgsfield.ai/models/higgsfield/genjutsu-light/object-swap/v1.0
 * https://open.higgsfield.ai/models/higgsfield/genjutsu/object-swap/v1.0
 * https://open.higgsfield.ai/models/bytedance/seedance-2.5/video-edit
 * https://hotapi.ai/models/minimax-h3-recast-spicy/recast-video
 */
export const recastModels = {
  'genjutsu-light': {
    ...higgsfieldClip, name: 'Genjutsu Light', short: 'Light', path: '/higgsfield/genjutsu-light/object-swap/v1.0',
    maxSeconds: 15, minPixels: 0, minFps: 16, summary: '4–15 s · keeps audio',
    rates: { '480p': 739, '720p': 1471, '1080p': 2936 }, promptRequired: false, options: false,
  },
  genjutsu: {
    ...higgsfieldClip, name: 'Genjutsu', short: 'Genjutsu', path: '/higgsfield/genjutsu/object-swap/v1.0',
    // Genjutsu trims sources past 30 s itself but bills the full source length, so longer clips are refused.
    maxSeconds: 30, minPixels: 409_600, minFps: 16, summary: '4–30 s · higher quality',
    rates: { '480p': 1540, '720p': 3446, '1080p': 8346 }, promptRequired: false, options: false,
  },
  // ByteDance's model, through Higgsfield's API. Limits follow BytePlus's rules for Seedance 2.5 video editing.
  seedance: {
    ...higgsfieldClip, name: 'Seedance 2.5', short: 'Seedance', path: '/bytedance/seedance-2.5/video-edit',
    maxSeconds: 30, minPixels: 407_696, minFps: 24, summary: '4–30 s · by ByteDance · no real faces',
    rates: { '480p': 1387, '720p': 3264, '1080p': 7858 }, promptRequired: true, options: true,
  },
  // Replaces 1–3 people and keeps the background, cuts, and soundtrack. HotAPI checks the clip itself, so no frame minimums.
  minimax: {
    name: 'MiniMax H3 Recast', short: 'MiniMax', provider: 'hotapi', task: 'Character Recast', path: '/v1/minimax-h3-recast-spicy',
    minSeconds: 5, maxSeconds: 16, maxBytes: 25_000_000, sizeLabel: '25 MB', maxReferences: 3, minPixels: 0, minFps: 0,
    summary: '5–16 s · keeps audio · 1–3 people', rates: {}, minBilledSeconds: 5,
    promptRequired: false, options: false, modes: true, characterTags: true,
  },
} as const satisfies Record<string, ModelSpec>;

/**
 * MiniMax H3 Recast's modes. Each makes one fixed output size; `resolution` is the nearest tier, which jobs store.
 * Rates are in 1/10,000 USD per second.
 */
export const recastModes = {
  normal: {
    label: 'Normal', detail: 'Face and upper body; keeps the source’s lower-body outfit shape', short: 'upper body',
    size: '832×480', rate: 200, resolution: '480p',
  },
  planner: {
    label: 'Planner', detail: 'Whole body, outfit and shoes', short: 'whole body',
    size: '1280×736', rate: 1000, resolution: '720p',
  },
} as const;
export type RecastMode = keyof typeof recastModes;
export const recastModeIds = Object.keys(recastModes) as RecastMode[];
export const defaultRecastMode: RecastMode = 'normal';
export const minimaxPromptExample = 'Replace <Character1> with the person in image 1.';

export function isRecastMode(value: unknown): value is RecastMode {
  return recastModeIds.some(mode => mode === value);
}

/** Turns a completed Seedance draft into a 1080p video, as a new paid request. */
export const seedanceFinalizePath = '/bytedance/seedance-2.5/finalize-draft';
/** Higgsfield accepts finalization within seven days of the draft. */
export const seedanceDraftDays = 7;
export const seedancePromptExample = 'Replace the person in the video with the character in image 1.';

export const recastAudioLabels = { source: 'Keep source audio', generate: 'Generate new audio', silent: 'Silent' } as const;
export type RecastAudio = keyof typeof recastAudioLabels;
export const recastAudioModes = Object.keys(recastAudioLabels) as RecastAudio[];

export function isRecastAudio(value: unknown): value is RecastAudio {
  return recastAudioModes.some(mode => mode === value);
}

/** Whether a draft can still be finalized: when it was created, plus seven days, and before Higgsfield's own expiry. */
export function draftExpired(createdAt: string, now: number, expiresAt?: string) {
  const limit = Date.parse(createdAt) + seedanceDraftDays * 24 * 60 * 60 * 1000;
  return now >= limit || (expiresAt !== undefined && Date.parse(expiresAt) <= now);
}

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

/** A model's settings, typed so every field can be read the same way for any model. */
export function modelSpec(model: RecastModel, models: Record<RecastModel, ModelSpec> = recastModels): ModelSpec {
  return models[model];
}

/** The per-second rate for a run: by mode for MiniMax, by output resolution otherwise. */
export function recastRate(model: RecastModel, resolution: Resolution, mode?: RecastMode): number {
  const spec = modelSpec(model);
  return spec.modes ? recastModes[mode ?? defaultRecastMode].rate : spec.rates[resolution] ?? 0;
}

/** The list price of a run, in 1/10,000 USD: whole source seconds, at least the model's billed minimum. */
export function estimateFor(model: RecastModel, seconds: number, choice: { resolution: Resolution; mode?: RecastMode }): number {
  return Math.max(modelSpec(model).minBilledSeconds, Math.ceil(seconds)) * recastRate(model, choice.resolution, choice.mode);
}

/** Checks a source file's size against the model's limit. */
export function recastSizeIssue(model: RecastModel, bytes: number): string | undefined {
  const { name, maxBytes, sizeLabel } = modelSpec(model);
  if (bytes > 0 && bytes <= maxBytes) return;
  return maxBytes < limits.sourceBytes
    ? `${name} accepts videos up to ${sizeLabel}. Shorten it in Trim or export at a lower bitrate.`
    : `Choose an MP4 between 1 byte and ${sizeLabel}.`;
}

/** With two or more references, MiniMax needs each one named in order in the prompt. */
export function characterTagIssue(model: RecastModel, prompt: string, references: number): string | undefined {
  if (!modelSpec(model).characterTags || references < 2) return;
  const tags = Array.from({ length: references }, (_, index) => `<Character${index + 1}>`);
  if (tags.every(tag => prompt.includes(tag))) return;
  return `With ${references} character images, name each one in the prompt, in order: ${tags.join(', ')}.`;
}

/** Checks a source clip's length, frame size, and (when measured by the server) frame rate against a model's limits. */
export function recastSourceIssue(model: RecastModel, { seconds, width, height }: VideoInfo, fps?: number): string | undefined {
  const { name, minSeconds, maxSeconds, minPixels, minFps } = modelSpec(model);
  if (seconds < minSeconds || seconds > maxSeconds) {
    return model === 'genjutsu-light'
      ? `${name} accepts 4–15 second clips. Shorten it in Trim, or choose Genjutsu (up to 30 s).`
      : `${name} accepts ${minSeconds}–${maxSeconds} second clips. Shorten it in Trim.`;
  }
  if (width * height < minPixels) {
    return `${name} needs at least ${minPixels.toLocaleString('en-US')} pixels per frame, such as 480×854 or 640×640. `
      + `This clip is ${width}×${height}. Choose Genjutsu Light or a larger export.`;
  }
  if (fps !== undefined && !(fps >= minFps)) {
    return `${name} needs at least ${minFps} FPS. Export the source at 24 or 30 FPS.`;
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
  queued: 'Queued',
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
  /** Seedance only. */
  audio?: RecastAudio;
  /** MiniMax H3 Recast only. */
  mode?: RecastMode;
  /** A Seedance 480p draft that can be finalized at 1080p. */
  draft?: boolean;
  /** For a 1080p final, the draft job it was made from. */
  draftOf?: string;
  /** For a draft, the final job made from it. */
  finalizedAs?: string;
};

export type JobDetail = JobSummary & {
  prompt: string;
  source: AssetLink;
  references: AssetLink[];
  output?: AssetLink & { info: VideoInfo; downloadUrl: string; codec?: string };
  issue?: string;
  requestId?: string;
  /** The provider's exact charge, in 1/10,000 USD, when it reports one. */
  charged?: number;
};

export type AppConfig = {
  /** Whether any provider has a key. */
  configured: boolean;
  providers: Record<Provider, boolean>;
  limits: typeof limits;
  models: typeof recastModels;
  resolutions: readonly Resolution[];
  /** Whether ffmpeg is installed, which Keep source audio needs. */
  ffmpeg: boolean;
};
