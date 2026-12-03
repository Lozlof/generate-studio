import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { seedHistory } from './history-fixture.ts';
import { fixture } from './provider-fixture.ts';

test('opens, downloads, and bulk deletes Content across both grids', async ({ page }, info) => {
  const port = 3480 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-content-browser-'));
  const studio = await createApp({ password: testPassword, dataDirectory: root, origin, webDirectory: resolve('dist') });
  try {
    await studio.app.listen({ host: '127.0.0.1', port });
    const image = await seedHistory(studio, root, 'images', 'Library image');
    const video = await seedHistory(studio, root, 'recast', 'Library clip');
    const videoName = 'recast-' + video.id.slice(0, 8) + '.mp4';
    studio.store.content.recordImport('');
    await studio.recover();

    await signInPage(page, origin);
    await page.goto(origin);
    const paths = ['/content', '/images', '/recast', '/video-edit', '/downloader', '/trim'];
    const cards = page.getByRole('main').getByRole('link');
    await expect(cards).toHaveCount(paths.length);
    for (const [index, path] of paths.entries()) await expect(cards.nth(index)).toHaveAttribute('href', path);
    await cards.first().click();
    await expect(page).toHaveURL(origin + '/content');
    await expect(page.getByRole('navigation').getByRole('link')).toHaveText(['Content', 'Images', 'Recast', 'Video Edit', 'Downloader', 'Trim']);

    const artifacts = page.getByRole('region', { name: 'Artifacts' });
    const uploads = page.getByRole('region', { name: 'Uploads' });
    const preview = page.getByRole('dialog');
    await artifacts.getByRole('button', { name: 'Preview result.png' }).click();
    const still = preview.getByRole('img', { name: 'result.png' });
    await expect(still).toBeVisible();
    await expect.poll(() => still.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    expect((await preview.boundingBox())?.height).toBeGreaterThan(page.viewportSize()!.height * .8);
    await page.keyboard.press('Escape');
    await expect(preview).toBeHidden();
    await artifacts.getByRole('button', { name: 'Preview ' + videoName }).click();
    const player = preview.getByLabel(videoName);
    await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0);
    await player.evaluate((element: HTMLVideoElement) => { element.currentTime = 2; });
    await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBe(2);
    await preview.getByRole('button', { name: 'Close' }).click();

    const downloadEvent = page.waitForEvent('download');
    await uploads.getByRole('link', { name: 'Download Library clip.mp4' }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe('Library clip.mp4');
    expect(await readFile(await download.path())).toEqual(await readFile(fixture('vertical.mp4')));

    const deleteButton = page.getByRole('button', { name: 'Delete', exact: true });
    await expect(deleteButton).toBeDisabled();
    const uploadCheckbox = uploads.getByRole('checkbox', { name: 'Select Library clip.mp4 for deletion' });
    await artifacts.getByRole('checkbox', { name: 'Select result.png for deletion' }).check();
    await uploadCheckbox.check();
    await expect(page.getByText('2 selected')).toBeVisible();
    const uploadId = studio.store.content.list().find(item => item.name === 'Library clip.mp4')!.id;
    const endpoint = origin + '/api/content/' + uploadId;
    await page.route(endpoint, route => route.fulfill({ status: 500, json: { error: 'Check local storage and try again.' } }));
    await deleteButton.click();
    await expect(preview.getByRole('heading', { name: 'Delete 2 items?' })).toBeVisible();
    await preview.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('2 selected')).toBeVisible();
    await deleteButton.click();
    await preview.getByRole('button', { name: 'Delete' }).click();
    await expect(artifacts.getByRole('button', { name: 'Preview result.png' })).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText('1 item could not be deleted');
    await expect(uploadCheckbox).toBeChecked();
    await page.unroute(endpoint);
    await deleteButton.click();
    await preview.getByRole('button', { name: 'Delete' }).click();
    await expect(uploadCheckbox).toHaveCount(0);
    await expect(deleteButton).toBeDisabled();
    await expect(artifacts.getByRole('button', { name: 'Preview ' + videoName })).toBeVisible();
    expect((await page.request.get(origin + image.endpoint + '/media/result')).ok()).toBe(true);
    expect((await page.request.get(origin + video.endpoint + '/media/source')).ok()).toBe(true);
  } finally {
    await studio.app.close();
    await rm(root, { recursive: true, force: true });
  }
});
