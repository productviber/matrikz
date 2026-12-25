import { describe, expect, it } from 'vitest';
import worker from '../../src/index';
import { createMockCtx, createMockEnv, makeRequest } from '../helpers';

async function open(method = 'GET', path = '/admin/brands') {
  const env = createMockEnv({ ADMIN_TOKEN: 'the-admin-key' } as any);
  return worker.fetch(makeRequest(method, path), env as any, createMockCtx());
}

describe('the brands page', () => {
  it('opens without a key, because it holds nothing private', async () => {
    const response = await open();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(await response.text()).not.toContain('the-admin-key');
  });

  it('leaves the data behind the admin key', async () => {
    expect((await open('GET', '/api/admin/brands')).status).toBe(401);
    expect((await open('GET', '/api/admin/brands/visibility/emails')).status).toBe(401);
    expect((await open('DELETE', '/api/admin/brands/beeline/sequences/1')).status).toBe(401);
  });

  it('runs its own script and nothing else', async () => {
    const [first, second] = [await open(), await open()];
    const policy = first.headers.get('Content-Security-Policy')!;
    const html = await first.text();
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)![1];

    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toMatch(/script-src 'nonce-[^' ]+';/);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(second.headers.get('Content-Security-Policy')).not.toContain(nonce);
  });

  it('sends the script whole', async () => {
    const html = await (await open()).text();
    const script = html.slice(html.indexOf('>', html.indexOf('<script')) + 1, html.indexOf('</script>'));
    expect(script.trim().endsWith('})();')).toBe(true);
    // Only checks that it parses: nothing is run.
    expect(() => new Function(script)).not.toThrow();
  });

  it('shows emails only in frames that cannot run scripts', async () => {
    const html = await (await open()).text();
    const sandboxes = [...html.matchAll(/h\('iframe', \{[^}]*sandbox: '([^']*)'/g)].map((match) => match[1]);
    expect(sandboxes.sort()).toEqual(['', 'allow-same-origin']);
    expect(html.match(/h\('iframe'/g)).toHaveLength(2);
  });
});
