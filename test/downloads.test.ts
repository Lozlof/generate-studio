import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { checksumFor, verifyChecksum } from '../scripts/yt-dlp.ts';
import { createApp } from '../src/server/app.ts';
import { ytDlpArguments } from '../src/server/download-worker.ts';
import { downloadLimits } from '../src/shared/downloads.ts';
import { signIn, testPassword } from './auth-fixture.ts';
import { fixture, simulatedClock } from './provider-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const base = '/api/downloads/jobs';
const fake = resolve('test/fake-yt-dlp.ts');

type Studio = Awaited<ReturnType<typeof createApp>>;

async function setup(t: TestContext, { ytDlp = true, maxBytes }: { ytDlp?: boolean; maxBytes?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-downloads-'));
  const log = join(root, 'yt-dlp.log');
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  let studio: Studio | undefined;
  const start = async () => {
    studio = await createApp({
      password: testPassword, dataDirectory: join(root, 'data'), origin, timing: simulatedClock(),
      ytDlp: ytDlp ? [process.execPath, fake, '--log', log] : undefined, downloadMaxBytes: maxBytes,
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
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { pid: number; args?: string[]; helper?: number });
  return { root, data: join(root, 'data'), headers, start, close, calls, studio: await start() };
}

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting, last value: ' + JSON.stringify(value));
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function submit(studio: Studio, headers: Record<string, string>, url: string, id = randomUUID()) {
  return studio.app.inject({ method: 'PUT', url: base + '/' + id, headers, payload: { url } });
}

test('downloads a video with fixed yt-dlp arguments and saves it to the job and Content', async t => {
  const { studio, data, headers, calls } = await setup(t);
  const { app, downloadWorker, store } = studio;
  const config = (await app.inject({ url: '/api/downloads/config', headers })).json();
  assert.deepEqual(config, { configured: true, version: '2099.01.01', limits: downloadLimits });

  const id = randomUUID();
  const url = 'https://video.example/ok?v=1';
  const created = await submit(studio, headers, url, id);
  assert.equal(created.statusCode, 202);
  await downloadWorker?.kick();

  const job = (await app.inject({ url: base + '/' + id, headers })).json();
  assert.equal(job.status, 'ready');
  assert.equal(job.title, 'Test "clip" / one');
  assert.equal(job.progress, 1);
  assert.equal(job.url, url);
  assert.equal(job.output.name, 'Test "clip" - one.mp4');
  assert.deepEqual(job.output.info, { seconds: 5, width: 480, height: 854 });
  const video = await readFile(fixture('vertical.mp4'));
  assert.equal(job.bytes, video.length);

  const directory = join(data, 'download-jobs', id);
  assert.deepEqual(await readdir(directory), ['result.mp4']);
  const [call] = await calls();
  assert.deepEqual(call.args, ytDlpArguments(url, directory, downloadLimits.maxBytes));
  assert.deepEqual(call.args?.slice(-2), ['--', url]);

  const media = await app.inject({ url: job.output.url, headers });
  assert.equal(media.statusCode, 200);
  assert.deepEqual(media.rawPayload, video);
  const attachment = await app.inject({ url: job.output.downloadUrl, headers });
  assert.match(String(attachment.headers['content-disposition']), /^attachment; filename=/);
  assert.match(String(attachment.headers['content-disposition']), /one\.mp4/);

  const content = (await app.inject({ url: '/api/content', headers })).json();
  assert.equal(content.length, 1);
  assert.equal(content[0].kind, 'downloads');
  assert.equal(content[0].name, 'Test "clip" - one.mp4');
  assert.deepEqual((await app.inject({ url: content[0].url, headers })).rawPayload, video);

  const again = await submit(studio, headers, 'https://video.example/other', id);
  assert.equal(again.statusCode, 202);
  assert.equal(again.json().url, url);
  assert.equal(store.downloads.list().length, 1);
});

test('rejects invalid links and asks for yt-dlp when it is missing', async t => {
  const { studio, headers, calls } = await setup(t);
  for (const url of ['', 'not a link', 'ftp://video.example/clip', 'https://user:secret@video.example/clip', 'https://video.example/' + 'a'.repeat(2048), 42]) {
    const response = await studio.app.inject({ method: 'PUT', url: base + '/' + randomUUID(), headers, payload: { url } });
    assert.equal(response.statusCode, 400, String(url));
  }
  assert.equal((await studio.app.inject({ method: 'PUT', url: base + '/not-an-id', headers, payload: { url: 'https://video.example/ok' } })).statusCode, 400);
  assert.deepEqual(studio.store.downloads.list(), []);
  assert.deepEqual(await calls(), []);

  const missing = await setup(t, { ytDlp: false });
  assert.equal((await missing.studio.app.inject({ url: '/api/downloads/config', headers: missing.headers })).json().configured, false);
  const refused = await submit(missing.studio, missing.headers, 'https://video.example/ok');
  assert.equal(refused.statusCode, 503);
  assert.match(refused.json().error, /npm run yt-dlp:install/);
});

test('reports yt-dlp errors, skipped videos, unusable files and oversized downloads', async t => {
  const { studio, data, headers } = await setup(t);
  const cases = [
    ['/error', /^yt-dlp: \[generic\] Unsupported URL: https:\/\/video\.example\/error$/],
    ['/skip', /did not save a video/],
    ['/not-mp4', /not a playable MP4/],
    ['/webm', /did not produce an MP4/],
  ] as const;
  for (const [path, issue] of cases) {
    const id = randomUUID();
    assert.equal((await submit(studio, headers, 'https://video.example' + path, id)).statusCode, 202);
    await studio.downloadWorker?.kick();
    const job = studio.store.downloads.get(id);
    assert.equal(job?.status, 'failed', path);
    assert.match(job?.issue ?? '', issue);
    assert.deepEqual(await readdir(join(data, 'download-jobs', id)), [], path);
  }
  assert.deepEqual((await studio.app.inject({ url: '/api/content', headers })).json(), []);

  const small = await setup(t, { maxBytes: 1000 });
  const id = randomUUID();
  await submit(small.studio, small.headers, 'https://video.example/ok', id);
  await small.studio.downloadWorker?.kick();
  assert.match(small.studio.store.downloads.get(id)?.issue ?? '', /larger than 2 GB/);
});

test('deleting a running download stops yt-dlp and its helpers and removes its files', async t => {
  const { studio, data, headers, calls } = await setup(t);
  const id = randomUUID();
  await submit(studio, headers, 'https://video.example/hang', id);
  const [, helper] = await until(calls, entries => entries.some(entry => entry.helper));
  assert.equal(studio.store.downloads.get(id)?.status, 'downloading');
  assert.ok(alive(helper.pid) && alive(helper.helper!));

  const deleted = await studio.app.inject({ method: 'DELETE', url: base + '/' + id, headers });
  assert.equal(deleted.statusCode, 200);
  assert.equal(studio.store.downloads.get(id), undefined);
  assert.deepEqual(await readdir(join(data, 'download-jobs')), []);
  await until(() => alive(helper.pid) || alive(helper.helper!), running => !running);
  assert.deepEqual((await studio.app.inject({ url: '/api/content', headers })).json(), []);

  const waiting = randomUUID();
  studio.store.downloads.insert({ id: waiting, createdAt: new Date().toISOString(), status: 'pending', url: 'https://video.example/ok' });
  assert.equal((await studio.app.inject({ method: 'DELETE', url: base + '/' + waiting, headers })).statusCode, 200);
  assert.equal(studio.store.downloads.get(waiting), undefined);
});

test('resumes a download interrupted by a restart', async t => {
  const setupResult = await setup(t);
  const { data, headers, start, close, calls } = setupResult;
  let { studio } = setupResult;
  const id = randomUUID();
  await submit(studio, headers, 'https://video.example/hang', id);
  const [first] = await until(calls, entries => entries.some(entry => entry.helper));
  await close();
  assert.equal(alive(first.pid), false);
  assert.deepEqual(await readdir(join(data, 'download-jobs', id)), ['download.mp4.part']);

  studio = await start();
  assert.equal(studio.store.downloads.get(id)?.status, 'downloading');
  await studio.recover();
  await until(() => studio.store.downloads.get(id)?.status, status => status === 'ready');
  assert.equal(studio.store.downloads.get(id)?.title, 'Resumed clip');
  assert.deepEqual(await readdir(join(data, 'download-jobs', id)), ['result.mp4']);
});

test('accepts a yt-dlp release binary only when its SHA-256 matches', () => {
  const sums = [
    'a'.repeat(64) + '  yt-dlp',
    '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae  yt-dlp_linux',
  ].join('\n');
  assert.equal(checksumFor(sums, 'yt-dlp_linux'), '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae');
  assert.equal(checksumFor(sums, 'yt-dlp_macos'), undefined);
  verifyChecksum(new TextEncoder().encode('foo'), sums, 'yt-dlp_linux');
  assert.throws(() => verifyChecksum(new TextEncoder().encode('bar'), sums, 'yt-dlp_linux'), /does not match/);
  assert.throws(() => verifyChecksum(new TextEncoder().encode('foo'), sums, 'yt-dlp_macos'), /do not list/);
});
