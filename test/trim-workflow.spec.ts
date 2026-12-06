import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { findOnPath } from '../src/server/executables.ts';
import { inspectEditVideo } from '../src/server/media.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { fixture } from './provider-fixture.ts';

test('trims an upload with the handles and fields, then trims a Content video', async ({ page }, info) => {
  const port = 3560 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-trim-'));
  const studio = await createApp({
    password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), ffmpeg: await findOnPath('ffmpeg'),
  });
  try {
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    await signInPage(page, origin);
    await page.getByRole('main').getByRole('link', { name: /^Trim\b/ }).click();
    await expect(page).toHaveURL(origin + '/trim');
    await expect(page.getByRole('heading', { name: 'Trim', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save trim' })).toBeDisabled();

    await page.getByLabel('Source video file').setInputFiles(fixture('vertical.mp4'));
    const start = page.getByRole('spinbutton', { name: 'Start' });
    const end = page.getByRole('spinbutton', { name: 'End' });
    await expect(start).toHaveValue('0');
    await expect.poll(async () => Number(await end.inputValue())).toBeCloseTo(5, 0);
    await expect(page.locator('.trim-filmstrip img')).toHaveCount(10);
    await expect.poll(() => page.locator(".trim-filmstrip img").evaluateAll((images: HTMLImageElement[]) => images.every(image => image.naturalWidth > 0))).toBe(true);

    // Drag the end handle left by about a third of the bar.
    await page.getByRole('slider', { name: 'Trim end' }).scrollIntoViewIfNeeded();
    const bar = (await page.getByTestId('trim-bar').boundingBox())!;
    const handle = (await page.getByRole('slider', { name: 'Trim end' }).boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(bar.x + bar.width * 0.66, handle.y + handle.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => Number(await end.inputValue())).toBeLessThan(3.6);
    await expect.poll(async () => Number(await end.inputValue())).toBeGreaterThan(3);

    await page.getByRole('slider', { name: 'Trim start' }).press('ArrowRight');
    await expect(start).toHaveValue('0.1');
    await page.getByRole('slider', { name: 'Trim start' }).press('Shift+ArrowRight');
    await expect(start).toHaveValue('1.1');

    await start.fill('1');
    await end.fill('0.2');
    await expect(page.getByRole('alert')).toHaveText('Select at least half a second.');
    await end.fill('3');
    await expect(page.getByLabel('Trim settings').getByText('2s', { exact: true })).toBeVisible();
    const fits = page.getByRole('group', { name: 'Fits' });
    await expect(fits.getByText(/Genjutsu Light/)).toContainText('does not fit');
    await expect(fits.getByText(/Genjutsu 4–30/)).toContainText('does not fit');
    await expect(fits.getByText(/MiniMax H3 Recast 5–16/)).toContainText('does not fit');
    await expect(fits.getByText(/Video Edit/)).toContainText('fits');
    await expect(page.getByRole('slider', { name: 'Trim end' })).toHaveAttribute('aria-valuetext', '0:03.0');

    const source = page.getByLabel('Source video preview');
    await page.getByRole('button', { name: 'Play selection' }).click();
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
    await expect.poll(() => source.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(1.05);
    await page.getByRole('button', { name: 'Pause' }).click();

    await page.getByRole('button', { name: 'Save trim' }).click();
    const download = page.getByRole('link', { name: 'Download', exact: true });
    await expect(download).toBeVisible({ timeout: 20_000 });
    const details = page.getByLabel('Job details');
    await expect(details.getByText('0:01.0 – 0:03.0')).toBeVisible();
    const result = page.getByLabel('Trimmed video preview');
    await expect.poll(() => result.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
    expect(await result.evaluate((video: HTMLVideoElement) => video.duration)).toBeCloseTo(2, 0);

    const event = page.waitForEvent('download');
    await download.click();
    const file = await event;
    expect(file.suggestedFilename()).toBe('vertical (1.0s–3.0s).mp4');
    expect((await inspectEditVideo(await file.path(), false)).seconds).toBeCloseTo(2, 0);

    await page.goto(origin + '/content');
    await expect(page.getByRole('region', { name: 'Artifacts' }).getByRole('button', { name: 'Preview vertical (1.0s–3.0s).mp4' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Uploads' }).getByRole('button', { name: 'Preview vertical.mp4' })).toBeVisible();

    await page.goto(origin + '/trim');
    await page.getByRole('button', { name: 'Choose from Content' }).click();
    const picker = page.getByRole('dialog', { name: 'Choose from Content' });
    await expect(picker.getByRole('region', { name: 'Artifacts' }).getByRole('button', { name: 'Choose vertical (1.0s–3.0s).mp4' })).toBeVisible();
    await picker.getByRole('region', { name: 'Uploads' }).getByRole('button', { name: 'Choose vertical.mp4' }).click();
    await expect(picker).toBeHidden();
    await expect.poll(async () => Number(await end.inputValue())).toBeCloseTo(5, 0);
    await start.fill('0.5');
    await end.fill('4.5');
    await expect(fits.getByText(/Genjutsu Light/)).not.toContainText('does not fit');
    await expect(fits.getByText(/Genjutsu 4–30/)).not.toContainText('does not fit');
    // Four seconds is still under MiniMax H3 Recast's five-second minimum.
    await expect(fits.getByText(/MiniMax H3 Recast 5–16/)).toContainText('does not fit');
    await page.getByRole('button', { name: 'Save trim' }).click();
    await expect(download).toBeVisible({ timeout: 20_000 });
    await expect(details.getByText('Saved in Content › Artifacts as vertical (0.5s–4.5s).mp4.')).toBeVisible();

    const content = studio.store.content.list();
    expect(content.filter(item => item.kind === 'uploads').map(item => item.name)).toEqual(['vertical.mp4']);
    expect(content.filter(item => item.kind === 'artifacts')).toHaveLength(2);
  } finally {
    await studio.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
