import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { http1Fetch } from '../src/server/http1-fetch.ts';
import { networkReason } from '../src/server/provider.ts';

async function serve(t: TestContext, handler: (request: IncomingMessage, body: Buffer, response: ServerResponse) => void) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    handler(request, Buffer.concat(chunks), response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  return 'http://127.0.0.1:' + (typeof address === 'object' && address ? address.port : 0);
}

test('sends JSON and multipart bodies over HTTP/1.1 and returns fetch-style responses', async t => {
  const seen: { method?: string; version: string; length?: string; type?: string; key?: string; body: Buffer }[] = [];
  const origin = await serve(t, (request, body, response) => {
    seen.push({ method: request.method, version: request.httpVersion, length: request.headers['content-length'], type: request.headers['content-type'], key: String(request.headers['idempotency-key']), body });
    if (request.url === '/empty') {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(202, { 'Content-Type': 'application/json', 'Set-Cookie': ['a=1', 'b=2'] }).end(JSON.stringify({ id: 'task_1' }));
  });

  const json = await http1Fetch(origin + '/v1/model', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'job-1' }, body: JSON.stringify({ mode: 'normal' }),
  });
  assert.equal(json.status, 202);
  assert.deepEqual(await json.json(), { id: 'task_1' });
  assert.equal(json.headers.get('set-cookie'), 'a=1, b=2');
  assert.deepEqual([seen[0].method, seen[0].version, seen[0].key, seen[0].length], ['POST', '1.1', 'job-1', String(seen[0].body.length)]);
  assert.deepEqual(JSON.parse(seen[0].body.toString()), { mode: 'normal' });

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' }), 'source.mp4');
  assert.equal((await http1Fetch(origin + '/v1/uploads', { method: 'POST', body: form })).status, 202);
  const received = await new Request('http://local/', { method: 'POST', headers: { 'Content-Type': seen[1].type! }, body: new Uint8Array(seen[1].body) }).formData();
  const file = received.get('file') as File;
  assert.deepEqual([file.name, file.type, [...new Uint8Array(await file.arrayBuffer())]], ['source.mp4', 'video/mp4', [1, 2, 3, 4]]);

  const empty = await http1Fetch(origin + '/empty');
  assert.deepEqual([empty.status, empty.body, seen[2].method], [204, null, 'GET']);
});

test('reports redirects, dropped connections and timeouts the way fetch does', async t => {
  const origin = await serve(t, (request, _body, response) => {
    if (request.url === '/moved') response.writeHead(302, { Location: 'https://elsewhere.test/' }).end();
    else if (request.url === '/drop') response.socket?.destroy();
    // /slow never answers.
  });
  await assert.rejects(http1Fetch(origin + '/moved', { redirect: 'error' }), (error: Error) => error instanceof TypeError && networkReason(error) === 'unexpected redirect');
  assert.equal((await http1Fetch(origin + '/moved', { redirect: 'manual' })).status, 302);
  await assert.rejects(http1Fetch(origin + '/drop', { method: 'POST', body: 'x' }), (error: Error) => error instanceof TypeError && /ECONNRESET|socket hang up/.test(networkReason(error)));
  await assert.rejects(http1Fetch(origin + '/slow', { signal: AbortSignal.timeout(50) }), (error: Error) => networkReason(error) === 'timed out');
  await assert.rejects(http1Fetch('ftp://example.test/'), TypeError);
});
