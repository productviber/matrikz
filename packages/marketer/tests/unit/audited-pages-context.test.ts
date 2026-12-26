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
