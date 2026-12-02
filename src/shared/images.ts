import type { AssetLink } from './recast.ts';

export const imageRatios = [
  'auto', '21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4',
  '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21',
] as const;
export const imageTiers = [
  { id: '768sq', label: '768 × 768', pixels: 768 ** 2, price: 410 },
  { id: '1k', label: '1K', pixels: 1024 ** 2, price: 480 },
  { id: '1.5k', label: '1.5K', pixels: 1536 ** 2, price: 700 },
  { id: '2k', label: '2K', pixels: 2048 ** 2, price: 1000 },
  { id: '4k', label: '4K', pixels: 4096 ** 2, price: 6070 },
] as const;
export const moderationLevels = [0, 1, 2, 3, 4] as const;
export const imageLimits = {
  maxReferences: 10,
  bytesPerReference: 10 * 1024 ** 2,
  referenceBytesTotal: 30 * 1024 ** 2,
  minSide: 256,
  maxSide: 6256,
  maxAspect: 8,
  maxReferencePixels: 16 * 1024 ** 2,
  maxCustomPixels: 16_822_272,
  maxCustomPixelsWithReferences: 4_194_304,
  maxPromptBytes: 64 * 1024,
};

export type ImageRatio = typeof imageRatios[number];
export type ImageTier = typeof imageTiers[number]['id'];
export type ImageResolution = ImageTier | 'match_input';
export type ImageDimensions = { width: number; height: number };
export type ImageSize = { resolution: ImageResolution; aspectRatio: ImageRatio } | ImageDimensions;
export type ImageSettings = { size: ImageSize; grounding: boolean; safetyTolerance: typeof moderationLevels[number] };

export const imageDefaults: ImageSettings = {
  size: { resolution: '1k', aspectRatio: 'auto' }, grounding: true, safetyTolerance: 4,
};

export function imageSizeIssue(size: ImageSize, referenceCount: number): string | undefined {
  if ('width' in size) {
    const { width, height } = size;
    if (![width, height].every(value => Number.isInteger(value) && value >= imageLimits.minSide && value <= imageLimits.maxSide)) {
      return 'Enter a width and height from 256 to 6,256 pixels.';
    }
    if (Math.max(width, height) > imageLimits.maxAspect * Math.min(width, height)) {
      return 'Choose an aspect ratio between 1:8 and 8:1.';
    }
    const pixelLimit = referenceCount ? imageLimits.maxCustomPixelsWithReferences : imageLimits.maxCustomPixels;
    if (width * height > pixelLimit) {
      return referenceCount
        ? 'Custom dimensions with references can use up to 4,194,304 pixels.'
        : 'Custom dimensions can use up to 16,822,272 pixels.';
    }
  } else if (size.resolution === 'match_input' && !referenceCount) {
    return 'Add a reference image to match its size.';
  }
}

export function imageReferenceIssue({ width, height }: ImageDimensions): string | undefined {
  if (Math.min(width, height) < imageLimits.minSide) return 'Reference images must be at least 256 pixels on each side.';
  if (width * height > imageLimits.maxReferencePixels) return 'Reference images must be at most 16 MP.';
}

export function imageEstimate(size: ImageSize, firstReference?: ImageDimensions): number | undefined {
  if ('resolution' in size && size.resolution !== 'match_input') {
    return imageTiers.find(tier => tier.id === size.resolution)?.price;
  }
  const pixels = 'width' in size ? size.width * size.height : firstReference
    ? Math.min(firstReference.width * firstReference.height, imageLimits.maxCustomPixelsWithReferences)
    : undefined;
  if (!pixels) return undefined;
  return (imageTiers.find(tier => tier.pixels >= pixels) ?? imageTiers.at(-1)!).price;
}

export const imageStatusLabels = {
  pending: 'Waiting locally',
  submitting: 'Submitting',
  queued: 'Pending at BFL',
  reasoning: 'Reasoning',
  processing: 'Generating',
  saving: 'Saving result',
  ready: 'Ready',
  failed: 'Failed',
  moderated: 'Moderation rejected',
  paused: 'Needs attention',
  unconfirmed: 'Submission unconfirmed',
  deleting: 'Deletion pending',
} as const;
export type ImageJobStatus = keyof typeof imageStatusLabels;
export const activeImageStatuses: readonly ImageJobStatus[] = [
  'pending', 'submitting', 'queued', 'reasoning', 'processing', 'saving',
];
export type ImageJobSummary = {
  id: string;
  createdAt: string;
  status: ImageJobStatus;
  prompt: string;
  settings: ImageSettings;
  estimate?: number;
  settledCredits?: number;
};
export type ImageJobDetail = ImageJobSummary & {
  references: AssetLink[];
  output?: AssetLink & { downloadUrl: string; info: ImageDimensions };
  issue?: string;
  requestId?: string;
};
export type ImageConfig = { configured: boolean };
