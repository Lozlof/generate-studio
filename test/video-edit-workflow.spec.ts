import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { fixture, simulatedClock } from './provider-fixture.ts';
import { runwayFixture, runwayKey, runwaySubmit } from './runway-fixture.ts';

test('runs a keyframe-guided video edit and opens its saved MP4 after restart', async ({ page }, info) => {
  const port = 3440 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-edit-browser-'));
  const runway = runwayFixture();
  const start = async () => {
    const studio = await createApp({
      password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), runwayCredential: runwayKey,
      runwayTransport: runway.transport, timing: simulatedClock(),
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
    await page.getByRole('main').getByRole('link', { name: /^Video Edit\b/ }).click();
    await expect(page).toHaveURL(origin + '/video-edit');
    await expect(page.getByRole('heading', { name: 'Video Edit', exact: true })).toBeVisible();
    const moderation = page.getByLabel('Public figure moderation');
    await expect(moderation).toHaveValue('low');
    await expect(moderation).toHaveAccessibleDescription(/Low is less strict about recognizable public figures/);
    await moderation.selectOption('auto');
    const run = page.getByRole('button', { name: 'Run edit' });
    await expect(run).toBeDisabled();
    await page.getByLabel('Source video file').setInputFiles(fixture('vertical.mp4'));
    await expect(page.getByText('≈$1.40', { exact: true })).toBeVisible();
    await page.getByLabel('Prompt').fill('Paint a sponsor URL on the wall. Keep the camera movement.');
    await page.getByLabel('Keyframe image files').setInputFiles(fixture('flux-reference.png'));
    await expect(run).toBeDisabled();

    const source = page.getByLabel('Source video preview');
    await source.evaluate((video: HTMLVideoElement) => { video.currentTime = 2; });
    await expect.poll(() => source.evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(2);
    await page.getByRole('button', { name: 'Use playhead for keyframe 1' }).click();
    const timestamp = page.getByLabel('Keyframe 1 timestamp (seconds)');
    await expect(timestamp).toHaveValue('2');
    await timestamp.fill('5');
    await expect(run).toBeDisabled();
    await timestamp.fill('2');
    await expect(run).toBeEnabled();
    await run.click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: 'flux-reference.png' })).toBeVisible();
    await expect(page.getByText('Runway charge')).toBeVisible();

    await studio.app.close();
    studio = undefined;
    studio = await start();
    await page.reload();
    await page.getByRole('button', { name: /vertical\.mp4/ }).click();
    await expect(page.getByRole('complementary', { name: 'Job details' }).getByText('Auto', { exact: true })).toBeVisible();
    const result = page.getByLabel('Edited video preview');
    await expect.poll(() => result.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download', exact: true }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toMatch(/^edit-[0-9a-f]{8}\.mp4$/);
    expect(await readFile(await download.path())).toEqual(await readFile(fixture('vertical.mp4')));
    expect(runway.calls.filter(call => call.url === runwaySubmit).map(call => call.body)).toEqual([{
      model: 'aleph2', videoUri: 'runway://asset/1', outputFormat: 'mp4',
      promptText: 'Paint a sponsor URL on the wall. Keep the camera movement.',
      keyframes: [{ uri: 'runway://asset/2', seconds: 2 }],
      contentModeration: { publicFigureThreshold: 'auto' },
    }]);
    await page.getByRole('button', { name: 'New edit' }).click();
    await expect(moderation).toHaveValue('low');
  } finally {
    await studio?.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
