import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { promisify } from 'node:util';
import { findOnPath } from '../src/server/executables.ts';
import { summarize } from '../src/server/jobs.ts';
import { inspectVideo } from '../src/server/media.ts';
import { aspectLabel, estimateCost, limits, recastSourceIssue } from '../src/shared/recast.ts';
import { finished, fixture, genjutsuPath, modelPath, providerFixture, providerId, providerOrigin, simulatedClock, testCredential } from './provider-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';
import { uploadRef } from './upload-fixture.ts';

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
    current = studio.app;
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

let current: Awaited<ReturnType<typeof createApp>>['app'];

async function payload(source = 'vertical.mp4', reference?: Uint8Array, includeSecondReference = false) {
  const references = [await uploadRef(current, headers, reference ?? 'reference.png', 'reference.png')];
  if (includeSecondReference) references.push(await uploadRef(current, headers, 'reference.jpg', 'side.jpg'));
  return {
    headers,
    payload: { prompt: 'Swap the subject.', resolution: '480p', source: await uploadRef(current, headers, source), references },
  };
}

test('measures clip boundaries, AAC preroll, and display rotation', async () => {
  assert.deepEqual(await inspectVideo(fixture('vertical.mp4'), true), { seconds: 5, width: 480, height: 854 });
  assert.deepEqual(await inspectVideo(fixture('rotated.mp4'), true), { seconds: 4, width: 854, height: 480 });
  assert.equal((await inspectVideo(fixture('limit.mp4'), true)).seconds, 15);
  const short = { seconds: 2, width: 480, height: 854 };
  const long = { seconds: 16, width: 480, height: 854 };
  assert.match(recastSourceIssue('genjutsu-light', short)!, /accepts 4–15 second clips/);
  assert.match(recastSourceIssue('genjutsu', short)!, /accepts 4–30 second clips\. Shorten it in Trim\.$/);
  assert.match(recastSourceIssue('genjutsu-light', long)!, /Shorten it in Trim, or choose Genjutsu \(up to 30 s\)/);
  assert.equal(recastSourceIssue('genjutsu', long), undefined);
  assert.equal(recastSourceIssue('genjutsu', { seconds: 30, width: 640, height: 640 }), undefined);
  assert.match(recastSourceIssue('genjutsu', { seconds: 30.5, width: 640, height: 640 })!, /4–30 second/);
  assert.match(recastSourceIssue('genjutsu', { seconds: 5, width: 360, height: 640 })!, /409,600 pixels per frame.*360×640/);
  assert.equal(recastSourceIssue('genjutsu-light', { seconds: 5, width: 360, height: 640 }), undefined);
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
    method: 'PUT', url, ...await payload('vertical.mp4', Buffer.from('not an image')),
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: 'PUT', url, ...await payload('vertical.mp4', new Uint8Array(limits.referenceBytes + 1)),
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
  assert.equal(detail.model, 'genjutsu-light');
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

test('submits Genjutsu jobs to their own endpoint with its limits and rates', async t => {
  const upstream = providerFixture();
  const { studio: { app, worker, store }, root } = await setup(t, upstream.transport);
  const ffmpeg = await findOnPath('ffmpeg');
  if (!ffmpeg) throw new Error('This test needs ffmpeg on the PATH.');
  // A 360×640 clip, below Genjutsu's minimum frame size, and a 20 s clip, too long for Genjutsu Light.
  const small = join(root, 'small.mp4');
  const twenty = join(root, 'twenty.mp4');
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-i', fixture('vertical.mp4'), '-vf', 'scale=360:640', '-c:v', 'libx264', '-c:a', 'copy', small]);
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-stream_loop', '3', '-i', fixture('vertical.mp4'), '-c', 'copy', twenty]);
  const submit = async (source: string, model?: unknown) => {
    const form = await payload();
    if (source !== 'vertical.mp4') form.payload.source = await uploadRef(app, headers, await readFile(source), 'clip.mp4');
    const id = randomUUID();
    const response = await app.inject({ method: 'PUT', url: '/api/jobs/' + id, ...form, payload: { ...form.payload, model } });
    return { id, response };
  };

  const tooLong = await submit(twenty, 'genjutsu-light');
  assert.equal(tooLong.response.statusCode, 400);
  assert.match(tooLong.response.json().error, /choose Genjutsu/);
  const tooSmall = await submit(small, 'genjutsu');
  assert.equal(tooSmall.response.statusCode, 400);
  assert.match(tooSmall.response.json().error, /409,600 pixels/);
  const unknown = await submit('vertical.mp4', 'genjutsu-pro');
  assert.equal(unknown.response.statusCode, 400);
  assert.match(unknown.response.json().error, /supported model/);
  assert.deepEqual(store.list(), []);

  const { id, response } = await submit(twenty, 'genjutsu');
  assert.equal(response.statusCode, 202, response.body);
  await worker?.kick();
  const detail = (await app.inject({ url: '/api/jobs/' + id, headers })).json();
  assert.equal(detail.status, 'ready');
  assert.equal(detail.model, 'genjutsu');
  assert.equal(detail.estimate, estimateCost(detail.sourceInfo.seconds, 1540));
  assert.ok(detail.sourceInfo.seconds > 19.9 && detail.sourceInfo.seconds < 20.2, String(detail.sourceInfo.seconds));
  const submissions = upstream.calls.filter(call => call.url.startsWith(providerOrigin + '/higgsfield/'));
  assert.deepEqual(submissions.map(call => call.url), [providerOrigin + genjutsuPath]);
  assert.deepEqual(Object.keys(submissions[0].body as object).sort(), ['image_urls', 'prompt', 'resolution', 'video_url']);
  assert.equal((await app.inject({ url: '/api/config', headers })).json().models.genjutsu.rates['1080p'], 8346);

  // Jobs saved before models could be chosen have no model and were Genjutsu Light jobs.
  const { model: _model, ...older } = store.get(id)!;
  assert.equal(summarize(older).model, 'genjutsu-light');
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
