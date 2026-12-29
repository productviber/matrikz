import { describe, expect, it } from 'vitest';
import { asEmailDocument } from '../../src/lib/email/provider';

describe('asEmailDocument', () => {
  it('gives the pixel somewhere to go', () => {
    // Brevo injects its open-tracking pixel before </body>. A fragment has
    // none, so every open went unrecorded while clicks still registered.
    const out = asEmailDocument('<p>Hello,</p>\n<p>Your page is live.</p>');
    expect(out).toContain('</body>');
    expect(out).toContain('</html>');
    expect(out.indexOf('<p>Hello,</p>')).toBeLessThan(out.indexOf('</body>'));
  });

  it('names the character set, so an em dash is not a guess', () => {
    const out = asEmailDocument('<p>Congratulations &mdash; you are listed.</p>');
    expect(out).toContain('<meta charset="utf-8">');
    expect(out).toContain('name="viewport"');
  });

  it('keeps the copy exactly as written', () => {
    const copy = '<p>Reply to this email and we will send you a link.</p>';
    expect(asEmailDocument(copy)).toContain(copy);
  });

  it('leaves copy that is already a document alone', () => {
    const doc = '<!DOCTYPE html>\n<html lang="en"><body><p>Mine</p></body></html>';
    expect(asEmailDocument(doc)).toBe(doc);
  });

  it('does not wrap twice when it runs over its own output', () => {
    const once = asEmailDocument('<p>Hi</p>');
    expect(asEmailDocument(once)).toBe(once);
    expect(once.match(/<body>/g)).toHaveLength(1);
  });
});
