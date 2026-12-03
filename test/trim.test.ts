import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createApp } from '../src/server/app.ts';
import { findOnPath } from '../src/server/executables.ts';
import { inspectEditVideo } from '../src/server/media.ts';
import { ffmpegArguments } from '../src/server/trim-worker.ts';
import type { ContentItem } from '../src/shared/content.ts';
import { signIn, testPassword } from './auth-fixture.ts';
import { fixture, simulatedClock } from './provider-fixture.ts';
import { uploadRef } from './upload-fixture.ts';

const run = promisify(execFile);
const origin = 'http://127.0.0.1:3000';
const base = '/api/trim/jobs';
const ffmpeg = await findOnPath('ffmpeg');

type Studio = Awaited<ReturnType<typeof createApp>>;

async function setup(t: TestContext, { withFfmpeg = true } = {}) {
  if (!ffmpeg) throw new Error('These tests need ffmpeg on the PATH.');
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-trim-'));
  const data = join(root, 'data');
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  let studio: Studio | undefined;
  const start = async () => {
    studio = await createApp({ password: testPassword, dataDirectory: data, origin, timing: simulatedClock(), ffmpeg: withFfmpeg ? ffmpeg : undefined });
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
  return { root, data, headers, start, close, studio: await start() };
}

function submit(studio: Studio, headers: Record<string, string>, payload: object, id = randomUUID()) {
  return studio.app.inject({ method: 'PUT', url: base + '/' + id, headers, payload });
}

async function trimmed(studio: Studio, headers: Record<string, string>, payload: object) {
  const id = randomUUID();
  const response = await submit(studio, headers, payload, id);
  assert.equal(response.statusCode, 202, response.body);
  await studio.trimWorker?.kick();
  return (await studio.app.inject({ url: base + '/' + id, headers })).json();
}

const contentItems = async (studio: Studio, headers: Record<string, string>) =>
  (await studio.app.inject({ url: '/api/content', headers })).json() as ContentItem[];

test('trims an upload frame-accurately to an H.264 MP4 saved as an artifact', async t => {
  const { studio, data, headers } = await setup(t);
  const source = await uploadRef(studio.app, headers, 'vertical.mp4');
  const job = await trimmed(studio, headers, { source, start: 1, end: 3 });
  assert.equal(job.status, 'ready', job.issue);
  assert.equal(job.output.name, 'vertical (1.0s–3.0s).mp4');
  assert.ok(Math.abs(job.output.info.seconds - 2) < 0.1, String(job.output.info.seconds));
  assert.deepEqual([job.output.info.width, job.output.info.height], [480, 854]);
  assert.equal(job.sourceName, 'vertical.mp4');
  assert.deepEqual([job.start, job.end], [1, 3]);

  const directory = join(data, 'trim-jobs', job.id);
  assert.deepEqual((await readdir(directory)).sort(), ['result.mp4', 'source.mp4']);
  await inspectEditVideo(join(directory, 'result.mp4'), false);
  const media = await studio.app.inject({ url: job.output.url, headers });
  assert.equal(media.statusCode, 200);
  assert.deepEqual(media.rawPayload, await readFile(join(directory, 'result.mp4')));
  assert.match(String((await studio.app.inject({ url: job.output.downloadUrl, headers })).headers['content-disposition']), /^attachment;/);

  const items = await contentItems(studio, headers);
  assert.deepEqual(items.map(item => item.kind + ':' + item.name).sort(), ['artifacts:vertical (1.0s–3.0s).mp4', 'uploads:vertical.mp4']);
});

test('trims a Content video through a hard link that outlives the Content item', async t => {
  const { studio, data, headers } = await setup(t);
  await trimmed(studio, headers, { source: await uploadRef(studio.app, headers, 'vertical.mp4', 'Clip.mp4'), start: 0, end: 1 });
  const [upload] = (await contentItems(studio, headers)).filter(item => item.kind === 'uploads');

  const job = await trimmed(studio, headers, { source: { content: upload.id }, start: 0.5, end: 4.5 });
  assert.equal(job.status, 'ready', job.issue);
  assert.equal(job.output.name, 'Clip (0.5s–4.5s).mp4');
  const linked = await stat(join(data, 'trim-jobs', job.id, 'source.mp4'));
  assert.equal(linked.ino, (await stat(join(data, 'content', 'uploads', upload.id + '.mp4'))).ino);
  const items = await contentItems(studio, headers);
  assert.equal(items.filter(item => item.kind === 'uploads').length, 1);
  assert.equal(items.filter(item => item.kind === 'artifacts').length, 2);

  assert.equal((await studio.app.inject({ method: 'DELETE', url: '/api/content/' + upload.id, headers })).statusCode, 200);
  const source = await studio.app.inject({ url: job.source.url, headers });
  assert.equal(source.statusCode, 200);
  assert.deepEqual(source.rawPayload, await readFile(fixture('vertical.mp4')));
});

test('accepts MOV sources and tone-maps HDR video', async t => {
  const { root, studio, data, headers } = await setup(t);
  const mov = join(root, 'phone.mov');
  const hlg = join(root, 'hdr.mp4');
  await run(ffmpeg!, ['-v', 'error', '-i', fixture('vertical.mp4'), '-c', 'copy', '-f', 'mov', mov]);
  await run(ffmpeg!, ['-v', 'error', '-i', fixture('vertical.mp4'), '-c', 'copy', '-color_trc', 'arib-std-b67', '-color_primaries', 'bt2020', '-colorspace', 'bt2020nc', hlg]);

  const phone = await trimmed(studio, headers, { source: await uploadRef(studio.app, headers, await readFile(mov), 'IMG_0001.MOV'), start: 2, end: 4 });
  assert.equal(phone.status, 'ready', phone.issue);
  assert.equal(phone.output.name, 'IMG_0001 (2.0s–4.0s).mp4');
  assert.ok((await readdir(join(data, 'trim-jobs', phone.id))).includes('source.mov'));
  assert.ok((await contentItems(studio, headers)).some(item => item.name === 'IMG_0001.MOV' && item.contentType === 'video/quicktime'));

  const hdr = await trimmed(studio, headers, { source: await uploadRef(studio.app, headers, await readFile(hlg), 'hdr.mp4'), start: 0, end: 2 });
  assert.equal(hdr.status, 'ready', hdr.issue);
  const probe = await run(ffmpeg!.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,color_transfer',
    '-of', 'csv=p=0', join(data, 'trim-jobs', hdr.id, 'result.mp4')]);
  assert.equal(probe.stdout.trim(), 'h264,bt709');

  const plain = ffmpegArguments('source.mp4', 1, 3.5, 'out.mp4', false);
  assert.deepEqual(plain, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', '1.000', '-i', 'source.mp4', '-t', '2.500',
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', 'out.mp4',
  ]);
  const toneMapped = ffmpegArguments('source.mp4', 1, 3.5, 'out.mp4', true);
  assert.match(toneMapped[toneMapped.indexOf('-vf') + 1], /^zscale=t=linear.*tonemap=tonemap=hable.*,scale=trunc/);
});

test('refuses invalid ranges and sources and reuses a submitted job', async t => {
  const { studio, data, headers } = await setup(t);
  const refused = async (payload: object, issue: RegExp, status = 400) => {
    const response = await submit(studio, headers, payload);
    assert.equal(response.statusCode, status, response.body);
    assert.match(response.json().error, issue);
  };
  const video = () => uploadRef(studio.app, headers, 'vertical.mp4');
  await refused({ source: await video(), start: -1, end: 2 }, /within the video/);
  await refused({ source: await video(), start: 1, end: 10 }, /within the video/);
  await refused({ source: await video(), start: 1, end: 1.2 }, /half a second/);
  await refused({ source: await video(), start: '1', end: 2 }, /start and end time/);
  await refused({ start: 0, end: 2 }, /Upload a video or choose one/);
  await refused({ source: { content: randomUUID() }, start: 0, end: 2 }, /no longer available/);
  await refused({ source: await uploadRef(studio.app, headers, 'reference.png'), start: 0, end: 2 }, /MP4, MOV, or WebM/);

  const still = randomUUID();
  await copyFile(fixture('reference.png'), join(data, 'content', 'uploads', still + '.png'));
  studio.store.content.commit([{ id: still, kind: 'uploads', name: 'still.png', contentType: 'image/png', createdAt: new Date().toISOString(), status: 'ready', file: still + '.png' }], () => {});
  await refused({ source: { content: still }, start: 0, end: 2 }, /Choose a video from Content/);
  assert.deepEqual(studio.store.trims.list(), []);
  assert.deepEqual(await readdir(join(data, 'trim-staging')), []);

  const id = randomUUID();
  const first = await submit(studio, headers, { source: await video(), start: 0, end: 2 }, id);
  const again = await submit(studio, headers, { source: { content: still }, start: 1, end: 4 }, id);
  assert.equal(again.statusCode, 202);
  assert.deepEqual([again.json().start, again.json().end], [first.json().start, first.json().end]);
  assert.equal(studio.store.trims.list().length, 1);
});

test('asks for ffmpeg when it is missing', async t => {
  const { studio, headers } = await setup(t, { withFfmpeg: false });
  assert.equal((await studio.app.inject({ url: '/api/trim/config', headers })).json().configured, false);
  const response = await submit(studio, headers, { source: await uploadRef(studio.app, headers, 'vertical.mp4'), start: 0, end: 2 });
  assert.equal(response.statusCode, 503);
  assert.match(response.json().error, /Install ffmpeg/);
});

test('runs an interrupted trim again after a restart', async t => {
  const { data, headers, start, close } = await setup(t);
  await close();
  const id = randomUUID();
  const directory = join(data, 'trim-jobs', id);
  await mkdir(directory, { recursive: true });
  await copyFile(fixture('vertical.mp4'), join(directory, 'source.mp4'));
  await writeFile(join(directory, 'result.part.mp4'), 'stale partial output');
  let studio = await start();
  studio.store.trims.insert({
    id, createdAt: new Date().toISOString(), status: 'trimming', progress: 0.4, start: 1, end: 2.5, uploaded: false,
    source: { name: 'Interrupted.mp4', file: 'source.mp4', contentType: 'video/mp4' }, sourceInfo: { seconds: 5, width: 480, height: 854 },
  });
  await close();
  studio = await start();
  await studio.recover();
  await studio.trimWorker?.kick();
  const job = (await studio.app.inject({ url: base + '/' + id, headers })).json();
  assert.equal(job.status, 'ready', job.issue);
  assert.ok(Math.abs(job.output.info.seconds - 1.5) < 0.1);
  assert.deepEqual((await readdir(directory)).sort(), ['result.mp4', 'source.mp4']);
});
