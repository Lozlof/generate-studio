import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { ContentItem } from '../src/shared/content.ts';
import { imageDefaults } from '../src/shared/images.ts';
import { bflFixture, bflKey, bflSubmit } from './bfl-fixture.ts';
import { histories, seedHistory } from './history-fixture.ts';
import { fixture, providerFixture, simulatedClock, testCredential } from './provider-fixture.ts';
import { uploadRef } from './upload-fixture.ts';
import { runwayFixture, runwayTaskId, runwayKey } from './runway-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const headers: Record<string, string> = { host: new URL(origin).host, origin };
const catalogPath = '/api/content';
type Studio = Awaited<ReturnType<typeof createApp>>;
type Workspace = keyof typeof histories;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-content-'));
  let studio: Studio | undefined;
  const start = async (options: Partial<Parameters<typeof createApp>[0]> = {}) => {
    studio = await createApp({ ...options, dataDirectory: root, origin, password: testPassword, timing: simulatedClock() });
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
  return { root, start, close };
}

async function submit(studio: Studio, workspace: Workspace, id: string, sourceName = 'Source.mp4') {
  const url = histories[workspace].url + '/' + id;
  if (workspace === 'images') {
    const form = new FormData();
    form.append('prompt', 'Change the background.');
    form.append('references', new Blob([await readFile(fixture('flux-reference.png'))], { type: 'image/png' }), 'shared photo.png');
    form.append('settings', JSON.stringify(imageDefaults));
    const body = new Response(form);
    return studio.app.inject({ method: 'PUT', url,
      headers: { ...headers, 'content-type': body.headers.get('content-type')! }, payload: Buffer.from(await body.arrayBuffer()) });
  }
  const still = await uploadRef(studio.app, headers, 'flux-reference.png', 'shared photo.png');
  const source = await uploadRef(studio.app, headers, 'vertical.mp4', sourceName);
  const payload = workspace === 'recast'
    ? { prompt: 'Change the background.', resolution: '480p', source, references: [still] }
    : { prompt: 'Change the background.', source, keyframes: [{ ...still, seconds: 0 }] };
  return studio.app.inject({ method: 'PUT', url, headers, payload });
}

async function list(studio: Studio): Promise<ContentItem[]> {
  const response = await studio.app.inject({ url: catalogPath, headers });
  assert.equal(response.statusCode, 200);
  return response.json();
}

test('captures each accepted submission and artifact, and keeps jobs and Content independently deletable', async t => {
  const { start, close } = await setup(t);
  const runway = runwayFixture({ status: attempt => attempt > 1 ? Response.json({ id: runwayTaskId, status: 'FAILED' }) : undefined });
  const studio = await start({ credential: testCredential, transport: providerFixture().transport,
    runwayCredential: runwayKey, runwayTransport: runway.transport, bflCredential: bflKey, bflTransport: bflFixture().transport });
  const id = randomUUID();
  const imageId = randomUUID();
  const editId = randomUUID();
  for (const [workspace, jobId] of [['recast', id], ['images', imageId], ['video-edit', editId]] as const) {
    assert.equal((await submit(studio, workspace, jobId, workspace + '.mp4')).statusCode, 202);
  }
  await Promise.all([studio.worker?.kick(), studio.imageWorker?.kick(), studio.editWorker?.kick()]);
  assert.equal((await submit(studio, 'recast', id)).statusCode, 202);
  const failedId = randomUUID();
  assert.equal((await submit(studio, 'video-edit', failedId, 'Failed clip.mp4')).statusCode, 202);
  await studio.editWorker?.kick();
  assert.equal(studio.store.edits.get(failedId)?.status, 'failed');

  const items = await list(studio);
  const artifacts = items.filter(item => item.kind === 'artifacts');
  const uploads = items.filter(item => item.kind === 'uploads');
  assert.deepEqual(artifacts.map(item => item.name).sort(), [
    'edit-' + editId.slice(0, 8) + '.mp4', 'flux-' + imageId.slice(0, 8) + '.png', 'recast-' + id.slice(0, 8) + '.mp4',
  ]);
  assert.equal(uploads.length, 7);
  assert.equal(new Set(uploads.filter(item => item.name === 'shared photo.png').map(item => item.id)).size, 4);
  assert.ok(uploads.some(item => item.name === 'Failed clip.mp4'));
  const source = uploads.find(item => item.name === 'recast.mp4')!;
  const artifact = artifacts.find(item => item.name.startsWith('recast-'))!;
  const deleteSource = catalogPath + '/' + source.id;
  assert.equal((await studio.app.inject({ method: 'DELETE', url: deleteSource, headers: { ...headers, origin: 'https://outside.example' } })).statusCode, 403);
  assert.equal((await studio.app.inject({ method: 'DELETE', url: deleteSource, headers })).statusCode, 200);
  assert.equal((await studio.app.inject({ method: 'DELETE', url: deleteSource, headers })).statusCode, 200);
  assert.equal((await studio.app.inject({ url: source.url, headers })).statusCode, 404);
  const job = histories.recast.url + '/' + id;
  assert.equal((await studio.app.inject({ url: job + '/media/source', headers })).statusCode, 200);
  assert.equal((await studio.app.inject({ url: job + '/media/result?download=1', headers })).statusCode, 200);
  assert.equal((await studio.app.inject({ method: 'DELETE', url: job, headers })).statusCode, 200);
  assert.equal((await studio.app.inject({ url: job + '/media/result', headers })).statusCode, 404);

  await close();
  const reopened = await start();
  await reopened.recover();
  assert.ok(!(await list(reopened)).some(item => item.id === source.id));
  const download = await reopened.app.inject({ url: artifact.downloadUrl, headers });
  assert.equal(download.statusCode, 200);
  assert.match(String(download.headers['content-disposition']), new RegExp(artifact.name));
  const video = await readFile(fixture('vertical.mp4'));
  assert.deepEqual(download.rawPayload, video);
  const range = await reopened.app.inject({ url: artifact.url, headers: { ...headers, range: 'bytes=0-31' } });
  assert.equal(range.statusCode, 206);
  assert.deepEqual(range.rawPayload, video.subarray(0, 32));
  const photo = uploads.find(item => item.name === 'shared photo.png')!;
  assert.match(String((await reopened.app.inject({ url: photo.downloadUrl, headers })).headers['content-disposition']), /shared photo\.png/);
});

test('retries an artifact archive from the saved output and cleans interrupted captures and deletions', async t => {
  const { root, start, close } = await setup(t);
  const bfl = bflFixture();
  const studio = await start({ bflTransport: bfl.transport, bflCredential: bflKey });
  const id = randomUUID();
  const uploadsDirectory = join(root, 'content', 'uploads');
  await rename(uploadsDirectory, uploadsDirectory + '.test');
  await writeFile(uploadsDirectory, 'Block local archive');
  assert.equal((await submit(studio, 'images', id)).statusCode, 500);
  assert.equal(studio.store.images.get(id), undefined);
  assert.deepEqual(await list(studio), []);
  assert.equal(bfl.calls.length, 0);
  await rm(uploadsDirectory);
  await rename(uploadsDirectory + '.test', uploadsDirectory);

  const directory = join(root, 'content', 'artifacts');
  const displaced = directory + '.test';
  await rename(directory, displaced);
  await writeFile(directory, 'Block local archive');
  assert.equal((await submit(studio, 'images', id)).statusCode, 202);
  await studio.imageWorker?.kick();
  assert.equal(studio.store.images.get(id)?.status, 'paused');
  assert.match(studio.store.images.get(id)?.issue ?? '', /could not be copied to Content/);
  assert.ok(await stat(join(root, 'image-jobs', id, 'result.png')));
  await rm(directory);
  await rename(displaced, directory);
  const upstreamCalls = bfl.calls.length;
  assert.equal((await studio.app.inject({ method: 'POST', url: histories.images.url + '/' + id + '/resume', headers })).statusCode, 202);
  await studio.imageWorker?.kick();
  assert.equal(bfl.calls.length, upstreamCalls);
  assert.equal(bfl.calls.filter(call => call.url === bflSubmit).length, 1);
  const artifact = (await list(studio)).find(item => item.kind === 'artifacts')!;
  assert.equal(studio.store.images.get(id)?.status, 'ready');

  studio.store.content.beginDeletion(artifact.id);
  const orphan = join(directory, randomUUID() + '.png');
  const part = join(directory, randomUUID() + '.png.part');
  await writeFile(orphan, 'uncommitted');
  await writeFile(part, 'partial');
  await close();
  const reopened = await start();
  await reopened.recover();
  assert.equal(reopened.store.content.get(artifact.id), undefined);
  for (const path of [orphan, part, join(directory, artifact.id + '.png')]) await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.equal((await reopened.app.inject({ url: histories.images.url + '/' + id + '/media/result', headers })).statusCode, 200);
});

test('imports legacy media once and resumes from an interrupted import checkpoint', async t => {
  const { root, start, close } = await setup(t);
  const previous = await start();
  const image = await seedHistory(previous, root, 'images', 'Legacy image');
  const recast = await seedHistory(previous, root, 'recast', 'Legacy clip');
  const edit = await seedHistory(previous, root, 'video-edit', 'Missing result');
  const deleting = await seedHistory(previous, root, 'video-edit', 'Already deleting');
  previous.store.edits.beginDeletion(deleting.id);
  await rm(join(edit.directory, 'result.mp4'));
  await close();
  {
    using oldDb = new DatabaseSync(join(root, 'studio.sqlite'));
    oldDb.exec('DROP TABLE content_items; DROP TABLE content_import; PRAGMA user_version = 3');
  }

  const migrating = await start();
  assert.equal((await migrating.app.inject({ url: catalogPath, headers })).statusCode, 503);
  assert.equal((await migrating.app.inject({ url: recast.endpoint, headers })).statusCode, 200);
  assert.equal((await migrating.app.inject({ method: 'DELETE', url: recast.endpoint, headers })).statusCode, 503);

  // Recreate the committed first job of an interrupted import.
  const checkpointId = randomUUID();
  const uploadedId = randomUUID();
  await copyFile(join(image.directory, 'result.png'), join(root, 'content', 'artifacts', checkpointId + '.png'));
  await copyFile(join(image.directory, 'reference-1.png'), join(root, 'content', 'uploads', uploadedId + '.png'));
  const createdAt = new Date().toISOString();
  migrating.store.content.commit([
    { id: checkpointId, kind: 'artifacts', name: 'output.png', contentType: 'image/png', createdAt, status: 'ready', file: checkpointId + '.png' },
    { id: uploadedId, kind: 'uploads', name: 'Uploaded still.png', contentType: 'image/png', createdAt, status: 'ready', file: uploadedId + '.png' },
  ], () => migrating.store.content.recordImport('0:' + image.id));
  await close();

  const resumed = await start();
  await resumed.recover();
  const imported = await list(resumed);
  assert.equal(imported.filter(item => item.kind === 'artifacts').length, 2);
  assert.equal(imported.filter(item => item.kind === 'uploads').length, 5);
  assert.ok(imported.some(item => item.id === checkpointId));
  assert.ok(imported.some(item => item.name === 'Missing result.mp4'));
  assert.ok(!imported.some(item => item.name === 'Already deleting.mp4'));
  assert.equal((await resumed.app.inject({ method: 'DELETE', url: catalogPath + '/' + checkpointId, headers })).statusCode, 200);
  await close();
  const next = await start();
  await next.recover();
  assert.equal((await list(next)).filter(item => item.kind === 'artifacts').length, 1);
  assert.equal((await next.app.inject({ url: image.endpoint + '/media/result', headers })).statusCode, 200);
});
