import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const fixture = (name: string) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));
export const testCredential = 'test-key:test-secret';
export const providerId = 'fa449a0b-0ad5-4b5b-9aa9-c8186d6a507d';
export const providerOrigin = 'https://api.higgsfield.ai';
export const modelPath = '/higgsfield/genjutsu-light/object-swap/v1.0';
export const genjutsuPath = '/higgsfield/genjutsu/object-swap/v1.0';
export const seedancePath = '/bytedance/seedance-2.5/video-edit';
export const finalizePath = '/bytedance/seedance-2.5/finalize-draft';
const submitPaths = new Set([modelPath, genjutsuPath, seedancePath, finalizePath]);

type Options = {
  submit?: (attempt: number, signal: AbortSignal) => Response | Promise<Response>;
  status?: (attempt: number, signal: AbortSignal) => Response | Promise<Response>;
  download?: (attempt: number) => Response | Promise<Response>;
};

export function finished(expiresAt?: string) {
  return Response.json({
    status: 'completed', request_id: providerId,
    video: { url: 'https://cdn.example.test/result.mp4' }, expires_at: expiresAt,
  });
}

export function providerFixture(options: Options = {}) {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const intents = new Set<string>();
  let assignedUploads = 0;
  let submissions = 0;
  let polls = 0;
  let downloads = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body;
    calls.push({ url: url.href, method, headers, body });
    if (url.origin === providerOrigin && url.pathname === '/files/generate-upload-url') {
      assignedUploads += 1;
      const contentType = (body as { content_type: string }).content_type;
      return Response.json({
        public_url: 'https://cdn.example.test/input-' + assignedUploads,
        upload_url: 'https://storage.example.test/upload/' + assignedUploads + '?signature=fixture',
        upload_headers: { 'Content-Type': contentType, 'x-amz-tagging': 'retention=temporary' },
      });
    }
    if (url.hostname === 'storage.example.test' && method === 'PUT') return new Response(null, { status: 204 });
    if (url.origin === providerOrigin && submitPaths.has(url.pathname)) {
      submissions += 1;
      intents.add(headers.get('idempotency-key') ?? 'missing');
      return options.submit?.(submissions, init!.signal!) ?? Response.json({ status: 'queued', request_id: providerId });
    }
    if (url.origin === providerOrigin && url.pathname === '/requests/' + providerId + '/status') {
      polls += 1;
      return options.status?.(polls, init!.signal!) ?? finished();
    }
    if (url.hostname === 'cdn.example.test' && url.pathname === '/result.mp4') {
      downloads += 1;
      return options.download?.(downloads) ?? new Response(await readFile(fixture('vertical.mp4')), {
        headers: { 'Content-Type': 'video/mp4' },
      });
    }
    throw new Error('Unexpected upstream request: ' + url.pathname);
  };

  return { transport, calls, intents };
}

export function simulatedClock() {
  let time = Date.now();
  return {
    now: () => time,
    wait: async (ms: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      time += ms;
    },
  };
}
