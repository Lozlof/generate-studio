import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { signInPage, testPassword } from './auth-fixture.ts';
import { histories, seedHistory } from './history-fixture.ts';

test('confirms bulk deletion, keeps failed selections, and refreshes previews across tabs', async ({ page, context }, info) => {
  const port = 3460 + info.workerIndex;
  const origin = 'http://127.0.0.1:' + port;
  const root = await mkdtemp(join(tmpdir(), 'generate-studio-deletion-browser-'));
  const studio = await createApp({ password: testPassword, dataDirectory: root, origin, webDirectory: resolve('dist') });
  try {
    await studio.app.listen({ host: '127.0.0.1', port });
    await studio.recover();
    await seedHistory(studio, root, 'recast', 'Previewed clip');
    await seedHistory(studio, root, 'recast', 'Another clip');
    const retry = await seedHistory(studio, root, 'recast', 'Retry clip');
    await seedHistory(studio, root, 'recast', 'Keep clip');
    await seedHistory(studio, root, 'recast', 'Queued clip', 'pending');

    await signInPage(page, origin);
    const other = await context.newPage();
    await other.goto(origin + '/recast');
    await other.getByRole('button', { name: /^Previewed clip/ }).click();
    await expect(other.getByRole('link', { name: 'Download', exact: true })).toBeVisible();

    await page.goto(origin + '/recast');
    const history = page.getByRole('region', { name: 'Job history' });
    const remove = history.getByRole('button', { name: 'Delete', exact: true });
    const confirm = page.getByRole('dialog');
    await history.getByRole('button', { name: /^Previewed clip/ }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
    await expect(remove).toBeDisabled();
    await expect(history.getByRole('checkbox', { name: /^Select Queued clip/ })).toBeDisabled();
    for (const name of ['Previewed clip', 'Another clip', 'Retry clip']) {
      await history.getByRole('checkbox', { name: new RegExp('^Select ' + name) }).check();
    }
    await expect(history.getByText('3 selected')).toBeVisible();
    await remove.click();
    await expect(confirm.getByRole('heading', { name: 'Delete 3 jobs?' })).toBeVisible();
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(history.getByText('3 selected')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();

    await page.route(origin + retry.endpoint, route => route.request().method() === 'DELETE'
      ? route.fulfill({ status: 500, json: { error: 'Check local storage permissions and try again.' } })
      : route.continue());
    await remove.click();
    await confirm.getByRole('button', { name: 'Delete' }).click();
    await expect(history.getByText('Deleted 2 jobs.')).toBeVisible();
    await expect(history.getByRole('alert')).toContainText('1 job could not be deleted');
    const retryCheckbox = history.getByRole('checkbox', { name: /^Select Retry clip/ });
    await expect(retryCheckbox).toBeChecked();
    await expect(history.getByRole('checkbox', { name: /^Select Keep clip/ })).not.toBeChecked();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeHidden();
    await other.bringToFront();
    await expect(other.getByRole('button', { name: /^Previewed clip/ })).toBeHidden();
    await expect(other.getByRole('link', { name: 'Download', exact: true })).toBeHidden();
    await page.bringToFront();

    await page.unroute(origin + retry.endpoint);
    await remove.click();
    await confirm.getByRole('button', { name: 'Delete' }).click();
    await expect(history.getByText('Deleted 1 job.')).toBeVisible();
    await expect(retryCheckbox).toBeHidden();
    await expect(remove).toBeDisabled();
    await history.getByRole('button', { name: /^Keep clip/ }).click();
    await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();

    for (const workspace of ['images', 'video-edit'] as const) {
      await seedHistory(studio, root, workspace, 'Workspace run');
      await page.goto(origin + histories[workspace].page);
      const panel = page.getByRole('region', { name: workspace === 'images' ? 'Image history' : 'Job history' });
      await panel.getByRole('checkbox', { name: /^Select Workspace run/ }).check();
      await panel.getByRole('button', { name: 'Delete' }).click();
      await confirm.getByRole('button', { name: 'Delete' }).click();
      await expect(panel.getByText('Deleted 1 job.')).toBeVisible();
      await expect(panel.getByRole('checkbox')).toHaveCount(0);
    }
  } finally {
    await studio.app.close();
    await rm(root, { recursive: true, force: true });
  }
});
