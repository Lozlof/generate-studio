import { readFile } from 'node:fs/promises';
import { fixture } from './provider-fixture.ts';

export const bflKey = 'fixture-bfl-key';
export const bflId = 'bfl-test-request';
export const bflSubmit = 'https://api.bfl.ai/v1/flux-3-image';
export const bflPoll = 'https://api.us1.bfl.ai/v1/get_result?id=' + bflId;
export const bflSample = 'https://delivery.us1.bfl.ai/output.png?signature=fixture';

type Options = {
  submit?: (signal: AbortSignal) => Promise<Response> | Response;
  poll?: (signal: AbortSignal, count: number) => Promise<Response> | Response;
  sample?: (count: number) => Promise<Response> | Response;
};

export function bflState(status: string, code = 200) {
  return Response.json({
    id: bflId, status,
    ...(status === 'Ready' ? { result: { sample: bflSample }, cost: 4.8 } : {}),
  }, { status: code });
}

export function bflFixture(options: Options = {}) {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  let polls = 0;
  let downloads = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({
      url, method, headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
    });
    if (url === bflSubmit && method === 'POST') {
      return options.submit?.(init!.signal!) ?? Response.json({ id: bflId, polling_url: bflPoll, cost: 4.8 });
    }
    if (url === bflPoll && method === 'GET') {
      return options.poll?.(init!.signal!, ++polls) ?? bflState('Ready');
    }
    if (url === bflSample && method === 'GET') {
      return options.sample?.(++downloads) ?? new Response(await readFile(fixture('flux-reference.png')), {
        headers: { 'Content-Type': 'image/png' },
      });
    }
    throw new Error('Unexpected BFL request');
  };
  return { transport, calls };
}
