import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { limits } from '../src/shared/recast.ts';
import { maxUploadBytes, uploadChunkBytes, uploadExpiry } from '../src/shared/uploads.ts';
import { signIn, testPassword } from './auth-fixture.ts';
import { fixture, providerFixture, simulatedClock, testCredential } from './provider-fixture.ts';
import { uploadBuffer, uploadRef } from './upload-fixture.ts';

const origin = 'http://127.0.0.1:3000';

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-uploads-'));
  const clock = simulatedClock();
  const studio = await createApp({
    password: testPassword, dataDirectory: root, origin, credential: testCredential,
    transport: providerFixture().transport, timing: clock,
  });
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  headers.cookie = await signIn(studio.app, headers);
  t.after(async () => {
    await studio.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const create = (size: number) => studio.app.inject({ method: 'POST', url: '/api/uploads', headers, payload: { size } });
  const chunk = (id: string, offset: number, payload: Buffer | PassThrough, extra: Record<string, string> = {}) => studio.app.inject({
    method: 'PUT', url: '/api/uploads/' + id + '?offset=' + offset,
    headers: { ...headers, 'content-type': 'application/octet-stream', ...extra }, payload,
  });
  return { root, app: studio.app, clock, headers, create, chunk };
}

test('reassembles a file sent in chunks and reports progress for resuming', async t => {
  const { root, app, headers, create, chunk } = await setup(t);
  const data = randomBytes(2500);
  const created = await create(data.length);
  assert.equal(created.statusCode, 201);
  const { id, received } = created.json();
  assert.equal(received, 0);

  assert.deepEqual((await chunk(id, 0, data.subarray(0, 1000))).json(), { received: 1000 });
  assert.deepEqual((await app.inject({ url: '/api/uploads/' + id, headers })).json(), { size: 2500, received: 1000 });
  const behind = await chunk(id, 0, data.subarray(0, 1000));
  assert.equal(behind.statusCode, 409);
  assert.equal(behind.json().received, 1000);
  const ahead = await chunk(id, 2000, data.subarray(2000));
  assert.equal(ahead.statusCode, 409);
  assert.equal(ahead.json().received, 1000);
  assert.equal((await chunk(id, 1000, data.subarray(1000))).statusCode, 200);
  assert.deepEqual((await app.inject({ url: '/api/uploads/' + id, headers })).json(), { size: 2500, received: 2500 });
  assert.deepEqual(await readFile(join(root, 'uploads', id + '.upload')), data);

  const many = randomBytes(5000);
  const multi = await uploadBuffer(app, headers, many, 700);
  assert.deepEqual(await readFile(join(root, 'uploads', multi + '.upload')), many);
  assert.equal((await app.inject({ url: '/api/uploads/' + randomUUID(), headers })).statusCode, 404);
});

test('refuses oversized uploads and chunks, and a second writer on the same upload', async t => {
  const { create, chunk } = await setup(t);
  assert.equal((await create(maxUploadBytes + 1)).statusCode, 413);
  assert.equal((await create(0)).statusCode, 400);
  assert.equal((await create(1.5)).statusCode, 400);

  const large = (await create(uploadChunkBytes + 10)).json().id;
  assert.equal((await chunk(large, 0, Buffer.alloc(uploadChunkBytes + 1))).statusCode, 413);
  const small = (await create(10)).json().id;
  assert.equal((await chunk(small, 0, Buffer.alloc(11))).statusCode, 413);

  const stream = new PassThrough();
  const first = chunk(small, 0, stream, { 'content-length': '10' });
  stream.write(Buffer.alloc(4));
  await new Promise(resolve => setTimeout(resolve, 50));
  const second = await chunk(small, 0, Buffer.alloc(10));
  assert.equal(second.statusCode, 409);
  assert.match(second.json().error, /already receiving/);
  stream.end(Buffer.alloc(6));
  assert.deepEqual((await first).json(), { received: 10 });
});

test('claims a finished upload once and enforces the workspace limits', async t => {
  const { root, app, headers, create, chunk } = await setup(t);
  const url = () => '/api/jobs/' + randomUUID();
  const submit = (source: { upload: string; name: string }, references: { upload: string; name: string }[]) => app.inject({
    method: 'PUT', url: url(), headers, payload: { prompt: 'Swap the subject.', resolution: '480p', source, references },
  });
  const reference = () => uploadRef(app, headers, 'reference.png');

  const video = await readFile(fixture('vertical.mp4'));
  const partial = (await create(video.length)).json().id;
  await chunk(partial, 0, video.subarray(0, 100));
  const incomplete = await submit({ upload: partial, name: 'clip.mp4' }, [await reference()]);
  assert.equal(incomplete.statusCode, 409);
  assert.match(incomplete.json().error, /incomplete/);

  const oversized = await submit(await uploadRef(app, headers, new Uint8Array(limits.sourceBytes + 1)), [await reference()]);
  assert.equal(oversized.statusCode, 413);
  assert.match(oversized.json().error, /Source video exceeds/);

  const source = await uploadRef(app, headers, 'vertical.mp4', 'My clip.mp4');
  const references = [await reference()];
  const accepted = await submit(source, references);
  assert.equal(accepted.statusCode, 202);
  const job = accepted.json();
  assert.equal(job.source.name, 'My clip.mp4');
  assert.deepEqual(await readFile(join(root, 'jobs', job.id, 'source.mp4')), video);
  assert.equal((await app.inject({ url: '/api/uploads/' + source.upload, headers })).statusCode, 404);

  const reused = await submit(source, references);
  assert.equal(reused.statusCode, 400);
  assert.match(reused.json().error, /no longer available/);
  assert.equal((await submit({ upload: 'not-an-id', name: 'clip.mp4' }, [await reference()])).statusCode, 400);
  const multipart = await app.inject({ method: 'PUT', url: url(), headers: { ...headers, 'content-type': 'multipart/form-data; boundary=x' }, payload: '--x--' });
  assert.equal(multipart.statusCode, 415);
});

test('removes uploads left unclaimed for a day and keeps recent ones', async t => {
  const { root, app, headers, clock, create } = await setup(t);
  const stale = await uploadBuffer(app, headers, randomBytes(10));
  await clock.wait(uploadExpiry + 60_000, new AbortController().signal);
  const fresh = (await create(10)).json().id;
  const left = await readdir(join(root, 'uploads'));
  assert.ok(!left.some(name => name.startsWith(stale)));
  assert.deepEqual(left.sort(), [fresh + '.json', fresh + '.upload'].sort());
});
