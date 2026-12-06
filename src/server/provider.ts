import { isIP } from 'node:net';
import type { RecastMode, Resolution } from '../shared/recast.ts';

/** What Recast sends: a Genjutsu object swap, a Seedance edit or draft finalization, or a MiniMax H3 Recast. */
export type RecastBody = {
  video_url: string;
  image_urls: string[];
  prompt: string;
  resolution: Resolution;
  generate_audio?: boolean;
  draft?: true;
} | { draft_id: string; resolution: '1080p' } | {
  video_url: string;
  reference_image_urls: string[];
  mode: RecastMode;
  prompt?: string;
};

export const providerStatuses = ['queued', 'in_progress', 'completed', 'failed', 'nsfw', 'canceled'] as const;

export type ProviderStatus = {
  status: typeof providerStatuses[number];
  outputUrl?: string;
  expiresAt?: string;
  /** The provider's own explanation of a failure, already shortened to one line. */
  detail?: string;
};

/** The calls the Recast worker makes, implemented by each provider. */
export type RecastProvider = {
  upload(path: string, contentType: string, signal: AbortSignal): Promise<string>;
  /** Sends the body with the key as its Idempotency-Key. `charged` is the exact cost in 1/10,000 USD, when reported. */
  submit(path: string, body: RecastBody, key: string, signal: AbortSignal): Promise<{ requestId: string; charged?: number }>;
  status(id: string, signal: AbortSignal): Promise<ProviderStatus>;
  download(url: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
};

export class ProviderError extends Error {
  status?: number;
  retryAfter?: number;
  transient: boolean;
  correlationId?: string;

  constructor(message: string, options: {
    status?: number; retryAfter?: number; transient?: boolean; correlationId?: string;
  } = {}) {
    super(message);
    this.status = options.status;
    this.retryAfter = options.retryAfter;
    this.transient = options.transient ?? false;
    this.correlationId = options.correlationId;
  }
}

/** Accepts only a plain public HTTPS URL, so a provider response cannot point downloads at local addresses. */
export function mediaUrl(value: unknown, provider: string): string {
  if (typeof value === 'string') {
    try {
      const { protocol, username, password, hostname, port } = new URL(value);
      if (protocol === 'https:' && !username && !password && !port && hostname.includes('.')
        && !hostname.endsWith('.localhost') && !hostname.endsWith('.local') && !isIP(hostname)) return value;
    } catch {
      // Report the invalid URL without including the upstream value.
    }
  }
  throw new ProviderError(provider + ' returned an invalid media URL.');
}

export function retryDelay(value: string | null) {
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/**
 * Why a request got no HTTP reply, such as "timed out" or "ECONNRESET: other side closed", for issues and the log.
 * fetch reports these as a TypeError whose cause holds the socket error.
 */
export function networkReason(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timed out';
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof Error) {
    const code = 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
    const message = oneLine(cause.message, 120) ?? '';
    return [code, message].filter(Boolean).join(': ') || 'no reply';
  }
  return (error instanceof Error ? oneLine(error.message, 120) : undefined) ?? 'no reply';
}

/** A provider's message reduced to one short line, for showing in job details. */
export function oneLine(value: unknown, limit = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}
