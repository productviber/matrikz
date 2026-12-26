import { describe, expect, it } from 'vitest';
import { prepareTemplateContext } from '../../src/lib/email/context';

const baseContext = {
    domain: 'acme.com',
    companyName: 'Acme',
    contactEmail: 'ceo@acme.com',
    contactName: 'Jane',
    auditScore: 72,
    auditGrade: 'B',
    issueCount: 5,
    passCount: 10,
    primaryTopic: 'SaaS',
    techStack: ['Next.js'],
    angles: [{ type: 'critical-seo', hook: 'Missing metadata', detail: 'Add unique meta descriptions' }],
};

describe('prepareTemplateContext audited pages fields', () => {
    it('normalizes and summarizes audited pages from enrichment context', () => {
        const result = prepareTemplateContext(
            {
                ...baseContext,
                auditedPages: ['https://acme.com/', '/pricing', 'https://acme.com/docs'],
            },
            'cold-outreach-step1',
        );

        expect(result.auditedPages).toEqual(['/', '/pricing', '/docs']);
        expect(result.auditedPagesCount).toBe(3);
        expect(result.auditedPagesSummary).toBe('your home page, /pricing (+1 more)');
        expect(String(result.auditedPagesHeadline)).toContain('We audited 3 pages');
    });

    it('says home page, and claims no page list, when none arrived', () => {
        const result = prepareTemplateContext({ ...baseContext }, 'cold-outreach-step1');

        expect(result.auditedPages).toEqual(['/']);
        expect(result.auditedPagesCount).toBe(1);
        expect(result.auditedPagesSummary).toBe('your home page');
        // "We audited 1 page: /." names nothing and reads as a fault.
        expect(result.auditedPagesHeadline).toBe('');
    });
});

// ─── Assets the sweep followed but nobody calls a page ──────────────────────

describe('non-page paths', () => {
  const pagesFor = (auditedPages: string[]) =>
    prepareTemplateContext({ domain: 'acme.com', auditedPages }, 'cold-outreach-step1').auditedPages;

  const summaryFor = (auditedPages: string[]) =>
    prepareTemplateContext({ domain: 'acme.com', auditedPages }, 'cold-outreach-step1').auditedPagesHeadline;

  it('drops fonts, stylesheets and scripts', () => {
    expect(pagesFor(['/', '/_next/static/media/a1b2.woff2', '/assets/app.css', '/static/main.js']))
      .toEqual(['/']);
  });

  it('drops manifests, feeds and robots.txt', () => {
    expect(pagesFor(['/', '/site.webmanifest', '/robots.txt', '/sitemap.xml', '/feed/', '/rss.xml']))
      .toEqual(['/']);
  });

  it('drops the email-protection path Cloudflare injects', () => {
    expect(pagesFor(['/', '/cdn-cgi/l/email-protection'])).toEqual(['/']);
  });

  it('keeps real pages, with and without a page extension', () => {
    expect(pagesFor(['/pricing', '/about.html', '/contact.php', '/blog/']))
      .toEqual(['/pricing', '/about.html', '/contact.php', '/blog/']);
  });

  it('keeps a page with a dot in a directory above it', () => {
    expect(pagesFor(['/v1.2/changelog'])).toEqual(['/v1.2/changelog']);
  });

  it('strips the query and fragment rather than dropping the page', () => {
    expect(pagesFor(['/pricing?ref=nav#plans'])).toEqual(['/pricing']);
  });

  it('names no pages when every path was an asset', () => {
    // Better to claim nothing than to tell someone we audited their font file.
    expect(summaryFor(['/favicon.ico', '/assets/app.css'])).toBe('');
    expect(pagesFor(['/favicon.ico', '/assets/app.css'])).toEqual(['/']);
  });
});
