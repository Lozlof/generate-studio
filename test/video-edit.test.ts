import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { inspectEditVideo } from '../src/server/media.ts';
import { imageDefaults } from '../src/shared/images.ts';
import { editDurationIssue, editLimits, estimateEdit } from '../src/shared/video-edit.ts';
import { fixture, simulatedClock } from './provider-fixture.ts';
import { runwayFixture, runwayKey, runwayOrigin, runwayResult, runwaySubmit, runwayTaskId, runwayTaskUrl } from './runway-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const headers: Record<string, string> = { host: new URL(origin).host, origin };
const base = '/api/video-edit/jobs';

async function setup(t: TestContext, transport?: typeof fetch) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-edit-test-'));
  let studio: Awaited<ReturnType<typeof createApp>> | undefined;
  const start = async (next: typeof fetch | null = transport ?? null) => {
    studio = await createApp({
      password: testPassword, dataDirectory: root, origin, runwayCredential: next ? runwayKey : undefined,
      runwayTransport: next ?? undefined, timing: simulatedClock(),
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

async function payload({ source = 'vertical.mp4', prompt = 'Paint the sponsor URL on the background wall.', frames = [], times = '[]', publicFigureThreshold }: {
  source?: string; prompt?: string; frames?: string[]; times?: string; publicFigureThreshold?: string;
} = {}) {
  const form = new FormData();
  form.append('source', new Blob([await readFile(fixture(source))], { type: 'video/mp4' }), source);
  form.append('prompt', prompt);
  for (const file of frames) form.append('keyframes', new Blob([await readFile(fixture(file))]), file);
  form.append('keyframeTimes', times);
  if (publicFigureThreshold !== undefined) form.append('publicFigureThreshold', publicFigureThreshold);
  const response = new Response(form);
  return { headers: { ...headers, 'content-type': response.headers.get('content-type')! }, payload: Buffer.from(await response.arrayBuffer()) };
}

function waitForShutdown(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('uses Aleph limits and estimates the full source at Runway MP4 pricing', async () => {
  assert.equal(estimateEdit(2), 56);
  assert.equal(estimateEdit(5.25), 147);
  assert.equal(estimateEdit(15), 420);
  assert.equal(estimateEdit(30), 840);
  assert.equal(editDurationIssue(2), undefined);
  assert.equal(editDurationIssue(30), undefined);
  assert.match(editDurationIssue(1.99)!, /2 to 30/);
  assert.match(editDurationIssue(30.01)!, /2 to 30/);
  assert.equal((await inspectEditVideo(fixture('short.mp4'), true)).seconds, 2);
  assert.equal((await inspectEditVideo(fixture('long.mp4'), true)).seconds, 16);
  assert.deepEqual(await inspectEditVideo(fixture('rotated.mp4'), true), { seconds: 4, width: 854, height: 480 });
});

test('validates source, prompt, origin and keyframes before calling Runway', async t => {
  const mock = runwayFixture();
  const { root, studio: { app, store } } = await setup(t, mock.transport);
  const url = base + '/' + randomUUID();
  const good = await payload();
  assert.equal((await app.inject({ method: 'PUT', url, ...good, headers: { ...good.headers, origin: 'https://outside.example' } })).statusCode, 403);
  const frame = 'flux-reference.png';
  for (const [request, issue] of [
    [await payload({ source: frame }), /MP4/],
    [await payload({ prompt: ' ' }), /prompt/],
    [await payload({ prompt: 'a'.repeat(editLimits.promptCharacters + 1) }), /1,000 characters/],
    [await payload({ publicFigureThreshold: 'off' }), /Choose Low or Auto/],
    [await payload({ frames: [frame], times: '[]' }), /one timestamp/],
    [await payload({ frames: [frame], times: '["1"]' }), /one timestamp/],
    [await payload({ frames: [frame], times: '[5]' }), /within the source/],
    [await payload({ frames: [frame], times: '[-1]' }), /within the source/],
    [await payload({ frames: [frame, frame], times: '[1,1]' }), /different timestamp/],
    [await payload({ frames: ['reference.png'], times: '[0]' }), /512 bytes/],
    [await payload({ frames: Array<string>(6).fill(frame), times: '[0,1,2,3,4,4.5]' }), /at most five/],
  ] as const) {
    const result = await app.inject({ method: 'PUT', url, ...request });
    assert.equal(result.statusCode, 400);
    assert.match(result.json().error, issue);
  }
  assert.deepEqual(mock.calls, []);
  assert.deepEqual(store.edits.list(), []);
  assert.deepEqual(await readdir(join(root, 'video-edit-staging')), []);
});

test('sends one prompt-only edit and serves the saved MP4 even without a credential', async t => {
  const mock = runwayFixture({ status: attempt => {
    if (attempt === 1) return Response.json({ id: runwayTaskId, status: 'THROTTLED' });
    if (attempt === 2) return Response.json({ id: runwayTaskId, status: 'RUNNING' });
    return runwayResult('new', 0);
  } });
  const { studio: { app, editWorker, store }, close, start } = await setup(t, mock.transport);
  const id = randomUUID();
  const url = base + '/' + id;
  const request = await payload({ prompt: '  Add a sign.  ' });
  assert.equal((await app.inject({ method: 'PUT', url, ...request })).statusCode, 202);
  assert.equal((await app.inject({ method: 'PUT', url, ...request })).statusCode, 202);
  await editWorker?.kick();
  assert.equal(store.edits.get(id)?.status, 'ready');
  assert.deepEqual(mock.calls.filter(call => call.url === runwaySubmit).map(call => call.body), [{
    model: 'aleph2', videoUri: 'runway://asset/1', promptText: 'Add a sign.', outputFormat: 'mp4',
    contentModeration: { publicFigureThreshold: 'low' },
  }]);
  assert.equal(mock.calls.filter(call => call.url === runwayTaskUrl).length, 3);
  assert.deepEqual(mock.calls[0].body, { filename: 'source.mp4', type: 'ephemeral' });
  for (const { url, headers, redirect } of mock.calls) {
    const authorized = url.startsWith(runwayOrigin + '/');
    assert.equal(headers.get('authorization'), authorized ? 'Bearer ' + runwayKey : null);
    assert.equal(headers.get('x-runway-version'), authorized ? '2024-11-06' : null);
    assert.equal(redirect, 'error');
  }
  const upload = mock.calls[1].body as FormData;
  assert.deepEqual(Array.from(upload.keys()), ['key', 'policy', 'file']);
  assert.equal(upload.get('policy'), 'signed-policy');
  const uploadedFile = upload.get('file') as File;
  assert.equal(uploadedFile.type, 'video/mp4');
  assert.deepEqual(Buffer.from(await uploadedFile.arrayBuffer()), await readFile(fixture('vertical.mp4')));

  await close();
  const local = await start(null);
  assert.equal((await local.app.inject({ url: '/api/video-edit/config', headers })).json().configured, false);
  const detail = (await local.app.inject({ url, headers })).json();
  assert.equal(detail.publicFigureThreshold, 'low');
  assert.equal(detail.estimatedCredits, 140);
  assert.equal(detail.chargedCredits, 0);
  assert.equal(detail.estimateCents, 140);
  assert.equal(detail.taskId, runwayTaskId);
  assert.ok(!JSON.stringify(detail).includes('signature='));
  const download = await local.app.inject({ url: detail.output.downloadUrl, headers });
  assert.equal(download.headers['content-type'], 'video/mp4');
  assert.match(String(download.headers['content-disposition']), /attachment; filename="edit-/);
  assert.deepEqual(download.rawPayload, await readFile(fixture('vertical.mp4')));
});

test('keeps keyframes paired with their timestamps and refreshes expired result links', async t => {
  const mock = runwayFixture({
    upload: attempt => { if (attempt === 1) throw new Error('Interrupted upload'); },
    download: attempt => attempt === 1 ? new Response(null, { status: 403 }) : undefined,
  });
  const { studio: { app, editWorker } } = await setup(t, mock.transport);
  const url = base + '/' + randomUUID();
  assert.equal((await app.inject({ method: 'PUT', url, ...await payload({
    frames: ['flux-second-reference.png', 'flux-reference.png'], times: '[2.25,0]', publicFigureThreshold: 'auto',
  }) })).statusCode, 202);
  await editWorker?.kick();
  const detail = (await app.inject({ url, headers })).json();
  assert.equal(detail.status, 'ready');
  assert.equal(detail.publicFigureThreshold, 'auto');
  assert.deepEqual(detail.keyframes.map(({ name, seconds }: { name: string; seconds: number }) => [name, seconds]), [
    ['flux-reference.png', 0], ['flux-second-reference.png', 2.25],
  ]);
  const image = await app.inject({ url: detail.keyframes[0].url, headers });
  assert.deepEqual(image.rawPayload, await readFile(fixture('flux-reference.png')));
  assert.deepEqual(mock.calls.filter(call => call.url === runwaySubmit).map(call => call.body), [{
    model: 'aleph2', videoUri: 'runway://asset/2', promptText: 'Paint the sponsor URL on the background wall.', outputFormat: 'mp4',
    keyframes: [{ uri: 'runway://asset/3', seconds: 0 }, { uri: 'runway://asset/4', seconds: 2.25 }],
    contentModeration: { publicFigureThreshold: 'auto' },
  }]);
  assert.deepEqual(mock.calls.filter(call => call.url.includes('result.mp4')).map(call => new URL(call.url).searchParams.get('signature')), ['1', '2']);
});

test('recovers after upload or acknowledgement and never replays an interrupted paid submission', { timeout: 10_000 }, async t => {
  for (const stage of ['upload', 'submit', 'status'] as const) {
    const started = Promise.withResolvers<void>();
    const mock = runwayFixture({ [stage]: (_attempt: number, signal: AbortSignal) => {
      started.resolve();
      return waitForShutdown(signal);
    } });
    const { studio, close, start } = await setup(t, mock.transport);
    const id = randomUUID();
    const url = base + '/' + id;
    assert.equal((await studio.app.inject({ method: 'PUT', url, ...await payload() })).statusCode, 202);
    await started.promise;
    const before = { upload: 'uploading', submit: 'submitting', status: 'queued' }[stage];
    assert.equal(studio.store.edits.get(id)?.status, before);
    await close();

    const fresh = runwayFixture();
    const reopened = await start(fresh.transport);
    await reopened.recover();
    await reopened.editWorker?.kick();
    const job = reopened.store.edits.get(id)!;
    assert.equal(job.status, stage === 'submit' ? 'unconfirmed' : 'ready');
    assert.equal(fresh.calls.filter(call => call.url === runwaySubmit).length, stage === 'upload' ? 1 : 0);
    if (stage === 'status') assert.equal(fresh.calls[0].url, runwayTaskUrl);
    if (stage === 'submit') {
      assert.match(job.issue!, /Check Runway Dev/);
      assert.deepEqual(fresh.calls, []);
      assert.equal((await reopened.app.inject({ method: 'POST', url: url + '/resume', headers })).statusCode, 409);
    }
    await close();
  }
});

test('resumes a failed download and recovers a finished file before the final database update', async t => {
  const mock = runwayFixture({ download: attempt => attempt <= 3 ? new Response(null, { status: 502 }) : undefined });
  const { studio: { app, editWorker, store }, close, start } = await setup(t, mock.transport);
  const id = randomUUID();
  const url = base + '/' + id;
  assert.equal((await app.inject({ method: 'PUT', url, ...await payload() })).statusCode, 202);
  await editWorker?.kick();
  assert.equal(store.edits.get(id)?.status, 'paused');
  assert.equal((await app.inject({ method: 'POST', url: url + '/resume', headers })).statusCode, 202);
  await editWorker?.kick();
  assert.equal(store.edits.get(id)?.status, 'ready');
  assert.equal(mock.calls.filter(call => call.url === runwaySubmit).length, 1);

  store.edits.update(store.edits.get(id)!, 'saving', { outputInfo: undefined });
  await close();
  const fresh = runwayFixture();
  const reopened = await start(fresh.transport);
  await reopened.recover();
  await reopened.editWorker?.kick();
  assert.equal(reopened.store.edits.get(id)?.status, 'ready');
  assert.deepEqual(fresh.calls, []);
});

test('reports moderation, insufficient credits and an ambiguous provider error', async t => {
  for (const [fixture, status, issue] of [
    [runwayFixture({ status: () => Response.json({ id: runwayTaskId, status: 'FAILED', failureCode: 'SAFETY.INPUT.TEXT', cost: { credits: 0 } }) }), 'moderated', /moderation/],
    [runwayFixture({ submit: () => Response.json({ error: 'Insufficient credits' }, { status: 400 }) }), 'failed', /Add credits/],
    [runwayFixture({ submit: () => new Response(null, { status: 503 }) }), 'unconfirmed', /may have received/],
  ] as const) {
    const { studio, close } = await setup(t, fixture.transport);
    const id = randomUUID();
    assert.equal((await studio.app.inject({ method: 'PUT', url: base + '/' + id, ...await payload() })).statusCode, 202);
    await studio.editWorker?.kick();
    assert.equal(studio.store.edits.get(id)?.status, status);
    assert.match(studio.store.edits.get(id)?.issue ?? '', issue);
    assert.equal(fixture.calls.filter(call => call.url === runwaySubmit).length, 1);
    await close();
  }
});

test('migrates an existing Recast and Images database without losing either history', async t => {
  const { root, studio, close, start } = await setup(t);
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  studio.store.insert({
    id, createdAt, status: 'ready', prompt: 'Old recast', resolution: '480p', estimate: 3695,
    source: { name: 'old.mp4', file: 'source.mp4', contentType: 'video/mp4' }, sourceInfo: { seconds: 5, width: 480, height: 854 }, references: [],
  });
  studio.store.images.insert({ id, createdAt, status: 'ready', prompt: 'Old image', settings: imageDefaults, references: [] });
  await close();
  using original = new DatabaseSync(join(root, 'studio.sqlite'));
  original.exec('DROP TABLE video_edit_jobs; DROP TABLE content_items; DROP TABLE content_import; PRAGMA user_version = 2');
  const reopened = await start();
  assert.equal(reopened.store.get(id)?.prompt, 'Old recast');
  assert.equal(reopened.store.images.get(id)?.prompt, 'Old image');
  assert.deepEqual(reopened.store.edits.list(), []);
  assert.equal(original.prepare('PRAGMA user_version').get()?.user_version, 4);
});
