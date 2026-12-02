import type { ImageSettings } from '../shared/images.ts';

const apiOrigin = 'https://api.bfl.ai';
const states = [
  'Pending', 'Reasoning', 'Generating', 'Ready', 'Request Moderated', 'Content Moderated',
  'Task not found', 'Error', 'Failed', 'No Card Generated',
] as const;
type BflStatus = typeof states[number];

export class BflError extends Error {
  readonly status?: number;
  readonly retryAfter?: number;

  constructor(message: string, status?: number, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }

  get transient() {
    return this.status === undefined || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function bflUrl(value: unknown, hostname: RegExp, path?: string) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password
      && hostname.test(url.hostname) && (path === undefined || url.pathname === path)) return url.href;
  } catch {
    // Callers report malformed provider responses without echoing the URL.
  }
}

function pollUrl(value: unknown) {
  return bflUrl(value, /^api(?:\.[a-z0-9-]+)?\.bfl\.ai$/, '/v1/get_result');
}

function sampleUrl(value: unknown) {
  return bflUrl(value, /^delivery(?:\.[a-z0-9-]+)?\.bfl\.ai$/);
}

function getRetryAfter(response: Response) {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function errorResponse(response: Response, body?: Record<string, unknown>) {
  const { status } = response;
  const fields = [
    'prompt', 'images', 'aspect_ratio', 'resolution', 'width', 'height', 'grounding', 'safety_tolerance',
  ];
  const invalid = Array.isArray(body?.detail)
    ? fields.filter(field => (body.detail as unknown[]).some(entry => {
      const loc = object(entry)?.loc;
      return Array.isArray(loc) && loc.includes(field);
    }))
    : [];
  const messages: Record<number, string> = {
    400: 'Black Forest Labs rejected the image request. Check the prompt, references, and settings.',
    401: 'Check BFL_API_KEY and restart the studio.',
    402: 'Black Forest Labs reported insufficient credits. Check your BFL balance.',
    403: 'Black Forest Labs denied access. Check BFL_API_KEY and the key’s project permissions.',
    422: invalid.length
      ? 'Black Forest Labs rejected these settings or inputs: ' + invalid.map(field => field.replaceAll('_', ' ')).join(', ') + '.'
      : 'Black Forest Labs rejected a setting or input. Check image dimensions and moderation settings.',
    429: 'Black Forest Labs is rate limiting requests. Try again after the limit clears.',
  };
  return new BflError(messages[status] ?? 'Black Forest Labs returned HTTP ' + status + '.', status, getRetryAfter(response));
}

export function createBfl(credential: string, transport: typeof fetch = fetch) {
  const headers = { 'x-key': credential, Accept: 'application/json' };

  async function send(url: string, init: RequestInit, signal: AbortSignal, timeout: number) {
    try {
      return await transport(url, {
        ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), redirect: 'error',
      });
    } catch {
      signal.throwIfAborted();
      throw new BflError('Could not reach Black Forest Labs or its image storage.');
    }
  }

  return {
    async submit(prompt: string, settings: ImageSettings, images: string[], signal: AbortSignal) {
      const { size, grounding, safetyTolerance } = settings;
      const dimensions = 'width' in size
        ? { width: size.width, height: size.height }
        : { resolution: size.resolution, aspect_ratio: size.aspectRatio };
      const response = await send(apiOrigin + '/v1/flux-3-image', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt, ...dimensions, grounding, safety_tolerance: safetyTolerance,
          ...(images.length ? { images } : {}),
        }),
      }, signal, 60_000);
      const body = object(await response.json().catch(() => undefined));
      signal.throwIfAborted();
      if (!response.ok) throw errorResponse(response, body);
      const id = body?.id;
      const url = pollUrl(body?.polling_url);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id) || !url) {
        throw new BflError('Black Forest Labs did not return a usable request receipt.');
      }
      return { id, url };
    },
    async status(url: string, id: string, signal: AbortSignal): Promise<{
      status: BflStatus; sample?: string; settledCredits?: number;
    }> {
      const target = pollUrl(url);
      if (!target) throw new BflError('Black Forest Labs supplied an invalid polling URL.', 400);
      const response = await send(target, { headers }, signal, 30_000);
      const body = object(await response.json().catch(() => undefined));
      signal.throwIfAborted();
      const status = states.find(item => item === body?.status);
      const terminal = status && status !== 'Pending' && status !== 'Reasoning' && status !== 'Generating';
      if (!response.ok && !(response.status === 503 && terminal && status !== 'Ready' && body?.id === id)) {
        if (response.status === 404) return { status: 'Task not found' };
        throw errorResponse(response, body);
      }
      if (!status || body?.id !== id) throw new BflError('Black Forest Labs returned an unreadable status.');
      const sample = status === 'Ready' ? sampleUrl(object(body.result)?.sample) : undefined;
      if (status === 'Ready' && !sample) throw new BflError('Black Forest Labs did not return a usable image URL.', 400);
      const credit = body.cost;
      return { status, sample, settledCredits: terminal && typeof credit === 'number' && Number.isFinite(credit) && credit >= 0 ? credit : undefined };
    },
    async download(url: string, signal: AbortSignal) {
      const target = sampleUrl(url);
      if (!target) throw new BflError('Black Forest Labs supplied an invalid image URL.', 400);
      const response = await send(target, {}, signal, 120_000);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw errorResponse(response);
      }
      if (!response.body) throw new BflError('Black Forest Labs returned an empty image.');
      return response.body;
    },
  };
}

export type Bfl = ReturnType<typeof createBfl>;
