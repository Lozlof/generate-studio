import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { InjectOptions } from 'fastify';
import { createApp } from '../src/server/app.ts';
import { passwordIssue } from '../src/server/auth.ts';
import { parsePublicOrigin } from '../src/server/public-origin.ts';
import { loginRequest, signIn, testPassword } from './auth-fixture.ts';
import { uploadBuffer } from './upload-fixture.ts';
import { seedHistory } from './history-fixture.ts';
import { fixture, simulatedClock } from './provider-fixture.ts';

const origin = 'http://127.0.0.1:3000';
const anonymous = { host: new URL(origin).host, origin };
const sessionPattern = /^studio_session=v1\.[\w-]{43}\.[\w-]{43}; Path=\/; Max-Age=34560000; HttpOnly; SameSite=Lax$/;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-auth-'));
  const web = join(root, 'web');
  await mkdir(web);
  await writeFile(join(web, 'index.html'), '<!doctype html><title>Studio</title>');
  const clock = simulatedClock();
  let studio: Awaited<ReturnType<typeof createApp>> | undefined;
  const start = async (password = testPassword) => {
    await studio?.app.close();
    studio = await createApp({ dataDirectory: join(root, 'data'), webDirectory: web, origin, password, timing: clock });
    return studio;
  };
  t.after(async () => {
    await studio?.app.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, data: join(root, 'data'), clock, studio: await start(), start };
}

test('blocks every page, asset, API route and upload until the browser signs in', async t => {
  const { studio, data } = await setup(t);
  const { app } = studio;
  const seeded = await seedHistory(studio, data, 'recast', 'Private clip');
  const unauthorized = async (request: InjectOptions) => {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 401, String(request.url));
    assert.deepEqual(response.json(), { error: 'Sign in to the studio again.' });
  };

  await unauthorized({ url: '/api/config', headers: anonymous });
  await unauthorized({ url: seeded.endpoint, headers: anonymous });
  await unauthorized({ url: seeded.endpoint + '/media/source', headers: anonymous });
  await unauthorized({ url: '/api/content', headers: anonymous });
  await unauthorized({ method: 'DELETE', url: seeded.endpoint, headers: anonymous });

  const video = await readFile(fixture('vertical.mp4'));
  await unauthorized({ method: 'POST', url: '/api/uploads', headers: anonymous, payload: { size: video.length } });
  const upload = await uploadBuffer(app, { ...anonymous, cookie: await signIn(app, anonymous) }, video);
  await unauthorized({ url: '/api/uploads/' + upload, headers: anonymous });
  await unauthorized({
    method: 'PUT', url: '/api/uploads/' + upload + '?offset=0',
    headers: { ...anonymous, 'content-type': 'application/octet-stream' }, payload: video,
  });
  await unauthorized({
    method: 'PUT', url: '/api/jobs/' + randomUUID(), headers: anonymous,
    payload: { prompt: 'Swap the subject.', resolution: '480p', source: { upload, name: 'vertical.mp4' }, references: [] },
  });
  assert.deepEqual(studio.store.list().map(job => job.id), [seeded.id]);
  assert.deepEqual((await readdir(join(data, 'staging'))).filter(name => name !== seeded.id), []);
  assert.deepEqual(await readdir(join(data, 'uploads')), [upload + '.json', upload + '.upload'].sort());

  const page = await app.inject({ url: '/images', headers: anonymous });
  assert.equal(page.statusCode, 303);
  assert.equal(page.headers.location, '/login?next=%2Fimages');
  assert.equal((await app.inject({ url: '/', headers: anonymous })).headers.location, '/login?next=%2F');
  const asset = await app.inject({ url: '/assets/index.js', headers: anonymous });
  assert.equal(asset.statusCode, 303);
  assert.equal(asset.headers.location, '/login');

  const login = await app.inject({ url: '/login?next=/images', headers: anonymous });
  assert.equal(login.statusCode, 200);
  assert.match(String(login.headers['content-type']), /^text\/html/);
  assert.match(login.body, /Enter the password/);
  assert.match(login.body, /name="next" value="\/images"/);
  assert.equal(login.headers['cache-control'], 'no-store');
  assert.equal(login.headers['referrer-policy'], 'same-origin');
  const styles = await app.inject({ url: '/login.css', headers: anonymous });
  assert.equal(styles.statusCode, 200);
  assert.match(String(styles.headers['content-type']), /^text\/css/);
});

test('signs in with the password, renews the session, and survives restarts until the password changes', async t => {
  const { data, start } = await setup(t);
  let { app } = await start();

  const wrong = await app.inject(loginRequest(anonymous, 'not the right password'));
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.headers['set-cookie'], undefined);
  assert.match(wrong.body, /Incorrect password\./);

  const signedIn = await app.inject(loginRequest(anonymous, testPassword, '/images'));
  assert.equal(signedIn.statusCode, 303);
  assert.equal(signedIn.headers.location, '/images');
  assert.match(String(signedIn.headers['set-cookie']), sessionPattern);
  const cookie = String(signedIn.headers['set-cookie']).split(';')[0];
  const headers = { ...anonymous, cookie };

  assert.equal((await app.inject({ url: '/api/config', headers })).statusCode, 200);
  const page = await app.inject({ url: '/images', headers });
  assert.equal(page.statusCode, 200);
  assert.equal(String(page.headers['set-cookie']).split(';')[0], cookie);
  assert.match(String(page.headers['set-cookie']), sessionPattern);
  assert.equal((await app.inject({ url: '/api/config', headers })).headers['set-cookie'], undefined);
  const again = await app.inject({ url: '/login?next=/video-edit', headers });
  assert.equal(again.statusCode, 303);
  assert.equal(again.headers.location, '/video-edit');

  for (const next of ['//evil.example', 'https://evil.example', '/api/jobs', '/login']) {
    assert.equal((await app.inject(loginRequest(anonymous, testPassword, next))).headers.location, '/', next);
  }
  // Change the signature's first character, which always alters its bytes.
  const signatureStart = cookie.lastIndexOf('.') + 1;
  const tampered = cookie.slice(0, signatureStart) + (cookie[signatureStart] === 'A' ? 'B' : 'A') + cookie.slice(signatureStart + 1);
  assert.equal((await app.inject({ url: '/api/config', headers: { ...anonymous, cookie: tampered } })).statusCode, 401);
  // Flipping only the last character's spare bits decodes to the same signature, and must still be rejected.
  const base64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const respelled = cookie.slice(0, -1) + base64url[base64url.indexOf(cookie.at(-1)!) ^ 1];
  assert.equal((await app.inject({ url: '/api/config', headers: { ...anonymous, cookie: respelled } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/config', headers: { ...anonymous, cookie: 'studio_session=v1.forged.token' } })).statusCode, 401);
  assert.equal((await app.inject(loginRequest({ ...anonymous, origin: 'https://outside.example' }))).statusCode, 403);
  assert.equal((await stat(join(data, 'auth-salt'))).mode & 0o777, 0o600);

  ({ app } = await start());
  assert.equal((await app.inject({ url: '/api/config', headers })).statusCode, 200);
  assert.ok(await signIn(app, anonymous));

  ({ app } = await start('a different long passphrase'));
  assert.equal((await app.inject({ url: '/api/config', headers })).statusCode, 401);
  assert.equal((await app.inject(loginRequest(anonymous))).statusCode, 401);
});

test('locks sign-in for 15 minutes after ten incorrect passwords', async t => {
  const { studio: { app }, clock } = await setup(t);
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal((await app.inject(loginRequest(anonymous, 'wrong guess ' + attempt))).statusCode, 401);
  }
  const locked = await app.inject(loginRequest(anonymous));
  assert.equal(locked.statusCode, 429);
  assert.equal(locked.headers['set-cookie'], undefined);
  assert.equal(locked.headers['retry-after'], String(15 * 60));
  assert.match(locked.body, /Try again in 15 minutes\./);

  await clock.wait(15 * 60_000, new AbortController().signal);
  const restored = await app.inject(loginRequest(anonymous));
  assert.equal(restored.statusCode, 303);
  assert.match(String(restored.headers['set-cookie']), sessionPattern);
});

test('requires a studio password of at least 12 characters', async t => {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-auth-password-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.match(passwordIssue(undefined)!, /Set STUDIO_PASSWORD in \.env/);
  assert.match(passwordIssue('a'.repeat(11))!, /at least 12 characters/);
  assert.equal(passwordIssue('a'.repeat(12)), undefined);
  for (const password of ['', 'a'.repeat(11)]) {
    await assert.rejects(createApp({ dataDirectory: root, origin, password }), /STUDIO_PASSWORD/);
  }
});

test('accepts the configured public address and limits its session cookie to HTTPS', async t => {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-public-'));
  const web = join(root, 'web');
  await mkdir(web);
  await writeFile(join(web, 'index.html'), '<!doctype html><title>Studio</title>');
  const { app } = await createApp({
    dataDirectory: join(root, 'data'), webDirectory: web, origin, password: testPassword,
    publicOrigin: 'https://studio.example.com/', timing: simulatedClock(),
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const remote = { host: 'studio.example.com', origin: 'https://studio.example.com' };

  const page = await app.inject({ url: '/images', headers: remote });
  assert.equal(page.statusCode, 303);
  assert.equal(page.headers.location, '/login?next=%2Fimages');
  assert.equal((await app.inject({ url: '/api/config', headers: remote })).statusCode, 401);

  const signedIn = await app.inject(loginRequest(remote, testPassword, '/images'));
  assert.equal(signedIn.statusCode, 303);
  assert.match(String(signedIn.headers['set-cookie']), /; HttpOnly; SameSite=Lax; Secure$/);
  const headers = { ...remote, cookie: String(signedIn.headers['set-cookie']).split(';')[0] };
  assert.equal((await app.inject({ url: '/api/config', headers })).statusCode, 200);
  assert.match(String((await app.inject({ url: '/images', headers })).headers['set-cookie']), /; Secure$/);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/jobs/' + randomUUID(), headers })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/jobs/' + randomUUID(),
    headers: { ...headers, origin: 'http://studio.example.com' } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/config', headers: { ...headers, host: 'other.example.com' } })).statusCode, 403);

  const local = await app.inject(loginRequest(anonymous));
  assert.equal(local.statusCode, 303);
  assert.doesNotMatch(String(local.headers['set-cookie']), /Secure/);
});

test('rejects a public address that is not a bare HTTPS origin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-public-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(parsePublicOrigin(undefined), {});
  assert.deepEqual(parsePublicOrigin(' '), {});
  assert.deepEqual(parsePublicOrigin('https://Studio.Example.com'), { origin: 'https://studio.example.com' });
  for (const value of [
    'studio.example.com', 'http://studio.example.com', 'https://studio.example.com/studio', 'https://studio.example.com/?q=1',
    'https://studio.example.com/#top', 'https://user:secret@studio.example.com', 'https://localhost', 'https://127.0.0.1',
    'https://[::1]', 'https://studio',
  ]) {
    assert.match(parsePublicOrigin(value).issue ?? '', /PUBLIC_ORIGIN/, value);
    await assert.rejects(createApp({ dataDirectory: root, origin, password: testPassword, publicOrigin: value }), /PUBLIC_ORIGIN/);
  }
});
