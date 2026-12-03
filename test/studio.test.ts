import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { inspectVideo } from '../src/server/media.ts';
import { aspectLabel, estimateCost, limits } from '../src/shared/recast.ts';
import { finished, fixture, modelPath, providerFixture, providerId, providerOrigin, simulatedClock, testCredential } from './provider-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const headers: Record<string, string> = { host: new URL(origin).host, origin };

async function setup(t: TestContext, transport?: typeof fetch) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-test-'));
  let studio: Awaited<ReturnType<typeof createApp>> | undefined;
  const start = async (next: typeof fetch | null = transport ?? null) => {
    studio = await createApp({
      password: testPassword, dataDirectory: root, origin, transport: next ?? undefined,
      credential: next ? testCredential : undefined, timing: simulatedClock(),
    });
    headers.cookie = await signIn(studio.app, headers);
    return studio;
  };
  const close = async () => {
    await studio?.app.close();
    studio = undefined;
  };
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, studio: await start(), start, close };
}

async function payload(source = 'vertical.mp4', reference?: Blob, includeSecondReference = false) {
  const form = new FormData();
  form.append('prompt', 'Swap the subject.');
  form.append('resolution', '480p');
  form.append('source', new Blob([await readFile(fixture(source))], { type: 'video/mp4' }), source);
  form.append('references', reference ?? new Blob([await readFile(fixture('reference.png'))], { type: 'image/png' }), 'reference.png');
  if (includeSecondReference) {
    form.append('references', new Blob([await readFile(fixture('reference.jpg'))], { type: 'image/jpeg' }), 'side.jpg');
  }
  const response = new Response(form);
  return {
    headers: { ...headers, 'content-type': response.headers.get('content-type')! },
    payload: Buffer.from(await response.arrayBuffer()),
  };
}

test('measures clip boundaries, AAC preroll, and display rotation', async () => {
  assert.deepEqual(await inspectVideo(fixture('vertical.mp4'), true), { seconds: 5, width: 480, height: 854 });
  assert.deepEqual(await inspectVideo(fixture('rotated.mp4'), true), { seconds: 4, width: 854, height: 480 });
  assert.equal((await inspectVideo(fixture('limit.mp4'), true)).seconds, 15);
  await assert.rejects(inspectVideo(fixture('short.mp4'), true), /4 to 15 seconds/);
  await assert.rejects(inspectVideo(fixture('long.mp4'), true), /4 to 15 seconds/);
  assert.equal(aspectLabel({ seconds: 5, width: 480, height: 854 }), '9:16');
  assert.equal(estimateCost(5.2, 739), 4434);
});

test('validates media and origin before creating a job and ignores missing credentials for history', async t => {
  const mock = providerFixture();
  const { studio: { app, store }, root, close, start } = await setup(t, mock.transport);
  const id = randomUUID();
  const url = '/api/jobs/' + id;
  const valid = await payload();
  assert.equal((await app.inject({ method: 'PUT', url, ...valid, headers: { ...valid.headers, origin: 'https://outside.example' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: 'outside.example' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PUT', url, ...await payload('short.mp4') })).statusCode, 400);
  const lowFps = await app.inject({ method: 'PUT', url, ...await payload('low-fps.mp4') });
  assert.equal(lowFps.statusCode, 400);
  assert.match(lowFps.json().error, /at least 16 FPS/);
  assert.equal((await app.inject({
    method: 'PUT', url, ...await payload('vertical.mp4', new Blob(['not an image'], { type: 'image/png' })),
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: 'PUT', url, ...await payload('vertical.mp4', new Blob([new Uint8Array(limits.referenceBytes + 1)], { type: 'image/png' })),
  })).statusCode, 413);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(await readdir(join(root, 'staging')), []);
  assert.deepEqual(mock.calls, []);

  await close();
  const local = await start(null);
  assert.equal((await local.app.inject({ url: '/api/config', headers })).json().configured, false);
  assert.deepEqual((await local.app.inject({ url: '/api/jobs', headers })).json(), []);
  assert.equal((await local.app.inject({ method: 'PUT', url, ...valid })).statusCode, 503);
});

test('preserves payload and idempotency after a lost receipt and a broken download', async t => {
  const upstream = providerFixture({
    submit(attempt) {
      if (attempt === 1) throw new Error('Disconnected after submitting');
      return Response.json({ status: 'queued', request_id: providerId });
    },
    status(attempt) {
      if (attempt === 1) return new Response(null, { status: 503 });
      if (attempt === 2) return Response.json({ status: 'in_progress', request_id: providerId });
      return finished();
    },
    async download(attempt) {
      if (attempt > 1) return new Response(await readFile(fixture('vertical.mp4')));
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('Download interrupted')); } }));
    },
  });
  const { studio: { app, worker, store }, root } = await setup(t, upstream.transport);
  const id = randomUUID();
  const url = '/api/jobs/' + id;
  const form = await payload('vertical.mp4', undefined, true);
  assert.equal((await app.inject({ method: 'PUT', url, ...form })).statusCode, 202);
  assert.equal((await app.inject({ method: 'PUT', url, ...form })).statusCode, 202);
  await worker?.kick();
  const detail = (await app.inject({ url, headers })).json();
  assert.equal(detail.status, 'ready');
  assert.equal(detail.requestId, providerId);
  assert.equal(detail.estimate, 3695);
  assert.equal(detail.output.info.width, 480);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(id)?.submitBody, undefined);
  assert.equal(await stat(join(root, 'jobs', id, 'result.part')).catch(() => undefined), undefined);
  assert.deepEqual([...upstream.intents], [id]);

  const uploads = upstream.calls.filter(call => call.method === 'PUT');
  assert.deepEqual(uploads.map(call => call.headers.get('content-type')), ['video/mp4', 'image/png', 'image/jpeg']);
  for (const call of uploads) {
    assert.equal(call.headers.get('authorization'), null);
    assert.equal(call.headers.get('x-amz-tagging'), 'retention=temporary');
    assert.ok((call.body as Blob).size > 0);
  }
  const submissions = upstream.calls.filter(call => call.url === providerOrigin + modelPath);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[0].body, {
    video_url: 'https://cdn.example.test/input-1',
    image_urls: ['https://cdn.example.test/input-2', 'https://cdn.example.test/input-3'],
    prompt: 'Swap the subject.',
    resolution: '480p',
  });
  assert.deepEqual(submissions[1].body, submissions[0].body);
  assert.equal(submissions[0].headers.get('authorization'), 'Key ' + testCredential);
  assert.equal(submissions[1].headers.get('idempotency-key'), id);
  assert.equal(JSON.stringify(detail).includes('example.test'), false);
  assert.equal(JSON.stringify(detail).includes(testCredential), false);

  const range = await app.inject({ url: detail.output.url, headers: { ...headers, range: 'bytes=0-15' } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.length, 16);
  const download = await app.inject({ url: detail.output.downloadUrl, headers });
  assert.equal(download.statusCode, 200);
  assert.match(download.headers['content-disposition'] as string, /^attachment/);
  assert.deepEqual(download.rawPayload, await readFile(fixture('vertical.mp4')));
});

test('replays the persisted submission after a restart before the receipt', async t => {
  let submitting!: () => void;
  const waiting = new Promise<void>(resolve => { submitting = resolve; });
  const first = providerFixture({
    submit(_attempt, signal) {
      submitting();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const { studio, close, start } = await setup(t, first.transport);
  const id = randomUUID();
  const url = '/api/jobs/' + id;
  assert.equal((await studio.app.inject({ method: 'PUT', url, ...await payload() })).statusCode, 202);
  await waiting;
  assert.equal(studio.store.get(id)?.status, 'submitting');
  await close();

  const second = providerFixture();
  const reopened = await start(second.transport);
  await reopened.recover();
  await reopened.worker?.kick();
  assert.equal(reopened.store.get(id)?.status, 'ready');
  const original = first.calls.find(call => call.url.endsWith(modelPath));
  const replay = second.calls[0];
  assert.equal(replay.url, original?.url);
  assert.equal(replay.headers.get('idempotency-key'), original?.headers.get('idempotency-key'));
  assert.deepEqual(replay.body, original?.body);
  assert.equal(second.calls.some(call => call.method === 'PUT'), false);
});

test('restarts after acknowledgement and checks the same request ID', async t => {
  let polling!: () => void;
  const waiting = new Promise<void>(resolve => { polling = resolve; });
  const first = providerFixture({
    status(_attempt, signal) {
      polling();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const { studio, close, start } = await setup(t, first.transport);
  const id = randomUUID();
  const url = '/api/jobs/' + id;
  assert.equal((await studio.app.inject({ method: 'PUT', url, ...await payload() })).statusCode, 202);
  await waiting;
  assert.equal(studio.store.get(id)?.requestId, providerId);
  await close();

  const second = providerFixture();
  const reopened = await start(second.transport);
  await reopened.recover();
  await reopened.worker?.kick();
  assert.equal(reopened.store.get(id)?.status, 'ready');
  assert.equal(second.intents.size, 0);
  assert.ok(second.calls[0].url.endsWith('/' + providerId + '/status'));
});

test('resumes a paused request and reports an expired output without resubmitting', async t => {
  const expired = new Date(Date.now() - 60_000).toISOString();
  const upstream = providerFixture({
    status(attempt) { return attempt === 1 ? new Response(null, { status: 401 }) : finished(expired); },
  });
  const { studio: { app, store, worker } } = await setup(t, upstream.transport);
  const id = randomUUID();
  const url = '/api/jobs/' + id;
  assert.equal((await app.inject({ method: 'PUT', url, ...await payload() })).statusCode, 202);
  await worker?.kick();
  assert.equal(store.get(id)?.status, 'paused');
  assert.match(store.get(id)?.issue ?? '', /API credential/);
  assert.equal((await app.inject({ method: 'POST', url: url + '/resume', headers })).statusCode, 202);
  await worker?.kick();
  assert.equal(store.get(id)?.status, 'failed');
  assert.match(store.get(id)?.issue ?? '', /expired/);
  assert.equal(upstream.intents.size, 1);
  assert.equal(upstream.calls.some(call => call.url.endsWith('result.mp4')), false);
});
