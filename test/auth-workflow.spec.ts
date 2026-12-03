import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { testPassword } from './auth-fixture.ts';

test('asks for the studio password once per browser and again after the password changes', async ({ page, browser }, info) => {
  const port = 3500 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const dataDirectory = await mkdtemp(join(tmpdir(), 'generate-studio-auth-browser-'));
  const start = async (password: string) => {
    const studio = await createApp({ password, dataDirectory, origin, webDirectory: resolve('dist') });
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    return studio;
  };
  let studio: Awaited<ReturnType<typeof start>> | undefined;
  try {
    studio = await start(testPassword);
    await page.goto(origin + '/images');
    await expect(page).toHaveURL(origin + '/login?next=%2Fimages');
    const password = page.getByLabel('Enter the password');
    await expect(password).toBeFocused();
    await password.fill('not the studio password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('Incorrect password.');

    await page.getByLabel('Enter the password').fill(testPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(origin + '/images');
    await expect(page.getByRole('heading', { name: 'Images', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Images', exact: true })).toBeVisible();

    const otherBrowser = await browser.newContext();
    const other = await otherBrowser.newPage();
    await other.goto(origin + '/recast');
    await expect(other).toHaveURL(origin + '/login?next=%2Frecast');
    await otherBrowser.close();

    await studio.app.close();
    studio = await start('a brand new studio passphrase');
    // The open tab's next history poll is rejected, so it returns to the login page.
    await expect(page).toHaveURL(origin + '/login?next=%2Fimages', { timeout: 15_000 });
  } finally {
    await studio?.app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
