import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { imageDefaults, imageEstimate, imageSizeIssue, imageTiers } from '../src/shared/images.ts';
import type { ImageSettings } from '../src/shared/images.ts';
import { bflFixture, bflId, bflKey, bflPoll, bflSample, bflState, bflSubmit } from './bfl-fixture.ts';
import { fixture, simulatedClock } from './provider-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const headers: Record<string, string> = { host: new URL(origin).host, origin };
const base = '/api/images/jobs/';

async function setup(t: TestContext, transport?: typeof fetch) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-image-test-'));
  let studio: Awaited<ReturnType<typeof createApp>> | undefined;
  const start = async (next = transport) => {
    studio = await createApp({
      password: testPassword, dataDirectory, origin, timing: simulatedClock(), bflCredential: next ? bflKey : undefined, bflTransport: next,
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
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { dataDirectory, start, close, studio: await start() };
}

async function payload(settings: ImageSettings = imageDefaults, files: string[] = [], prompt = 'A paper lantern.\nKeep the framing.') {
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('settings', JSON.stringify(settings));
  for (const name of files) form.append('references', new Blob([await readFile(fixture(name))]), name);
  const response = new Response(form);
  return {
    headers: { ...headers, 'content-type': response.headers.get('content-type')! },
    payload: Buffer.from(await response.arrayBuffer()),
  };
}

test('estimates image tiers, custom areas, and match first reference and validates custom sizes', () => {
  for (const tier of imageTiers) {
    assert.equal(imageEstimate({ resolution: tier.id, aspectRatio: '9:16' }), tier.price);
  }
  assert.equal(imageEstimate({ width: 768, height: 768 }), 410);
  assert.equal(imageEstimate({ width: 769, height: 768 }), 480);
  assert.equal(imageEstimate({ width: 2048, height: 2048 }), 1000);
  assert.equal(imageEstimate({ width: 2048, height: 2049 }), 6070);
  assert.equal(imageEstimate({ resolution: 'match_input', aspectRatio: 'auto' }, { width: 4096, height: 4096 }), 1000);
  assert.equal(imageSizeIssue({ width: 6256, height: 2688 }, 0), undefined);
  assert.match(imageSizeIssue({ width: 6256, height: 2704 }, 0)!, /16,822,272/);
  assert.match(imageSizeIssue({ width: 4096, height: 4096 }, 1)!, /4,194,304/);
  assert.match(imageSizeIssue({ width: 4096, height: 256 }, 0)!, /8:1/);
  assert.match(imageSizeIssue({ resolution: 'match_input', aspectRatio: 'auto' }, 0)!, /Add a reference/);
});

test('creates one prompt-only request with native dimensions and saves its result locally', async t => {
  const mock = bflFixture();
  const { studio: { app, imageWorker } } = await setup(t, mock.transport);
  const id = randomUUID();
  const url = base + id;
  const form = await payload({ ...imageDefaults, grounding: false, size: { width: 1280, height: 720 } });
  assert.equal((await app.inject({ url: '/api/config', headers })).json().configured, false);
  assert.equal((await app.inject({ url: '/api/images/config', headers })).json().configured, true);
  assert.equal((await app.inject({ url, method: 'PUT', ...form })).statusCode, 202);
  assert.equal((await app.inject({ url, method: 'PUT', ...form })).statusCode, 202);
  await imageWorker?.kick();

  const request = mock.calls.filter(call => call.method === 'POST');
  assert.equal(request.length, 1);
  assert.equal(request[0].url, bflSubmit);
  assert.equal(request[0].headers.get('x-key'), bflKey);
  assert.deepEqual(request[0].body, { prompt: 'A paper lantern.\nKeep the framing.', width: 1280, height: 720, grounding: false, safety_tolerance: 4 });
  assert.equal(mock.calls.find(call => call.url === bflPoll)?.headers.get('x-key'), bflKey);
  assert.equal(mock.calls.find(call => call.url === bflSample)?.headers.has('x-key'), false);
  const detail = (await app.inject({ url, headers })).json();
  assert.equal(detail.status, 'ready');
  assert.equal(detail.settledCredits, 4.8);
  assert.equal(detail.estimate, 480);
  assert.equal(JSON.stringify(detail).includes('bfl.ai'), false);
  const download = await app.inject({ url: detail.output.downloadUrl, headers });
  assert.equal(download.headers['content-type'], 'image/png');
  assert.match(download.headers['content-disposition'] as string, /^attachment/);
  assert.deepEqual(download.rawPayload, await readFile(fixture('flux-reference.png')));
});

test('uploads ordered validated references and sends match_input and Auto unchanged', async t => {
  const mock = bflFixture({
    poll: (_signal, attempt) => bflState(['Pending', 'Reasoning', 'Generating', 'Ready'][Math.min(attempt, 4) - 1]),
  });
  const { studio: { app, imageWorker }, dataDirectory } = await setup(t, mock.transport);
  const url = base + randomUUID();
  const invalid = await app.inject({ url, method: 'PUT', ...await payload(imageDefaults, ['reference.png']) });
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.json().error, /256 pixels/);
  assert.equal((await app.inject({ url, method: 'PUT', ...await payload(imageDefaults, [], ' ') })).statusCode, 400);
  assert.equal((await app.inject({
    url, method: 'PUT', ...await payload({ ...imageDefaults, size: { width: 4096, height: 4096 } }, ['flux-reference.png']),
  })).statusCode, 400);
  assert.equal(mock.calls.length, 0);
  assert.deepEqual(await readdir(join(dataDirectory, 'image-staging')), []);

  const first = await readFile(fixture('flux-reference.png'));
  const second = await readFile(fixture('flux-second-reference.png'));
  const settings = { ...imageDefaults, size: { resolution: 'match_input', aspectRatio: 'auto' } } satisfies ImageSettings;
  const form = await payload(settings, ['flux-reference.png', 'flux-second-reference.png']);
  assert.equal((await app.inject({ url, method: 'PUT', ...form })).statusCode, 202);
  await imageWorker?.kick();
  assert.deepEqual(mock.calls[0].body, {
    prompt: 'A paper lantern.\nKeep the framing.', resolution: 'match_input', aspect_ratio: 'auto', grounding: true,
    safety_tolerance: 4, images: [first.toString('base64'), second.toString('base64')],
  });
  const detail = (await app.inject({ url, headers })).json();
  assert.equal(detail.status, 'ready');
  const reference = await app.inject({ url: detail.references[1].url, headers });
  assert.deepEqual(reference.rawPayload, second);
});

test('recovers after a receipt and marks interrupted submissions unconfirmed', async t => {
  for (const accepted of [true, false]) {
    let contacted!: () => void;
    const waiting = new Promise<void>(resolve => { contacted = resolve; });
    function interrupted(signal: AbortSignal) {
      contacted();
      return new Promise<Response>((_resolve, reject) => signal.addEventListener(
        'abort', () => reject(signal.reason), { once: true },
      ));
    }
    const first = bflFixture(accepted ? { poll: interrupted } : { submit: interrupted });
    const { studio, close, start } = await setup(t, first.transport);
    const id = randomUUID();
    assert.equal((await studio.app.inject({ url: base + id, method: 'PUT', ...await payload() })).statusCode, 202);
    await waiting;
    await close();

    const second = bflFixture();
    const reopened = await start(second.transport);
    await reopened.recover();
    await reopened.imageWorker?.kick();
    assert.equal(reopened.store.images.get(id)?.status, accepted ? 'ready' : 'unconfirmed');
    assert.equal(second.calls.some(call => call.method === 'POST'), false);
    assert.equal(second.calls[0]?.url, accepted ? bflPoll : undefined);
    await close();
  }
});

test('reports moderation, a terminal 503, insufficient credits, and an expired image', async t => {
  const scenarios = [
    { mock: bflFixture({ poll: () => bflState('Content Moderated') }), status: 'moderated', issue: /moderation/ },
    { mock: bflFixture({ poll: () => bflState('Error', 503) }), status: 'failed', issue: /could not finish/ },
    { mock: bflFixture({ submit: () => new Response(null, { status: 402 }) }), status: 'failed', issue: /insufficient credits/ },
    { mock: bflFixture({ sample: () => new Response(null, { status: 403 }) }), status: 'failed', issue: /no longer serves/ },
    {
      mock: bflFixture({ submit: () => Response.json({
        id: bflId, polling_url: 'https://api.bfl.ai.example.test/v1/get_result',
      }) }),
      status: 'unconfirmed',
      issue: /check your Black Forest Labs project/i,
    },
  ];
  for (const { mock, status, issue } of scenarios) {
    const { studio: { app, imageWorker, store }, close } = await setup(t, mock.transport);
    const id = randomUUID();
    assert.equal((await app.inject({ url: base + id, method: 'PUT', ...await payload() })).statusCode, 202);
    await imageWorker?.kick();
    assert.equal(store.images.get(id)?.status, status);
    assert.match(store.images.get(id)?.issue ?? '', issue);
    assert.equal(mock.calls.filter(call => call.method === 'POST').length, 1);
    assert.ok(mock.calls.every(call => [bflSubmit, bflPoll, bflSample].includes(call.url)));
    if (mock.calls.every(call => call.url !== bflSample)) {
      assert.ok(mock.calls.filter(call => call.url === bflPoll).length <= 1);
    }
    await close();
  }
});

test('resumes an interrupted download and preserves the old Recast schema', async t => {
  const mock = bflFixture({
    async sample(attempt) {
      if (attempt > 3) return new Response(await readFile(fixture('flux-reference.png')));
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('Interrupted')); } }));
    },
  });
  const { studio: { app, imageWorker, store }, dataDirectory, close, start } = await setup(t, mock.transport);
  const id = randomUUID();
  const url = base + id;
  assert.equal((await app.inject({ url, method: 'PUT', ...await payload() })).statusCode, 202);
  await imageWorker?.kick();
  assert.equal(store.images.get(id)?.status, 'paused');
  assert.equal((await app.inject({ url: url + '/resume', method: 'POST', headers })).statusCode, 202);
  await imageWorker?.kick();
  assert.equal(store.images.get(id)?.status, 'ready');
  assert.equal(mock.calls.filter(call => call.method === 'POST').length, 1);

  await close();
  // A version 1 installation has only the original Recast table.
  const original = new DatabaseSync(join(dataDirectory, 'studio.sqlite'));
  const recastId = randomUUID();
  const createdAt = new Date().toISOString();
  original.exec('DROP TABLE image_jobs; DROP TABLE content_items; DROP TABLE content_import; PRAGMA user_version = 1');
  original.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?)').run(recastId, createdAt, 'ready', JSON.stringify({
    id: recastId, createdAt, status: 'ready', source: { name: 'old.mp4', file: 'source.mp4', contentType: 'video/mp4' },
    sourceInfo: { seconds: 5, width: 480, height: 854 }, resolution: '480p', prompt: 'Old recast',
    references: [], estimate: 3695, outputInfo: { seconds: 5, width: 480, height: 854 },
  }));
  original.close();
  const reopened = await start();
  assert.equal((await reopened.app.inject({ url: '/api/jobs/' + recastId, headers })).json().prompt, 'Old recast');
  assert.deepEqual((await reopened.app.inject({ url: '/api/images/jobs', headers })).json(), []);
});

test('recovers a result renamed before the database write', async t => {
  const mock = bflFixture();
  const { studio, dataDirectory, close, start } = await setup(t, mock.transport);
  const id = randomUUID();
  assert.equal((await studio.app.inject({ url: base + id, method: 'PUT', ...await payload() })).statusCode, 202);
  await studio.imageWorker?.kick();
  const job = studio.store.images.get(id)!;
  const directory = join(dataDirectory, 'image-jobs', id);
  await copyFile(join(directory, 'result.png'), join(directory, 'result.part'));
  studio.store.images.update(job, 'saving', { output: undefined });
  await close();
  const second = bflFixture();
  const reopened = await start(second.transport);
  await reopened.recover();
  await reopened.imageWorker?.kick();
  assert.equal(reopened.store.images.get(id)?.status, 'ready');
  assert.deepEqual(second.calls, []);
});
