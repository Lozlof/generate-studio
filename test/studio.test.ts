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
import { aspectLabel, estimateCost, estimateFor, limits, recastSourceIssue } from '../src/shared/recast.ts';
import { hotapiCredits, hotapiFixture, hotapiKey, hotapiOrigin, hotapiSucceeded, hotapiTask, hotapiTaskId, minimaxPath } from './hotapi-fixture.ts';
import { finalizePath, finished, fixture, genjutsuPath, modelPath, providerFixture, seedancePath, providerId, providerOrigin, simulatedClock, testCredential } from './provider-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';
import { uploadRef } from './upload-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const headers: Record<string, string> = { host: new URL(origin).host, origin };

type Extra = Partial<Pick<Parameters<typeof createApp>[0], 'ffmpeg' | 'hotapiCredential' | 'hotapiTransport'>>;

async function setup(t: TestContext, transport?: typeof fetch, extra: Extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-test-'));
  let studio: Awaited<ReturnType<typeof createApp>> | undefined;
  const start = async (next: typeof fetch | null = transport ?? null, more: Extra = {}) => {
    studio = await createApp({
      password: testPassword, dataDirectory: root, origin, transport: next ?? undefined,
      credential: next ? testCredential : undefined, timing: simulatedClock(), ...extra, ...more,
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

test('runs Seedance edits with audio choices, refuses what it cannot take, and finalizes drafts at 1080p', async t => {
  const ffmpeg = await findOnPath('ffmpeg');
  if (!ffmpeg) throw new Error('This test needs ffmpeg on the PATH.');
  const upstream = providerFixture();
  const { studio: { app, worker, store }, root } = await setup(t, upstream.transport, { ffmpeg });
  // A source with an AAC tone; the fake Higgsfield returns the silent vertical.mp4 as every result.
  const toned = join(root, 'toned.mp4');
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-i', fixture('vertical.mp4'), '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-shortest', toned]);
  const streams = async (path: string) => (await promisify(execFile)(ffmpeg.replace(/ffmpeg$/, 'ffprobe'),
    ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path])).stdout.trim().split('\n');
  const send = async (fields: Record<string, unknown>, source: string = toned, id = randomUUID()) => {
    const form = await payload();
    form.payload.source = await uploadRef(app, headers, await readFile(source), 'clip.mp4');
    const response = await app.inject({ method: 'PUT', url: '/api/jobs/' + id, ...form, payload: { ...form.payload, model: 'seedance', ...fields } });
    return { id, response };
  };
  const run = async (fields: Record<string, unknown>) => {
    const { id, response } = await send(fields);
    assert.equal(response.statusCode, 202, response.body);
    await worker?.kick();
    return (await app.inject({ url: '/api/jobs/' + id, headers })).json();
  };
  const refused = async (fields: Record<string, unknown>, issue: RegExp, source?: string) => {
    const { response } = await send(fields, source);
    assert.equal(response.statusCode, 400, response.body);
    assert.match(response.json().error, issue);
  };
  const bodies = () => upstream.calls.filter(call => call.url.startsWith(providerOrigin + '/bytedance/'));

  await refused({ prompt: '  ' }, /Seedance 2\.5 needs a prompt, such as "Replace the person/);
  await refused({ audio: 'loud' }, /supported audio option/);
  await refused({ draft: 'yes' }, /Draft must be on or off/);
  await refused({ model: 'genjutsu', audio: 'silent' }, /Genjutsu has no audio or draft settings/);
  await refused({}, /Seedance 2\.5 needs at least 24 FPS/, fixture('low-fps.mp4'));
  assert.deepEqual(store.list(), []);

  // Keep source audio: Seedance makes no sound, and ffmpeg puts the source's track on the result.
  const kept = await run({ resolution: '720p' });
  assert.equal(kept.status, 'ready', kept.issue);
  assert.deepEqual([kept.model, kept.audio, kept.draft], ['seedance', 'source', undefined]);
  assert.equal(kept.estimate, estimateCost(5, 3264));
  assert.equal(kept.output.codec, 'avc');
  assert.deepEqual((await streams(join(root, 'jobs', kept.id, 'result.mp4'))).sort(), ['audio', 'video']);
  assert.deepEqual(await readdir(join(root, 'jobs', kept.id)).then(names => names.filter(name => name.includes('part'))), []);
  assert.equal(bodies()[0].url, providerOrigin + seedancePath);
  assert.deepEqual(bodies()[0].body, {
    video_url: 'https://cdn.example.test/input-1', image_urls: ['https://cdn.example.test/input-2'],
    prompt: 'Swap the subject.', resolution: '720p', generate_audio: false,
  });

  const silent = await run({ audio: 'silent', resolution: '1080p' });
  assert.deepEqual(await streams(join(root, 'jobs', silent.id, 'result.mp4')), ['video']);
  assert.equal((bodies().at(-1)!.body as { generate_audio: boolean }).generate_audio, false);
  const generated = await run({ audio: 'generate' });
  assert.equal((bodies().at(-1)!.body as { generate_audio: boolean }).generate_audio, true);
  assert.equal(generated.audio, 'generate');

  // A draft is made at 480p whatever was selected, then finalized as a new 1080p job without uploading again.
  const draft = await run({ draft: true, resolution: '1080p' });
  assert.deepEqual([draft.status, draft.draft, draft.resolution], ['ready', true, '480p']);
  assert.equal(draft.estimate, estimateCost(5, 1387));
  assert.equal((bodies().at(-1)!.body as { draft?: boolean }).draft, true);
  const uploadsBefore = upstream.calls.filter(call => call.method === 'PUT').length;

  const notDraft = await app.inject({ method: 'POST', url: '/api/jobs/' + silent.id + '/finalize', headers, payload: { id: randomUUID() } });
  assert.equal(notDraft.statusCode, 409);
  const finalId = randomUUID();
  const finalize = () => app.inject({ method: 'POST', url: '/api/jobs/' + draft.id + '/finalize', headers, payload: { id: finalId } });
  const created = await finalize();
  assert.equal(created.statusCode, 202, created.body);
  assert.deepEqual((await finalize()).json().id, finalId);
  await worker?.kick();
  const final = (await app.inject({ url: '/api/jobs/' + finalId, headers })).json();
  assert.equal(final.status, 'ready', final.issue);
  assert.deepEqual([final.model, final.resolution, final.audio, final.draftOf], ['seedance', '1080p', 'source', draft.id]);
  assert.equal(final.estimate, estimateCost(5, 7858));
  assert.deepEqual(bodies().at(-1)!.url, providerOrigin + finalizePath);
  assert.deepEqual(bodies().at(-1)!.body, { draft_id: providerId, resolution: '1080p' });
  assert.equal(upstream.calls.filter(call => call.method === 'PUT').length, uploadsBefore);
  assert.deepEqual((await streams(join(root, 'jobs', finalId, 'result.mp4'))).sort(), ['audio', 'video']);
  const linked = await stat(join(root, 'jobs', finalId, 'source.mp4'));
  assert.equal(linked.ino, (await stat(join(root, 'jobs', draft.id, 'source.mp4'))).ino);
  assert.equal((await app.inject({ url: '/api/jobs/' + draft.id, headers })).json().finalizedAs, finalId);
  const again = await app.inject({ method: 'POST', url: '/api/jobs/' + draft.id + '/finalize', headers, payload: { id: randomUUID() } });
  assert.equal(again.statusCode, 409);
  assert.match(again.json().error, /already been finalized/);
  // The final reuses the draft's uploads, so Content gains no second copy of the source.
  assert.equal(store.content.list().filter(item => item.kind === 'uploads' && item.contentType === 'video/mp4').length, 4);

  // Drafts older than seven days are refused.
  const old = await run({ draft: true });
  store.update(store.get(old.id)!, 'ready', { createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() });
  const expired = await app.inject({ method: 'POST', url: '/api/jobs/' + old.id + '/finalize', headers, payload: { id: randomUUID() } });
  assert.equal(expired.statusCode, 409);
  assert.match(expired.json().error, /seven days/);
});

test('replays an interrupted 1080p finalization with the same body and key after a restart', async t => {
  let submitting!: () => void;
  const waiting = new Promise<void>(resolve => { submitting = resolve; });
  const first = providerFixture({
    submit(attempt, signal) {
      if (attempt === 1) return Response.json({ status: 'queued', request_id: providerId });
      submitting();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const { studio, close, start } = await setup(t, first.transport);
  const draftId = randomUUID();
  const form = await payload();
  const created = await studio.app.inject({
    method: 'PUT', url: '/api/jobs/' + draftId, ...form, payload: { ...form.payload, model: 'seedance', audio: 'silent', draft: true },
  });
  assert.equal(created.statusCode, 202, created.body);
  await studio.worker?.kick();
  assert.equal(studio.store.get(draftId)?.status, 'ready');
  const finalId = randomUUID();
  assert.equal((await studio.app.inject({ method: 'POST', url: '/api/jobs/' + draftId + '/finalize', headers, payload: { id: finalId } })).statusCode, 202);
  await waiting;
  await close();

  const second = providerFixture();
  const reopened = await start(second.transport);
  await reopened.recover();
  await reopened.worker?.kick();
  assert.equal(reopened.store.get(finalId)?.status, 'ready');
  const original = first.calls.filter(call => call.url.endsWith(finalizePath));
  assert.equal(second.calls[0].url, providerOrigin + finalizePath);
  assert.deepEqual(second.calls[0].body, original[0].body);
  assert.equal(second.calls[0].headers.get('idempotency-key'), finalId);
  assert.equal(second.calls.some(call => call.method === 'PUT'), false);
});

test('refuses Keep source audio without ffmpeg', async t => {
  const { studio: { app } } = await setup(t, providerFixture().transport);
  const form = await payload();
  const response = await app.inject({ method: 'PUT', url: '/api/jobs/' + randomUUID(), ...form, payload: { ...form.payload, model: 'seedance' } });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /Install ffmpeg/);
  assert.equal((await app.inject({ url: '/api/config', headers })).json().ffmpeg, false);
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

test('runs MiniMax H3 Recast through HotAPI and refuses what it cannot take', async t => {
  // Each reply can be swapped mid-test; the default is a queued task that succeeds on the first check.
  let submitReply: ((attempt: number) => Response) | undefined;
  let statusReply: (() => Response) | undefined;
  const upstream = hotapiFixture({ submit: attempt => submitReply?.(attempt) ?? hotapiTask('queued', { estimated_credits_cost: hotapiCredits }), status: () => statusReply?.() ?? hotapiSucceeded() });
  const { studio: { app, worker, store }, root } = await setup(t, undefined, { hotapiCredential: hotapiKey, hotapiTransport: upstream.transport });
  const send = async (fields: Record<string, unknown>, options: { source?: string | Uint8Array; references?: number; id?: string } = {}) => {
    const references = [];
    for (let index = 0; index < (options.references ?? 1); index += 1) references.push(await uploadRef(app, headers, 'reference.png', 'person-' + (index + 1) + '.png'));
    const source = await uploadRef(app, headers, options.source ?? 'vertical.mp4', 'clip.mp4');
    const id = options.id ?? randomUUID();
    const response = await app.inject({
      method: 'PUT', url: '/api/jobs/' + id, headers, payload: { model: 'minimax', source, references, ...fields },
    });
    return { id, response };
  };
  const refused = async (fields: Record<string, unknown>, issue: RegExp, options: Parameters<typeof send>[1] = {}, status = 400) => {
    const { response } = await send(fields, options);
    assert.equal(response.statusCode, status, response.body);
    assert.match(response.json().error, issue);
  };
  const run = async (fields: Record<string, unknown>, options: Parameters<typeof send>[1] = {}) => {
    const { id, response } = await send(fields, options);
    assert.equal(response.statusCode, 202, response.body);
    await worker?.kick();
    return (await app.inject({ url: '/api/jobs/' + id, headers })).json();
  };
  const submissions = () => upstream.calls.filter(call => call.url === hotapiOrigin + minimaxPath);

  const config = (await app.inject({ url: '/api/config', headers })).json();
  assert.deepEqual([config.configured, config.providers], [true, { higgsfield: false, hotapi: true }]);
  await refused({ model: 'genjutsu', resolution: '480p' }, /Set HF_KEY on the server/, {}, 503);
  await refused({ resolution: '480p' }, /sets its output size by mode/);
  await refused({ mode: 'turbo' }, /Select Normal or Planner/);
  await refused({}, /takes 1–3 character images/, { references: 4 });
  await refused({ prompt: 'Replace <Character1> with image 1.' }, /name each one in the prompt, in order: <Character1>, <Character2>/, { references: 2 });
  await refused({}, /MiniMax H3 Recast accepts 5–16 second clips/, { source: 'rotated.mp4' });
  const ffmpeg = await findOnPath('ffmpeg');
  if (ffmpeg) {
    // A 6 s clip of noise at a high bitrate is over HotAPI's 25 MB limit.
    const large = join(root, 'large.mp4');
    await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24,noise=alls=100:allf=t', '-t', '6',
      '-c:v', 'libx264', '-b:v', '45M', '-maxrate', '45M', '-bufsize', '90M', '-pix_fmt', 'yuv420p', large]);
    await refused({}, /accepts videos up to 25 MB/, { source: await readFile(large) }, 413);
  }
  assert.deepEqual(store.list(), []);
  assert.equal(upstream.calls.length, 0);

  // Planner with two people: the body carries the tagged prompt and no resolution, and HotAPI's charge is kept.
  const prompt = 'Replace <Character1> with image 1 and <Character2> with image 2.';
  const planner = await run({ mode: 'planner', prompt }, { references: 2 });
  assert.equal(planner.status, 'ready', planner.issue);
  assert.deepEqual([planner.model, planner.mode, planner.resolution], ['minimax', 'planner', '720p']);
  assert.equal(planner.estimate, estimateFor('minimax', 5, { resolution: '720p', mode: 'planner' }));
  assert.equal(planner.estimate, 5000);
  assert.equal(planner.charged, hotapiCredits * 10);
  assert.equal(planner.requestId, hotapiTaskId);
  const uploads = upstream.calls.filter(call => call.url === hotapiOrigin + '/v1/uploads');
  assert.equal(uploads.length, 3);
  assert.equal(((uploads[0].body as FormData).get('file') as Blob).type, 'video/mp4');
  assert.equal(submissions()[0].headers.get('authorization'), 'Bearer ' + hotapiKey);
  assert.equal(submissions()[0].headers.get('idempotency-key'), planner.id);
  assert.deepEqual(submissions()[0].body, {
    video_url: 'https://cdn.hotapi.test/uploads/org_test/1',
    reference_image_urls: ['https://cdn.hotapi.test/uploads/org_test/2', 'https://cdn.hotapi.test/uploads/org_test/3'],
    mode: 'planner', prompt,
  });
  assert.ok((await stat(join(root, 'jobs', planner.id, 'result.mp4'))).size > 0);
  assert.equal(store.content.list().filter(item => item.kind === 'artifacts').length, 1);

  // Normal with one person and no prompt: the prompt is left out, and a short clip bills HotAPI's five-second minimum.
  const normal = await run({ prompt: '  ' });
  assert.deepEqual([normal.status, normal.mode, normal.resolution], ['ready', 'normal', '480p']);
  assert.deepEqual(submissions().at(-1)!.body, {
    video_url: 'https://cdn.hotapi.test/uploads/org_test/4', reference_image_urls: ['https://cdn.hotapi.test/uploads/org_test/5'], mode: 'normal',
  });
  assert.equal(estimateFor('minimax', 4.2, { resolution: '480p', mode: 'normal' }), 1000);
  assert.equal((await app.inject({ url: '/api/jobs', headers })).json().find((job: { id: string }) => job.id === normal.id).mode, 'normal');

  // HotAPI's own failures: refused content, a failed run with its reason, and an empty balance.
  statusReply = () => hotapiTask('failed', { error: { type: 'provider_error', code: 'content_policy_violation', message: 'The output was flagged.' } });
  const flagged = await run({});
  assert.equal(flagged.status, 'moderated');
  assert.match(flagged.issue, /HotAPI rejected the input or result during content moderation\. HotAPI said: The output was flagged\./);
  statusReply = () => hotapiTask('failed', { error: { type: 'provider_error', code: 'generation_failed', message: 'No person found\nin the clip.' } });
  const failed = await run({});
  assert.equal(failed.status, 'failed');
  assert.match(failed.issue, /HotAPI could not finish this generation\. HotAPI said: No person found in the clip\./);
  statusReply = undefined;
  submitReply = () => Response.json({ error: { type: 'insufficient_credits', code: 'insufficient_credits', message: 'Insufficient credits.', request_id: 'req_low' } }, { status: 402 });
  const broke = await run({});
  assert.equal(broke.status, 'failed');
  assert.match(broke.issue, /HotAPI balance is too low.*Support ID req_low\./);

  // A rate limit is retried with the same key and body.
  submitReply = attempt => attempt === submissions().length && !retried
    ? (retried = true, Response.json({ error: { type: 'rate_limit_error', code: 'rpm_exceeded', message: 'Slow down.', request_id: 'req_rl' } }, { status: 429, headers: { 'Retry-After': '1' } }))
    : hotapiTask('queued', { estimated_credits_cost: hotapiCredits });
  let retried = false;
  const limited = await run({ mode: 'planner' });
  assert.equal(limited.status, 'ready', limited.issue);
  const [first, second] = submissions().slice(-2);
  assert.equal(first.headers.get('idempotency-key'), limited.id);
  assert.equal(second.headers.get('idempotency-key'), limited.id);
  assert.deepEqual(second.body, first.body);
});

test('asks for HOTAPI_API_KEY and replays an interrupted MiniMax submission after a restart', async t => {
  let submitting!: () => void;
  const waiting = new Promise<void>(resolve => { submitting = resolve; });
  const first = hotapiFixture({
    submit(_attempt, signal) {
      submitting();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  // Higgsfield only: MiniMax and its settings are refused.
  const { studio, close, start } = await setup(t, providerFixture().transport);
  const form = await payload();
  const blocked = await studio.app.inject({ method: 'PUT', url: '/api/jobs/' + randomUUID(), ...form, payload: { ...form.payload, resolution: undefined, model: 'minimax' } });
  assert.equal(blocked.statusCode, 503);
  assert.match(blocked.json().error, /Set HOTAPI_API_KEY on the server/);
  const moded = await studio.app.inject({ method: 'PUT', url: '/api/jobs/' + randomUUID(), ...form, payload: { ...form.payload, model: 'genjutsu', mode: 'planner' } });
  assert.equal(moded.statusCode, 400);
  assert.match(moded.json().error, /Genjutsu has no mode setting/);
  await close();

  const withHotApi = await start(null, { hotapiCredential: hotapiKey, hotapiTransport: first.transport });
  const id = randomUUID();
  const again = await payload();
  const created = await withHotApi.app.inject({
    method: 'PUT', url: '/api/jobs/' + id, ...again, payload: { ...again.payload, resolution: undefined, model: 'minimax', mode: 'planner' },
  });
  assert.equal(created.statusCode, 202, created.body);
  await waiting;
  assert.equal(withHotApi.store.get(id)?.status, 'submitting');
  await close();

  const second = hotapiFixture();
  const reopened = await start(null, { hotapiCredential: hotapiKey, hotapiTransport: second.transport });
  await reopened.recover();
  await reopened.worker?.kick();
  assert.equal(reopened.store.get(id)?.status, 'ready');
  const original = first.calls.find(call => call.url === hotapiOrigin + minimaxPath)!;
  assert.equal(second.calls[0].url, hotapiOrigin + minimaxPath);
  assert.equal(second.calls[0].headers.get('idempotency-key'), id);
  assert.deepEqual(second.calls[0].body, original.body);
  assert.equal(second.calls.some(call => call.url.endsWith('/v1/uploads')), false);

  // Without the key, a queued job that HotAPI has not received fails without sending anything.
  const third = await start(null);
  const pending = randomUUID();
  third.store.insert({ ...third.store.get(id)!, id: pending, status: 'pending', requestId: undefined, submitAttempts: undefined, charged: undefined });
  await close();
  const keyless = await start(providerFixture().transport);
  await keyless.recover();
  await keyless.worker?.kick();
  assert.equal(keyless.store.get(pending)?.status, 'failed');
  assert.match(keyless.store.get(pending)?.issue ?? '', /Set HOTAPI_API_KEY .* Nothing was sent\./);
});

test('retries a dropped HotAPI upload four times and names the network error', async t => {
  const upstream = hotapiFixture();
  let dropped = 0;
  const transport: typeof fetch = async (input, init) => {
    if (String(input) === hotapiOrigin + '/v1/uploads') {
      dropped += 1;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    }
    return upstream.transport(input, init);
  };
  const { studio: { app, worker } } = await setup(t, undefined, { hotapiCredential: hotapiKey, hotapiTransport: transport });
  const form = await payload();
  const id = randomUUID();
  const created = await app.inject({ method: 'PUT', url: '/api/jobs/' + id, ...form, payload: { ...form.payload, resolution: undefined, model: 'minimax' } });
  assert.equal(created.statusCode, 202, created.body);
  await worker?.kick();
  const job = (await app.inject({ url: '/api/jobs/' + id, headers })).json();
  assert.equal(job.status, 'failed');
  assert.equal(job.issue, 'Could not reach HotAPI or its media storage (UND_ERR_SOCKET: other side closed).');
  assert.equal(dropped, 4);
  assert.equal(upstream.calls.length, 0);
});
