import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { fixture } from './provider-fixture.ts';

test('saves a video from a link, shows it in Content, and cancels a running download', async ({ page }, info) => {
  const port = 3540 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-downloader-'));
  const studio = await createApp({
    password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'),
    ytDlp: [process.execPath, resolve('test/fake-yt-dlp.ts')],
  });
  try {
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    await signInPage(page, origin);
    await page.getByRole('main').getByRole('link', { name: /^Downloader\b/ }).click();
    await expect(page).toHaveURL(origin + '/downloader');
    await expect(page.getByRole('heading', { name: 'Downloader', exact: true })).toBeVisible();
    await expect(page.getByText('yt-dlp / 2099.01.01')).toBeVisible();

    const link = page.getByLabel('Video URL');
    await link.fill('not a link');
    await expect(page.getByRole('alert')).toHaveText('Paste a full http or https link to a video.');
    await expect(page.getByRole('button', { name: 'Save video' })).toBeDisabled();
    await link.fill('https://video.example/ok');
    await page.getByRole('button', { name: 'Save video' }).click();
    const download = page.getByRole('link', { name: 'Download', exact: true });
    await expect(download).toBeVisible();
    await expect(page.getByText('Test "clip" / one').first()).toBeVisible();
    const video = page.getByLabel('Downloaded video preview');
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0);

    const event = page.waitForEvent('download');
    await download.click();
    const file = await event;
    expect(file.suggestedFilename()).toMatch(/one\.mp4$/);
    expect(await readFile(await file.path())).toEqual(await readFile(fixture('vertical.mp4')));

    await page.goto(origin + '/content');
    const downloads = page.getByRole('region', { name: 'Downloads' });
    await expect(downloads.getByRole('button', { name: 'Preview Test "clip" - one.mp4' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Artifacts' }).getByText('No artifacts yet.')).toBeVisible();

    await page.goto(origin + '/downloader');
    await page.getByLabel('Video URL').fill('https://video.example/hang');
    await page.getByRole('button', { name: 'Save video' }).click();
    await expect(page.getByLabel('Job details').getByText(/^Downloading \d+%$/)).toBeVisible();
    await page.getByRole('checkbox', { name: /video\.example\/hang/ }).check();
    await page.getByRole('region', { name: 'Job history' }).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Deleted 1 job.')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /video\.example\/hang/ })).toBeHidden();
    expect(studio.store.downloads.list().map(job => job.title)).toEqual(['Test "clip" / one']);
  } finally {
    await studio.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
