import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { fixture, providerFixture, testCredential } from './provider-fixture.ts';

test('recasts a local clip, downloads it, and finds it after restart', async ({ page }, info) => {
  const port = 3400 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-browser-'));
  const upstream = providerFixture();
  const start = async () => {
    const studio = await createApp({
      password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), credential: testCredential, transport: upstream.transport,
    });
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    return studio;
  };
  let studio: Awaited<ReturnType<typeof start>> | undefined;
  try {
    studio = await start();
    await signInPage(page, origin);
    await page.goto(origin);
    await expect(page.getByRole('heading', { name: 'Tools', exact: true })).toBeVisible();
    await page.getByRole('main').getByRole('link', { name: /^Recast\b/ }).click();
    await expect(page).toHaveURL(origin + '/recast');
    await expect(page.getByRole('heading', { name: 'Recast', exact: true })).toBeVisible();
    await page.getByLabel('Source video file').setInputFiles(fixture('vertical.mp4'));
    await page.getByLabel('Reference image files').setInputFiles(fixture('reference.png'));
    await expect(page.getByLabel('Prompt')).toHaveValue('');
    await page.getByLabel('Prompt').fill('Replace the colored shape with the reference.');
    await expect(page.getByText('≈$0.37', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Generate video' }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    await expect(page.getByText('Replace the colored shape with the reference.')).toBeVisible();

    await page.reload();
    await page.getByRole('button', { name: /vertical\.mp4/ }).click();
    const video = page.getByLabel('Recast video preview');
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0);
    await video.evaluate((element: HTMLVideoElement) => { element.currentTime = 2; });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBe(2);

    const event = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download', exact: true }).click();
    const download = await event;
    expect(download.suggestedFilename()).toMatch(/^recast-[0-9a-f]{8}\.mp4$/);
    expect(await readFile(await download.path())).toEqual(await readFile(fixture('vertical.mp4')));

    await studio.app.close();
    studio = undefined;
    studio = await start();
    await page.reload();
    await page.getByRole('button', { name: /vertical\.mp4/ }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    expect(upstream.intents.size).toBe(1);

    await page.getByRole('link', { name: 'Generate Studio' }).click();
    await expect(page).toHaveURL(origin + '/');
  } finally {
    await studio?.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
