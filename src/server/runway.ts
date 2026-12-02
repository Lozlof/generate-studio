import { openAsBlob } from 'node:fs';
import { isIP } from 'node:net';
import type { PublicFigureThreshold } from '../shared/video-edit.ts';
import { jobIdPattern } from './jobs.ts';

const origin = 'https://api.dev.runwayml.com';

export class RunwayError extends Error {
  readonly status?: number;
  readonly retryAfter?: number;

  constructor(message: string, status?: number, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }

  get transient() {
    return !this.status || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

type EditInput = {
  videoUri: string;
  promptText: string;
  keyframes?: { uri: string; seconds: number }[];
  contentModeration: { publicFigureThreshold: PublicFigureThreshold };
};

type RunwayTask =
  | { status: 'queued'; estimatedCredits?: number }
  | { status: 'processing'; estimatedCredits?: number }
  | { status: 'failed' | 'moderated' | 'canceled'; chargedCredits?: number; issue: string }
  | { status: 'succeeded'; chargedCredits?: number; downloadUrl?: string };

function creditAmount(value: unknown) {
  if (value && typeof value === 'object' && 'credits' in value) {
    const { credits } = value;
    if (typeof credits === 'number' && Number.isFinite(credits) && credits >= 0) return credits;
  }
}

function assetUrl(value: unknown) {
  if (typeof value === 'string') {
    let url: URL | undefined;
    try { url = new URL(value); } catch { /* Handled below. */ }
    if (url && url.protocol === 'https:' && !url.port && !url.username && !url.password
      && url.hostname.includes('.') && !isIP(url.hostname) && !/\.(?:localhost|local|internal)\.?$/.test(url.hostname)) {
      return url.href;
    }
  }
}

function retryDelay(headers: Headers) {
  const value = headers.get('retry-after');
  if (value === null) return;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
}

async function messageFor(response: Response) {
  const { status } = response;
  if (status === 400 || status === 403) {
    const body = await response.json().catch(() => undefined) as { error?: unknown; code?: unknown } | undefined;
    if (body?.code === 'INSUFFICIENT_CREDITS' || typeof body?.error === 'string'
      && /(?:insufficient|not enough|out of) credits|credit balance/i.test(body.error)) {
      return 'Runway has insufficient credits. Add credits to the Runway Dev project.';
    }
  }
  switch (status) {
    case 400: case 422:
      return 'Runway rejected the edit input. Check the source clip, prompt, and keyframe timestamps.';
    case 401:
      return 'Runway rejected the API key. Check RUNWAYML_API_SECRET and restart the studio.';
    case 402:
      return 'Runway has insufficient credits. Add credits to the Runway Dev project.';
    case 403:
      return 'Runway denied access. Check the API key, project credits, and model permissions.';
    case 404:
      return 'Runway could not find the requested resource. Check the task in Runway Dev.';
    case 429:
      return 'Runway is rate limiting requests. Wait a moment and try again.';
    default:
      return 'Runway could not complete the request. Check Runway Dev for details.';
  }
}

export function createRunway(credential: string, transport: typeof fetch = fetch) {
  const headers = { Authorization: 'Bearer ' + credential, 'X-Runway-Version': '2024-11-06' };

  async function request(url: string, init: RequestInit, signal: AbortSignal, failure: string, timeout: number) {
    let response: Response;
    try {
      response = await transport(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    } catch {
      signal.throwIfAborted();
      throw new RunwayError(failure);
    }
    if (!response.ok) {
      const message = url.startsWith(origin + '/') ? await messageFor(response) : failure;
      await response.body?.cancel().catch(() => {});
      throw new RunwayError(message, response.status, retryDelay(response.headers));
    }
    return response;
  }

  async function json(path: string, signal: AbortSignal, body?: object) {
    const response = await request(origin + path, body
      ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { headers }, signal, 'Could not reach Runway. Check the connection.', 30_000);
    const value: unknown = await response.json().catch(() => undefined);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RunwayError('Runway returned an unreadable response.');
    return value as Record<string, unknown>;
  }

  return {
    async upload(path: string, filename: string, contentType: string, signal: AbortSignal) {
      const blob = await openAsBlob(path, { type: contentType });
      const { uploadUrl, fields, runwayUri } = await json('/v1/uploads', signal, { filename, type: 'ephemeral' });
      const url = assetUrl(uploadUrl);
      if (!url || typeof runwayUri !== 'string' || !/^runway:\/\/\S+$/.test(runwayUri)
        || !fields || typeof fields !== 'object' || Array.isArray(fields)) {
        throw new RunwayError('Runway did not return a valid upload slot.');
      }
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) {
        if (key === 'file' || typeof value !== 'string') throw new RunwayError('Runway returned invalid upload fields.');
        form.append(key, value);
      }
      form.append('file', blob, filename);
      const response = await request(url, { method: 'POST', body: form }, signal,
        'Could not upload the media to Runway storage.', 180_000);
      await response.body?.cancel().catch(() => {});
      return runwayUri;
    },
    async submit(input: EditInput, signal: AbortSignal) {
      const result = await json('/v1/video_to_video', signal, { model: 'aleph2', ...input, outputFormat: 'mp4' });
      if (typeof result.id !== 'string' || !jobIdPattern.test(result.id)) throw new RunwayError('Runway did not return a valid task ID.');
      return { id: result.id, estimatedCredits: creditAmount(result.estimatedCost) };
    },
    async status(id: string, signal: AbortSignal): Promise<RunwayTask> {
      const task = await json('/v1/tasks/' + encodeURIComponent(id), signal);
      if (task.id !== id) throw new RunwayError('Runway returned a different task ID.');
      const chargedCredits = creditAmount(task.cost);
      switch (task.status) {
        case 'PENDING': case 'THROTTLED': return { status: 'queued', estimatedCredits: creditAmount(task.estimatedCost) };
        case 'RUNNING': return { status: 'processing', estimatedCredits: creditAmount(task.estimatedCost) };
        case 'CANCELED': case 'CANCELLED':
          return { status: 'canceled', chargedCredits, issue: 'Runway canceled this edit.' };
        case 'FAILED': {
          const code = typeof task.failureCode === 'string' ? task.failureCode : '';
          if (code.startsWith('SAFETY.') || code === 'INPUT_PREPROCESSING.SAFETY.TEXT') {
            return { status: 'moderated', chargedCredits, issue: 'Runway rejected the input or output during moderation.' };
          }
          return { status: 'failed', chargedCredits, issue: code === 'ASSET.INVALID'
            ? 'Runway could not use the source clip or a keyframe. Check the file format, size, and timestamps.'
            : 'Runway could not finish this edit. Check the task in Runway Dev.' };
        }
        case 'SUCCEEDED': {
          const downloadUrl = assetUrl(Array.isArray(task.output) ? task.output[0] : undefined);
          return { status: 'succeeded', chargedCredits, downloadUrl };
        }
        default: throw new RunwayError('Runway returned an unrecognized task status.');
      }
    },
    async download(url: string, signal: AbortSignal) {
      const response = await request(url, {}, signal, 'Could not download the edited video from Runway storage.', 180_000);
      if (!response.body) throw new RunwayError('Runway returned an empty video download.');
      return response.body;
    },
  };
}

export type Runway = ReturnType<typeof createRunway>;
