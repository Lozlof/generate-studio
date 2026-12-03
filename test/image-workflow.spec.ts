import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { bflFixture, bflKey, bflSubmit } from './bfl-fixture.ts';
import { fixture } from './provider-fixture.ts';

test('generates one image per click and opens saved images after reload', async ({ page }, info) => {
  const port = 3420 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-image-browser-'));
  const bfl = bflFixture();
  const studio = await createApp({
    password: testPassword, dataDirectory, origin, webDirectory: resolve('dist'), bflCredential: bflKey, bflTransport: bfl.transport,
  });
  try {
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    await signInPage(page, origin);
    await page.goto(origin);
    await page.getByRole('main').getByRole('link', { name: /^Images\b/ }).click();
    await expect(page).toHaveURL(origin + '/images');
    await expect(page.getByRole('heading', { name: 'Images', exact: true })).toBeVisible();
    await expect(page.getByText('≈$0.048', { exact: true })).toBeVisible();
    const ratioTrigger = page.getByRole('button', { name: /^Aspect ratio/ });
    await expect(ratioTrigger).toHaveAccessibleName('Aspect ratio Auto');
    await ratioTrigger.press('Enter');
    const ratioChoices = page.getByRole('group', { name: 'Aspect ratio choices' });
    const auto = ratioChoices.getByRole('radio', { name: 'Auto' });
    await expect(auto).toBeChecked();
    await auto.focus();
    await auto.press('ArrowRight');
    await expect(ratioChoices.getByRole('radio', { name: '21:9' })).toBeChecked();
    for (const [name, expected] of [['16:9', 16 / 9], ['9:16', 9 / 16]] as const) {
      const frame = ratioChoices.locator('label').filter({ hasText: name }).locator('.ratio-frame');
      await expect(frame).toBeVisible();
      const bounds = (await frame.boundingBox())!;
      expect(bounds.width / bounds.height).toBeCloseTo(expected, 2);
    }
    await ratioChoices.getByText('16:9', { exact: true }).click();
    const landscape = ratioChoices.getByRole('radio', { name: '16:9' });
    await expect(landscape).toBeChecked();
    await landscape.press('Escape');
    await expect(ratioTrigger).toHaveAccessibleName('Aspect ratio 16:9');
    await expect(ratioTrigger).toBeFocused();
    await expect(ratioChoices).toBeHidden();

    await page.getByLabel('Prompt', { exact: true }).fill('A geometric image using the colors of image 1.');
    await page.getByLabel('Reference image files').setInputFiles(fixture('flux-reference.png'));
    await page.getByLabel('Resolution').selectOption('match_input');
    await expect(page.getByText('≈$0.041', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Generate image' }).click();
    await expect(page.getByRole('img', { name: 'Generated image' })).toBeVisible();

    await page.getByRole('button', { name: 'New image' }).click();
    await page.getByRole('button', { name: 'Remove flux-reference.png' }).click();
    await page.getByLabel('Prompt', { exact: true }).fill('A small green mountain.');
    await page.getByText('Settings', { exact: true }).click();
    await expect(page.getByLabel('Grounding', { exact: true })).toBeChecked();
    const moderation = page.getByLabel('Moderation sensitivity', { exact: true });
    await expect(moderation).toHaveValue('4');
    await expect(moderation).toHaveAccessibleDescription(/0 is strictest and 4 is least strict/);
    await moderation.selectOption('1');
    await page.getByLabel('Grounding', { exact: true }).uncheck();
    await page.getByLabel('Custom dimensions').check();
    await page.getByLabel('Width (px)').fill('1280');
    await page.getByLabel('Height (px)').fill('720');
    await page.getByRole('button', { name: 'Generate image' }).click();
    await expect(page.getByRole('link', { name: 'Download image' })).toBeVisible();

    const posts = bfl.calls.filter(call => call.url === bflSubmit);
    expect(posts).toHaveLength(2);
    expect(posts[0].body).toMatchObject({ resolution: 'match_input', aspect_ratio: '16:9', grounding: true, safety_tolerance: 4 });
    expect(posts[1].body).toEqual({ width: 1280, height: 720, prompt: 'A small green mountain.', grounding: false, safety_tolerance: 1 });

    await page.reload();
    await page.getByRole('button', { name: /geometric image/ }).click();
    await expect(page.getByRole('img', { name: 'Generated image' })).toBeVisible();
    const event = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download image' }).click();
    const download = await event;
    expect(download.suggestedFilename()).toMatch(/^flux-[0-9a-f]{8}\.png$/);
    expect(await readFile(await download.path())).toEqual(await readFile(fixture('flux-reference.png')));
  } finally {
    await studio.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
