import { readFile } from 'node:fs/promises';
import { fixture } from './provider-fixture.ts';

export const runwayKey = 'test-runway-key';
export const runwayOrigin = 'https://api.dev.runwayml.com';
export const runwayTaskId = '9ddd1973-d19b-4777-a5f6-cd0d5b068706';
export const runwaySubmit = runwayOrigin + '/v1/video_to_video';
export const runwayTaskUrl = runwayOrigin + '/v1/tasks/' + runwayTaskId;

export function runwayResult(token = '1', chargedCredits = 140) {
  return Response.json({
    id: runwayTaskId, status: 'SUCCEEDED', cost: { credits: chargedCredits },
    output: ['https://runway-cdn.example.test/result.mp4?signature=' + token],
  });
}

type Hook = (attempt: number, signal: AbortSignal) => Response | Promise<Response> | undefined;

export function runwayFixture(options: { upload?: Hook; submit?: Hook; status?: Hook; download?: Hook } = {}) {
  const calls: { url: string; method: string; headers: Headers; body: unknown; redirect?: RequestRedirect }[] = [];
  let slots = 0;
  let uploads = 0;
  let submissions = 0;
  let polls = 0;
  let downloads = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const signal = init!.signal!;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body;
    calls.push({ url: url.href, method, body, headers: new Headers(init?.headers), redirect: init?.redirect });
    if (url.href === runwayOrigin + '/v1/uploads') {
      const number = ++slots;
      return Response.json({
        uploadUrl: 'https://runway-storage.example.test/slot/' + number,
        fields: { key: 'upload-' + number, policy: 'signed-policy' }, runwayUri: 'runway://asset/' + number,
      });
    }
    if (url.hostname === 'runway-storage.example.test') return options.upload?.(++uploads, signal) ?? new Response(null, { status: 204 });
    if (url.href === runwaySubmit) return options.submit?.(++submissions, signal)
      ?? Response.json({ id: runwayTaskId, estimatedCost: { credits: 140 } });
    if (url.href === runwayTaskUrl) {
      const attempt = ++polls;
      return options.status?.(attempt, signal) ?? runwayResult(String(attempt));
    }
    if (url.hostname === 'runway-cdn.example.test') {
      return options.download?.(++downloads, signal) ?? new Response(await readFile(fixture('vertical.mp4')), {
        headers: { 'Content-Type': 'video/mp4' },
      });
    }
    throw new Error('Unexpected Runway request: ' + url.pathname);
  };
  return { calls, transport };
}
