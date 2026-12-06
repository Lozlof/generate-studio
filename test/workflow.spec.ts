import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { findOnPath } from '../src/server/executables.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import {
  finalizePath, fixture, genjutsuPath, modelPath, providerFixture, providerOrigin, seedancePath, testCredential,
} from './provider-fixture.ts';

test('recasts a local clip, downloads it, and finds it after restart', async ({ page }, info) => {
  const port = 3400 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-browser-'));
  const upstream = providerFixture();
  const ffmpeg = await findOnPath('ffmpeg');
  const start = async () => {
    const studio = await createApp({
      password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), credential: testCredential, transport: upstream.transport, ffmpeg,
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
    await expect(page.getByRole('radio', { name: /^Genjutsu Light/ })).toBeChecked();
    await expect(page.getByText('Genjutsu Light / Object Swap', { exact: true })).toBeVisible();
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

    // Switch to Genjutsu: its rates and endpoint apply, and the browser remembers the choice.
    await page.getByRole('button', { name: 'New recast' }).click();
    await page.getByLabel('Source video file').setInputFiles(fixture('vertical.mp4'));
    await page.getByLabel('Reference image files').setInputFiles(fixture('reference.png'));
    await expect(page.getByRole('radio', { name: /^Genjutsu Light/ })).toBeChecked();
    await page.getByText('Genjutsu', { exact: true }).click();
    await expect(page.getByRole('radio', { name: /^Genjutsu 4–30 s/ })).toBeChecked();
    await expect(page.getByText('Genjutsu / Object Swap', { exact: true })).toBeVisible();
    await expect(page.getByText('MP4 · 4–30 seconds · 16+ FPS')).toBeHidden();
    await expect(page.getByText('≈$0.77', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Generate video' }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    const details = page.getByLabel('Job details');
    await expect(details.getByText('Genjutsu', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Job history' }).getByText(/Genjutsu · 480p · ≈\$0\.77/)).toBeVisible();
    expect(upstream.calls.filter(call => call.url.startsWith(providerOrigin + '/higgsfield/')).map(call => new URL(call.url).pathname))
      .toEqual([modelPath, genjutsuPath]);
    await page.reload();
    await expect(page.getByRole('radio', { name: /^Genjutsu 4–30 s/ })).toBeChecked();
    await expect(page.getByText('MP4 · 4–30 seconds · 16+ FPS')).toBeVisible();

    // Seedance 2.5: a prompt is required, the source audio is kept, and a 480p draft is finalized at 1080p as a new job.
    await page.getByText('Seedance 2.5', { exact: true }).click();
    await expect(page.getByText('MP4 · 4–30 seconds · 24+ FPS')).toBeVisible();
    await expect(page.getByText('Seedance 2.5 / Object Swap', { exact: true })).toBeVisible();
    await page.getByLabel('Source video file').setInputFiles(fixture('vertical.mp4'));
    await page.getByLabel('Reference image files').setInputFiles(fixture('reference.png'));
    await expect(page.getByRole('radio', { name: 'Keep source audio' })).toBeChecked();
    await expect(page.getByRole('button', { name: 'Generate video' })).toBeDisabled();
    await page.getByLabel(/^Prompt/).fill('Replace the shape in the video with the character in image 1.');
    await page.getByLabel('Draft preview').check();
    await expect(page.getByRole('radio', { name: '480p', exact: true })).toBeChecked();
    await expect(page.getByText('≈$0.69', { exact: true })).toBeVisible();
    await expect(page.getByText('Finalizing at 1080p later costs ≈$3.93 more.')).toBeVisible();
    await page.getByRole('button', { name: 'Generate video' }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    await expect(details.getByText('Draft (480p)')).toBeVisible();
    await expect(details.getByText('Keep source audio')).toBeVisible();
    await details.getByRole('button', { name: 'Finalize at 1080p (≈$3.93)' }).click();
    await expect(details.getByText('1080p final of a draft')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Job history' }).getByText(/Seedance · 1080p · ≈\$3\.93/)).toBeVisible();
    await details.getByRole('button', { name: 'View draft' }).click();
    await expect(details.getByRole('button', { name: 'View final' })).toBeVisible();
    expect(upstream.calls.filter(call => call.url.startsWith(providerOrigin + '/bytedance/')).map(call => new URL(call.url).pathname))
      .toEqual([seedancePath, finalizePath]);

    await page.getByRole('link', { name: 'Generate Studio' }).click();
    await expect(page).toHaveURL(origin + '/');
  } finally {
    await studio?.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
