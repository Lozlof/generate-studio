import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { uploadChunkBytes } from '../src/shared/uploads.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { fixture, providerFixture, testCredential } from './provider-fixture.ts';

/** vertical.mp4 followed by a padding box, so the clip spans more than one upload chunk. */
async function paddedClip() {
  const padding = Buffer.alloc(uploadChunkBytes + 1024 * 1024);
  padding.writeUInt32BE(padding.length, 0);
  padding.write('free', 4, 'latin1');
  return Buffer.concat([await readFile(fixture('vertical.mp4')), padding]);
}

test('uploads a clip in chunks and resumes after a dropped chunk', async ({ page }, info) => {
  const port = 3520 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-upload-'));
  const studio = await createApp({
    password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), credential: testCredential,
    transport: providerFixture().transport,
  });
  try {
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    const clip = await paddedClip();
    let dropped = 0;
    await page.route(url => url.pathname.startsWith('/api/uploads/') && url.searchParams.get('offset') === String(uploadChunkBytes),
      route => dropped++ ? route.continue() : route.abort('connectionreset'));

    await signInPage(page, origin);
    await page.goto(origin + '/recast');
    await page.getByLabel('Source video file').setInputFiles({ name: 'padded.mp4', mimeType: 'video/mp4', buffer: clip });
    await page.getByLabel('Reference image files').setInputFiles(fixture('reference.png'));
    await page.getByLabel('Prompt').fill('Replace the colored shape with the reference.');
    await expect(page.getByText('≈$0.37', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Generate video' }).click();
    await expect(page.getByRole('button', { name: /^Uploading \d+%…$/ })).toBeVisible();
    // Saving the result can take a few seconds while the other browser tests run alongside.
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible({ timeout: 20_000 });
    expect(dropped).toBe(2);

    const [job] = await (await page.request.get(origin + '/api/jobs')).json() as { id: string }[];
    const source = await page.request.get(origin + '/api/jobs/' + job.id + '/media/source');
    expect(Buffer.from(await source.body()).equals(clip)).toBe(true);
    expect(await readdir(join(dataDirectory, 'uploads'))).toEqual([]);
  } finally {
    await studio.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
