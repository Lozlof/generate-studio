import type { AssetLink, VideoInfo } from './recast.ts';

export const downloadLimits = { maxBytes: 2_000_000_000, urlCharacters: 2048 };

export const downloadStatusLabels = {
  pending: 'Waiting locally', downloading: 'Downloading', saving: 'Saving video', ready: 'Ready',
  failed: 'Failed', deleting: 'Deletion pending',
} as const;

export type DownloadStatus = keyof typeof downloadStatusLabels;
export const activeDownloadStatuses: readonly DownloadStatus[] = ['pending', 'downloading', 'saving'];
// A running download can be deleted, which cancels it. Only the short final save cannot be interrupted.
export const undeletableDownloadStatuses: readonly DownloadStatus[] = ['saving'];

export type DownloadConfig = { configured: boolean; version?: string; limits: typeof downloadLimits };

export type DownloadJobSummary = {
  id: string;
  createdAt: string;
  status: DownloadStatus;
  url: string;
  title?: string;
  progress?: number;
  bytes?: number;
};

export type DownloadJobDetail = DownloadJobSummary & {
  issue?: string;
  output?: AssetLink & { info: VideoInfo; downloadUrl: string };
};

/** Checks a pasted video link before it is passed to yt-dlp. */
export function downloadUrlIssue(value: unknown): string | undefined {
  const invalid = 'Paste a full http or https link to a video.';
  if (typeof value !== 'string' || !value.trim()) return invalid;
  if (value.trim().length > downloadLimits.urlCharacters) return 'Video links can be at most 2,048 characters.';
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return invalid;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return invalid;
  if (url.username || url.password) return 'Remove the user name and password from the link.';
}
