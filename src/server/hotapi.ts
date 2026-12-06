import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import { http1Fetch } from './http1-fetch.ts';
import { mediaUrl as checkedUrl, networkReason, oneLine, ProviderError, retryDelay } from './provider.ts';
import type { ProviderStatus, RecastBody, RecastProvider } from './provider.ts';

/**
 * HotAPI's gateway. The OpenAPI contract at https://api.hotapi.ai/docs/json is authoritative for paths and fields.
 * Every task is asynchronous: submit, then poll GET /v1/tasks/{id} until a terminal status.
 */
export const hotapiOrigin = 'https://api.hotapi.ai';
const mediaUrl = (value: unknown) => checkedUrl(value, 'HotAPI');
const taskIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

type Envelope = { type?: unknown; code?: unknown; message?: unknown; request_id?: unknown };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProviderError('HotAPI returned an unreadable response.', { transient: true });
  }
  return value as Record<string, unknown>;
}

/** Whether HotAPI's error code says the content was refused, rather than the run failing. */
function refusedContent(code: unknown) {
  return typeof code === 'string' && /content_policy|moderat|nsfw|safety/i.test(code);
}

async function httpError(response: Response) {
  const { status } = response;
  let envelope: Envelope = {};
  try {
    const parsed = object(await response.json()).error;
    if (parsed && typeof parsed === 'object') envelope = parsed as Envelope;
  } catch {
    // Some failures, such as a proxy's 502 page, carry no JSON envelope.
  }
  const detail = oneLine(envelope.message);
  let message: string;
  if (status === 401) message = 'HotAPI rejected the API key. Check HOTAPI_API_KEY and restart the studio.';
  else if (status === 402) message = 'Your HotAPI balance is too low for this run. Add credits in the HotAPI dashboard, then generate again.';
  else if (status === 400 && envelope.code === 'content_policy_violation') {
    message = 'HotAPI’s content screen refused this request. Nothing was charged.';
  } else if (status === 400 || status === 404 || status === 409) {
    message = 'HotAPI rejected the request' + (detail ? ': ' + detail : '.');
  } else if (status === 429) message = 'HotAPI is limiting requests. Try again shortly.';
  else message = 'HotAPI returned HTTP ' + status + '.';
  const requestId = envelope.request_id;
  return new ProviderError(message, {
    status,
    transient: status === 408 || status === 429 || status >= 500,
    retryAfter: retryDelay(response.headers.get('retry-after')),
    correlationId: typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(requestId) ? requestId : undefined,
  });
}

/** The default transport is HTTP/1.1: see `http1Fetch` for why HotAPI avoids Node's HTTP/2 fetch. */
export function createHotApi(key: string, transport: typeof fetch = http1Fetch): RecastProvider {
  async function send(url: string, init: RequestInit, signal: AbortSignal, timeout: number) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    let response: Response;
    try {
      response = await transport(url, { ...init, signal: deadline, redirect: 'error' });
    } catch (error) {
      signal.throwIfAborted();
      throw new ProviderError(`Could not reach HotAPI or its media storage (${networkReason(error)}).`, { transient: true });
    }
    if (!response.ok) throw await httpError(response);
    return response;
  }

  async function api(path: string, signal: AbortSignal, init: { body?: BodyInit; json?: object; key?: string } = {}, timeout = 30_000) {
    const headers = new Headers({ Authorization: 'Bearer ' + key });
    if (init.json) headers.set('Content-Type', 'application/json');
    if (init.key) headers.set('Idempotency-Key', init.key);
    const body = init.json ? JSON.stringify(init.json) : init.body;
    const response = await send(hotapiOrigin + path, { method: body ? 'POST' : 'GET', headers, body }, signal, timeout);
    try {
      return object(await response.json());
    } catch {
      signal.throwIfAborted();
      throw new ProviderError('HotAPI returned an unreadable response.', { transient: true });
    }
  }

  return {
    /** Uploads a local file for a public URL that HotAPI keeps for 24 hours. */
    async upload(path: string, contentType: string, signal: AbortSignal) {
      const form = new FormData();
      form.append('file', await openAsBlob(path, { type: contentType }), basename(path));
      const response = await api('/v1/uploads', signal, { body: form }, 180_000);
      return mediaUrl(response.url);
    },
    /** Submits to a model endpoint, such as /v1/minimax-h3-recast-spicy. A repeat of the same key and body returns the same task. */
    async submit(modelPath: string, body: RecastBody, idempotencyKey: string, signal: AbortSignal) {
      const response = await api(modelPath, signal, { json: body, key: idempotencyKey });
      const id = response.id;
      if (typeof id !== 'string' || !taskIdPattern.test(id)) {
        throw new ProviderError('HotAPI did not return a usable task ID.', { transient: true });
      }
      const credits = response.estimated_credits_cost;
      // 1000 credits are $1, and estimates are in 1/10,000 USD.
      return { requestId: id, charged: typeof credits === 'number' && Number.isFinite(credits) && credits >= 0 ? credits * 10 : undefined };
    },
    async status(id: string, signal: AbortSignal): Promise<ProviderStatus> {
      const response = await api('/v1/tasks/' + encodeURIComponent(id), signal);
      if (response.id !== id) throw new ProviderError('HotAPI returned an unexpected task status.', { transient: true });
      const expires = response.expires_at;
      const expiresAt = typeof expires === 'number' && Number.isFinite(expires) ? new Date(expires * 1000).toISOString() : undefined;
      const error = response.error && typeof response.error === 'object' ? response.error as Envelope : {};
      switch (response.status) {
        case 'pending':
        case 'queued':
          return { status: 'queued', expiresAt };
        case 'processing':
          return { status: 'in_progress', expiresAt };
        case 'succeeded': {
          const assets = object(response.output).assets;
          const first = Array.isArray(assets) ? assets[0] : undefined;
          return { status: 'completed', outputUrl: mediaUrl(object(first).url), expiresAt };
        }
        case 'failed':
          return { status: refusedContent(error.code) ? 'nsfw' : 'failed', detail: oneLine(error.message), expiresAt };
        case 'cancelled':
          return { status: 'canceled', expiresAt };
        case 'expired':
          return { status: 'failed', detail: 'The task expired at HotAPI before its result was saved.', expiresAt };
        default:
          throw new ProviderError('HotAPI returned an unexpected task status.', { transient: true });
      }
    },
    /** Downloads a result from HotAPI's CDN. The URL is public, so the API key is not sent. */
    async download(url: string, signal: AbortSignal) {
      const response = await send(mediaUrl(url), { method: 'GET' }, signal, 180_000);
      if (!response.body) throw new ProviderError('HotAPI returned an empty video download.');
      return response.body;
    },
  };
}
