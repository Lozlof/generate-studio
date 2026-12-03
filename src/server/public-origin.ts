import { isIP } from 'node:net';

const expected = 'Set PUBLIC_ORIGIN to the studio\'s public HTTPS address with no path, for example https://studio.example.com, then restart.';

/** Validates the optional public address and returns its normalized origin. */
export function parsePublicOrigin(value: string | undefined): { origin?: string; issue?: string } {
  if (value === undefined || value.trim() === '') return {};
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { issue: expected };
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const local = hostname === 'localhost' || hostname.endsWith('.localhost') || isIP(hostname) !== 0;
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || value.trim().includes('?') || value.trim().includes('#') || !hostname.includes('.') || local) {
    return { issue: expected };
  }
  return { origin: url.origin };
}
