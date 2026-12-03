import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { histories, seedHistory } from './history-fixture.ts';
import { providerFixture, simulatedClock, testCredential } from './provider-fixture.ts';
import { signIn, testPassword } from './auth-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const headers: Record<string, string> = { host: new URL(origin).host, origin };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-deletion-'));
  let studio: Awaited<ReturnType<typeof createApp>> | undefined;
  const start = async (transport?: typeof fetch) => {
    studio = await createApp({
      password: testPassword, dataDirectory: root, origin, transport, credential: transport ? testCredential : undefined, timing: simulatedClock(),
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

test('deletes each workspace job and its complete local media without provider credentials', async t => {
  const { root, studio } = await setup(t);
  const workspaces = ['recast', 'images', 'video-edit'] as const;
  const stores = [studio.store, studio.store.images, studio.store.edits];

  for (const [index, workspace] of workspaces.entries()) {
    const target = await seedHistory(studio, root, workspace, 'Delete me');
    const survivor = await seedHistory(studio, root, workspace, 'Keep me');
    const pending = await seedHistory(studio, root, workspace, 'Queued', 'pending');
    const { app } = studio;
    const uploadUrl = target.endpoint + '/media/' + target.upload;
    const artifactUrl = target.endpoint + '/media/result';
    const get = (url: string) => app.inject({ url, headers });
    const remove = (url: string) => app.inject({ method: 'DELETE', url, headers });
    assert.equal((await get(target.endpoint)).json().prompt, 'Delete me');
    assert.equal((await get(uploadUrl)).statusCode, 200);
    assert.equal((await get(artifactUrl)).statusCode, 200);
    assert.equal((await remove(pending.endpoint)).statusCode, 409);
    assert.equal((await remove(histories[workspace].url + '/invalid')).statusCode, 400);
    assert.equal((await app.inject({ method: 'DELETE', url: target.endpoint, headers: { ...headers, origin: 'https://outside.example' } })).statusCode, 403);

    const duplicates = await Promise.all([remove(target.endpoint), remove(target.endpoint)]);
    assert.deepEqual(duplicates.map(reply => reply.json()), [{ id: target.id }, { id: target.id }]);
    assert.ok(duplicates.every(reply => reply.statusCode === 200));
    assert.equal((await remove(target.endpoint)).statusCode, 200);
    assert.equal(stores[index].get(target.id), undefined);
    await assert.rejects(stat(target.directory), { code: 'ENOENT' });
    await assert.rejects(stat(target.staged), { code: 'ENOENT' });
    for (const url of [target.endpoint, uploadUrl, artifactUrl]) assert.equal((await get(url)).statusCode, 404);
    assert.deepEqual((await get(histories[workspace].url)).json().map((job: { id: string }) => job.id).sort(), [pending.id, survivor.id].sort());
    assert.equal((await get(survivor.endpoint + '/media/result')).statusCode, 200);
  }
});

test('retries a failed cleanup and completes interrupted deletion on restart', async t => {
  const { root, studio, close, start } = await setup(t);
  const incomplete = await seedHistory(studio, root, 'recast', 'Remove after storage repair');
  const parent = join(root, histories.recast.folder);
  const moved = parent + '.test';
  await rename(parent, moved);
  await writeFile(parent, 'Block directory access');
  const failed = await studio.app.inject({ method: 'DELETE', url: incomplete.endpoint, headers });
  assert.equal(failed.statusCode, 500);
  assert.match(failed.json().error, /Check local storage/);
  assert.equal(studio.store.get(incomplete.id)?.status, 'deleting');
  await assert.rejects(stat(incomplete.staged), { code: 'ENOENT' });
  assert.equal((await studio.app.inject({ url: incomplete.endpoint + '/media/result', headers })).statusCode, 409);
  assert.equal((await studio.app.inject({ method: 'PUT', url: incomplete.endpoint, headers })).statusCode, 409);

  await rm(parent);
  await rename(moved, parent);
  assert.equal((await studio.app.inject({ method: 'DELETE', url: incomplete.endpoint, headers })).statusCode, 200);
  assert.equal(studio.store.get(incomplete.id), undefined);
  await assert.rejects(stat(incomplete.directory), { code: 'ENOENT' });

  const beforeFiles = await seedHistory(studio, root, 'images', 'Interrupted before files');
  const afterFiles = await seedHistory(studio, root, 'video-edit', 'Interrupted after files');
  assert.equal(studio.store.images.beginDeletion(beforeFiles.id), 'deleting');
  assert.equal(studio.store.edits.beginDeletion(afterFiles.id), 'deleting');
  await rm(afterFiles.staged, { recursive: true });
  await rm(afterFiles.directory, { recursive: true });
  await close();
  const reopened = await start();
  await reopened.recover();
  assert.equal(reopened.store.images.get(beforeFiles.id), undefined);
  assert.equal(reopened.store.edits.get(afterFiles.id), undefined);
  await assert.rejects(stat(beforeFiles.staged), { code: 'ENOENT' });
  await assert.rejects(stat(beforeFiles.directory), { code: 'ENOENT' });
});

test('a resumed job and a pending deletion cannot both claim the same job', { timeout: 10_000 }, async t => {
  const { root, close, start } = await setup(t);
  const polling = Promise.withResolvers<void>();
  const mock = providerFixture({ status: (_attempt, signal) => {
    polling.resolve();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  await close();
  const studio = await start(mock.transport);
  const resumed = await seedHistory(studio, root, 'recast', 'Resume first', 'paused');
  const removed = await seedHistory(studio, root, 'recast', 'Delete first', 'paused');
  assert.equal((await studio.app.inject({ method: 'POST', url: resumed.endpoint + '/resume', headers })).statusCode, 202);
  await polling.promise;
  assert.equal((await studio.app.inject({ method: 'DELETE', url: resumed.endpoint, headers })).statusCode, 409);
  assert.equal(studio.store.get(resumed.id)?.status, 'queued');
  assert.ok(await stat(resumed.directory));

  assert.equal(studio.store.beginDeletion(removed.id), 'deleting');
  assert.equal((await studio.app.inject({ method: 'POST', url: removed.endpoint + '/resume', headers })).statusCode, 409);
  assert.equal((await studio.app.inject({ method: 'DELETE', url: removed.endpoint, headers })).statusCode, 200);
  assert.equal(studio.store.get(removed.id), undefined);
  assert.equal(mock.calls.length, 1);
});
