import { readFile } from 'node:fs/promises';
import { hotapiOrigin } from '../src/server/hotapi.ts';
import { fixture } from './provider-fixture.ts';

export { hotapiOrigin };
export const hotapiKey = 'hk_live_test-only';
export const minimaxPath = '/v1/minimax-h3-recast-spicy';
export const hotapiTaskId = 'task_fixture1';
/** What the fake charges, in credits: 1000 credits are $1. */
export const hotapiCredits = 600;
const resultUrl = 'https://cdn.hotapi.test/results/' + hotapiTaskId + '/0.mp4';

type Options = {
  submit?: (attempt: number, signal: AbortSignal) => Response | Promise<Response>;
  status?: (attempt: number) => Response | Promise<Response>;
};

export function hotapiTask(status: string, extra: Record<string, unknown> = {}) {
  return Response.json({
    id: hotapiTaskId, object: 'task', status, model: 'minimax-h3-recast-spicy',
    expires_at: Math.floor(Date.now() / 1000) + 7 * 24 * 3600, ...extra,
  });
}

export const hotapiSucceeded = () => hotapiTask('succeeded', { output: { assets: [{ type: 'video', url: resultUrl }] } });

/** A fake HotAPI gateway and CDN that records every call. */
export function hotapiFixture(options: Options = {}) {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  let uploads = 0;
  let submissions = 0;
  let polls = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body;
    calls.push({ url: url.href, method, headers, body });
    if (url.origin === hotapiOrigin && headers.get('authorization') !== 'Bearer ' + hotapiKey) {
      return Response.json({ error: { type: 'authentication_error', code: 'invalid_api_key', message: 'Bad key.', request_id: 'req_auth' } }, { status: 401 });
    }
    if (url.origin === hotapiOrigin && url.pathname === '/v1/uploads' && method === 'POST') {
      const file = body instanceof FormData ? body.get('file') : null;
      if (!(file instanceof Blob) || !file.size) {
        return Response.json({ error: { type: 'invalid_request_error', code: 'missing_field', message: 'file is required', request_id: 'req_up' } }, { status: 400 });
      }
      uploads += 1;
      return Response.json({ url: 'https://cdn.hotapi.test/uploads/org_test/' + uploads, expires_at: 1, content_type: file.type, size: file.size });
    }
    if (url.origin === hotapiOrigin && url.pathname === minimaxPath && method === 'POST') {
      submissions += 1;
      return options.submit?.(submissions, init!.signal!)
        ?? hotapiTask('queued', { estimated_credits_cost: hotapiCredits });
    }
    if (url.origin === hotapiOrigin && url.pathname === '/v1/tasks/' + hotapiTaskId) {
      polls += 1;
      return options.status?.(polls) ?? hotapiSucceeded();
    }
    if (url.href === resultUrl) {
      if (headers.has('authorization')) throw new Error('The API key was sent to the CDN.');
      return new Response(await readFile(fixture('vertical.mp4')), { headers: { 'Content-Type': 'video/mp4' } });
    }
    throw new Error('Unexpected HotAPI request: ' + url.pathname);
  };

  return { transport, calls };
}
