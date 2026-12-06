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
import { hotapiFixture, hotapiKey, hotapiOrigin, minimaxPath } from './hotapi-fixture.ts';

test('recasts a local clip, downloads it, and finds it after restart', async ({ page }, info) => {
  const port = 3400 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-browser-'));
  const upstream = providerFixture();
  const hotapi = hotapiFixture();
  const ffmpeg = await findOnPath('ffmpeg');
  const start = async () => {
    const studio = await createApp({
      password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), credential: testCredential, transport: upstream.transport, ffmpeg,
      hotapiCredential: hotapiKey, hotapiTransport: hotapi.transport,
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

    // MiniMax H3 Recast, under HotAPI: a mode instead of a resolution, and a prompt that tags each person once there are two.
    await page.getByRole('button', { name: 'New recast' }).click();
    await expect(page.getByRole('group', { name: 'Higgsfield', exact: true }).getByRole('radio')).toHaveCount(3);
    await expect(page.getByRole('group', { name: 'HotAPI', exact: true }).getByRole('radio')).toHaveCount(1);
    await page.getByText('MiniMax H3 Recast', { exact: true }).click();
    await expect(page.getByRole('radio', { name: /^MiniMax H3 Recast/ })).toBeChecked();
    await expect(page.getByText('MiniMax H3 Recast / Character Recast', { exact: true })).toBeVisible();
    await expect(page.getByText('MP4 · 5–16 seconds · up to 25 MB')).toBeVisible();
    await expect(page.getByRole('group', { name: 'Output resolution' })).toHaveCount(0);
    await expect(page.getByRole('radio', { name: /^Normal/ })).toBeChecked();
    await page.getByLabel('Source video file').setInputFiles(fixture('vertical.mp4'));
    await page.getByLabel('Reference image files').setInputFiles([fixture('reference.png'), fixture('reference.jpg')]);
    await expect(page.getByText('2 / 3', { exact: true })).toBeVisible();
    await expect(page.getByText('≈$0.10', { exact: true })).toBeVisible();
    await page.getByText('Planner', { exact: true }).click();
    await expect(page.getByText('≈$0.50', { exact: true })).toBeVisible();
    await expect(page.getByText(/name each one in the prompt, in order: <Character1>, <Character2>/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Generate video' })).toBeDisabled();
    await page.getByLabel(/^Prompt/).fill('Replace <Character1> with the person in image 1 and <Character2> with the person in image 2.');
    await expect(page.getByText(/name each one in the prompt/)).toBeHidden();
    await page.getByRole('button', { name: 'Generate video' }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    await expect(details.getByText('Planner · whole body')).toBeVisible();
    await expect(details.getByText('$0.60', { exact: true })).toBeVisible();
    await expect(details.getByText(/HotAPI task/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Job history' }).getByText(/MiniMax · Planner · ≈\$0\.50/)).toBeVisible();
    const minimax = hotapi.calls.filter(call => call.url === hotapiOrigin + minimaxPath);
    expect(minimax.map(call => (call.body as { mode: string }).mode)).toEqual(['planner']);

    await page.getByRole('link', { name: 'Generate Studio' }).click();
    await expect(page).toHaveURL(origin + '/');
  } finally {
    await studio?.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
