import { openAsBlob } from 'node:fs';
import { isIP } from 'node:net';
import type { Resolution } from '../shared/recast.ts';

const origin = 'https://api.higgsfield.ai';
const statuses = ['queued', 'in_progress', 'completed', 'failed', 'nsfw', 'canceled'] as const;

/** The body Recast sends: a Genjutsu object swap, a Seedance 2.5 video edit, or a Seedance draft finalization. */
export type GenerationInput = {
  video_url: string;
  image_urls: string[];
  prompt: string;
  resolution: Resolution;
  generate_audio?: boolean;
  draft?: true;
} | { draft_id: string; resolution: '1080p' };

type ProviderStatus = {
  status: typeof statuses[number];
  outputUrl?: string;
  expiresAt?: string;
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

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProviderError('Higgsfield returned an unreadable response.', { transient: true });
  }
  return value as Record<string, unknown>;
}

function mediaUrl(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const { protocol, username, password, hostname, port } = new URL(value);
      if (protocol === 'https:' && !username && !password && !port && hostname.includes('.')
        && !hostname.endsWith('.localhost') && !hostname.endsWith('.local') && !isIP(hostname)) return value;
    } catch {
      // Report the invalid URL without including the upstream value.
    }
  }
  throw new ProviderError('Higgsfield returned an invalid media URL.');
}

function retryDelay(value: string | null) {
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function httpError(response: Response) {
  const { status } = response;
  const messages: Record<number, string> = {
    400: 'Higgsfield rejected the request. Check the media and prompt.',
    401: 'Higgsfield rejected the API credential. Check HF_KEY and restart the studio.',
    403: 'Higgsfield denied the request. Check API access and available balance.',
    404: 'Higgsfield could not find the model or request for this account.',
    422: 'Higgsfield rejected the request parameters.',
    423: 'Higgsfield has temporarily blocked this model.',
    429: 'Higgsfield is limiting requests. Try again after its queue clears.',
  };
  const rawCorrelation = response.headers.get('x-correlation-id');
  return new ProviderError(messages[status] ?? 'Higgsfield returned HTTP ' + status + '.', {
    status,
    transient: status === 408 || status === 429 || status >= 500,
    retryAfter: retryDelay(response.headers.get('retry-after')),
    correlationId: rawCorrelation && /^[a-zA-Z0-9_-]{1,100}$/.test(rawCorrelation) ? rawCorrelation : undefined,
  });
}

export function createHiggsfield(credential: string, transport: typeof fetch = fetch) {
  async function send(url: string, init: RequestInit, signal: AbortSignal, timeout: number) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    let response: Response;
    try {
      response = await transport(url, { ...init, signal: deadline, redirect: 'error' });
    } catch {
      signal.throwIfAborted();
      throw new ProviderError('Could not reach Higgsfield or its media storage.', { transient: true });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw httpError(response);
    }
    return response;
  }

  async function api(path: string, signal: AbortSignal, body?: object, key?: string) {
    const headers = new Headers({ Authorization: 'Key ' + credential });
    if (body) headers.set('Content-Type', 'application/json');
    if (key) headers.set('Idempotency-Key', key);
    const response = await send(origin + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }, signal, 30_000);
    try {
      return object(await response.json());
    } catch {
      signal.throwIfAborted();
      throw new ProviderError('Higgsfield returned an unreadable response.', { transient: true });
    }
  }

  return {
    async upload(path: string, contentType: string, signal: AbortSignal) {
      const response = await api('/files/generate-upload-url', signal, { content_type: contentType });
      const publicUrl = mediaUrl(response.public_url);
      const uploadUrl = mediaUrl(response.upload_url);
      const headers = new Headers();
      for (const [name, value] of Object.entries(object(response.upload_headers))) {
        if (typeof value !== 'string' || /^(authorization|proxy-authorization|cookie|host|hf-api-key|hf-secret)$/i.test(name)) {
          throw new ProviderError('Higgsfield returned invalid upload headers.');
        }
        headers.set(name, value);
      }
      if (!headers.has('content-type')) headers.set('content-type', contentType);
      const blob = await openAsBlob(path, { type: contentType });
      const uploaded = await send(uploadUrl, { method: 'PUT', headers, body: blob }, signal, 180_000);
      await uploaded.body?.cancel().catch(() => {});
      return publicUrl;
    },
    /** Submits to a model endpoint from `recastModels`, such as /higgsfield/genjutsu/object-swap/v1.0. */
    async submit(modelPath: string, body: GenerationInput, key: string, signal: AbortSignal) {
      const response = await api(modelPath, signal, body, key);
      const id = response.request_id;
      if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        throw new ProviderError('Higgsfield did not return a usable request ID.', { transient: true });
      }
      return id;
    },
    async status(id: string, signal: AbortSignal): Promise<ProviderStatus> {
      const response = await api('/requests/' + encodeURIComponent(id) + '/status', signal);
      const status = statuses.find(state => state === response.status);
      if (!status || response.request_id !== id) {
        throw new ProviderError('Higgsfield returned an unexpected request status.', { transient: true });
      }
      return {
        status,
        outputUrl: status === 'completed' ? mediaUrl(object(response.video).url) : undefined,
        expiresAt: typeof response.expires_at === 'string' ? response.expires_at : undefined,
      };
    },
    async download(url: string, signal: AbortSignal) {
      const response = await send(mediaUrl(url), { method: 'GET' }, signal, 180_000);
      if (!response.body) throw new ProviderError('Higgsfield returned an empty video download.');
      return response.body;
    },
  };
}

export type Higgsfield = ReturnType<typeof createHiggsfield>;
