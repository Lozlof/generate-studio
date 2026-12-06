import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

const agents = {
  'http:': new http.Agent({ keepAlive: true }),
  'https:': new https.Agent({ keepAlive: true }),
};

/** fetch() rejects network failures with a TypeError whose cause is the socket error. */
const failed = (cause: unknown) => new TypeError('fetch failed', { cause });

/**
 * The part of fetch() the providers use, sent over HTTP/1.1 with node:https.
 *
 * Node's fetch negotiates HTTP/2 where the server offers it, and sends every request to that origin over one
 * connection. Against HotAPI's Cloudflare front, a large upload on that connection can end with a TLS
 * "bad record MAC" alert, after which Node keeps handing out the dead session (ERR_HTTP2_INVALID_SESSION)
 * until the process restarts. Over HTTP/1.1 a failed socket is discarded and the next request opens a new one.
 *
 * The request body is buffered, which suits uploads of tens of megabytes. Redirects are not followed.
 */
export const http1Fetch: typeof fetch = async (input, init) => {
  // Request encodes the body, including FormData as multipart with its boundary, exactly as fetch would.
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw failed(new Error('Unsupported protocol ' + url.protocol));
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  const headers: Record<string, string> = Object.fromEntries(request.headers);
  if (body) headers['content-length'] = String(body.length);
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();

  return new Promise<Response>((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const outgoing = client.request(url, { method: request.method, headers, agent: agents[url.protocol as keyof typeof agents], signal }, incoming => {
      const status = incoming.statusCode ?? 0;
      if (status >= 300 && status < 400 && incoming.headers.location && request.redirect !== 'manual') {
        incoming.resume();
        reject(failed(new Error('unexpected redirect')));
        return;
      }
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) responseHeaders.append(name, item);
      }
      const empty = request.method === 'HEAD' || status === 204 || status === 205 || status === 304;
      if (empty) incoming.resume();
      resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers: responseHeaders }));
    });
    outgoing.on('error', error => reject(signal?.aborted ? signal.reason : failed(error)));
    outgoing.end(body);
  });
};
