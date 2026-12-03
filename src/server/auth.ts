import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

export const sessionCookieName = 'studio_session';
// Browsers cap cookie lifetimes at 400 days; signed-in page loads renew it.
export const sessionMaxAge = 400 * 24 * 60 * 60;
export const minPasswordLength = 12;
const failureLimit = 10;
const failureWindow = 15 * 60_000;

export function passwordIssue(value: string | undefined): string | undefined {
  if (!value) return 'Set STUDIO_PASSWORD in .env to a passphrase of at least ' + minPasswordLength + ' characters, then restart.';
  if (value.length < minPasswordLength) {
    return 'STUDIO_PASSWORD must be at least ' + minPasswordLength + ' characters. Choose a longer passphrase and restart.';
  }
}

export function readSessionCookie(header: string | undefined) {
  for (const pair of header?.split(';') ?? []) {
    const separator = pair.indexOf('=');
    if (separator > 0 && pair.slice(0, separator).trim() === sessionCookieName) return pair.slice(separator + 1).trim();
  }
}

/** `secure` limits the cookie to HTTPS, for requests that arrive through the public address. */
export function sessionCookie(token: string, secure = false) {
  return sessionCookieName + '=' + token + '; Path=/; Max-Age=' + sessionMaxAge + '; HttpOnly; SameSite=Lax' + (secure ? '; Secure' : '');
}

async function loadSalt(path: string) {
  try {
    const salt = randomBytes(32);
    await writeFile(path, salt, { flag: 'wx', mode: 0o600 });
    return salt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const salt = await readFile(path);
  if (salt.length !== 32) throw new Error('The studio sign-in salt is invalid. Remove data/auth-salt and restart.');
  return salt;
}

export async function openAuth(dataDirectory: string, password: string, now: () => number) {
  const issue = passwordIssue(password);
  if (issue) throw new Error(issue);
  const salt = await loadSalt(join(dataDirectory, 'auth-salt'));
  const derived = await deriveKey(password, salt, 64);
  const verifier = derived.subarray(0, 32);
  const signingKey = derived.subarray(32);
  let failures: number[] = [];

  const sign = (id: string) => createHmac('sha256', signingKey).update('v1.' + id).digest();

  return {
    async checkPassword(attempt: string) {
      const candidate = await deriveKey(attempt, salt, 64);
      return timingSafeEqual(candidate.subarray(0, 32), verifier);
    },
    issue() {
      const id = randomBytes(32).toString('base64url');
      return 'v1.' + id + '.' + sign(id).toString('base64url');
    },
    verify(token: string | undefined) {
      const match = token && /^v1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(token);
      if (!match) return false;
      const mac = Buffer.from(match[2], 'base64url');
      // Base64url's last character carries spare bits; accept only the canonical spelling of the signature.
      return mac.length === 32 && mac.toString('base64url') === match[2] && timingSafeEqual(mac, sign(match[1]));
    },
    /** Milliseconds until another attempt is allowed, or 0. */
    lockedFor() {
      const time = now();
      failures = failures.filter(at => at > time - failureWindow);
      return failures.length >= failureLimit ? failures[0] + failureWindow - time : 0;
    },
    recordFailure() {
      failures.push(now());
    },
  };
}

export type StudioAuth = Awaited<ReturnType<typeof openAuth>>;
