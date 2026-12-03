import type { Page } from '@playwright/test';
import type { createApp } from '../src/server/app.ts';

export const testPassword = 'correct horse battery staple';
type App = Awaited<ReturnType<typeof createApp>>['app'];

export function loginRequest(headers: Record<string, string>, password = testPassword, next = '/') {
  return {
    method: 'POST' as const,
    url: '/login',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ password, next }).toString(),
  };
}

/** Signs in through POST /login and returns the session cookie for later requests. */
export async function signIn(app: App, headers: Record<string, string>) {
  const { cookie: _ignored, ...request } = headers;
  const response = await app.inject(loginRequest(request));
  const setCookie = String(response.headers['set-cookie'] ?? '');
  if (response.statusCode !== 303 || !setCookie) throw new Error('Test sign-in failed with HTTP ' + response.statusCode);
  return setCookie.split(';')[0];
}

/** Signs in through the real login page. */
export async function signInPage(page: Page, origin: string, password = testPassword) {
  await page.goto(origin);
  await page.getByLabel('Enter the password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(origin + '/');
}
