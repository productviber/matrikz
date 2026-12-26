/**
 * Tests — UTM Injection, A/B Variant Selection & Tracking
 *
 * Covers:
 *   - injectUtmParams() — UTM parameter injection on email links
 *   - pickWeightedIndex() — weighted random variant selection
 *   - recordVariantEngagement() — KV-backed variant weight recording
 *   - loadVariantWeights() — read variant weights from KV
 *   - prepareTemplateContext() with variantWeights parameter
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
    injectUtmParams,
    pickWeightedIndex,
    recordVariantEngagement,
    loadVariantWeights,
    prepareTemplateContext,
} from '../../src/lib/email';
import { promoteVariantWinner } from '../../src/lib/email/ab';
import { createMockKV } from '../helpers';

// ═══════════════════════════════════════════════════════════════════════
// injectUtmParams
// ═══════════════════════════════════════════════════════════════════════

describe('injectUtmParams', () => {
    it('appends UTM parameters to simple URLs', () => {
        const html = '<a href="https://acme.com/page">Click</a>';
        const result = injectUtmParams(html, 'cold-outreach-step1', 'my-campaign');
        expect(result).toContain('utm_source=outbound');
        expect(result).toContain('utm_medium=email');
        expect(result).toContain('utm_campaign=my-campaign');
        expect(result).toContain('utm_content=cold-outreach-step1');
    });

    it('uses & separator for URLs with existing query params', () => {
        const html = '<a href="https://acme.com/page?ref=test">Click</a>';
        const result = injectUtmParams(html, 'step1', 'camp');
        // Should use & not ?
        expect(result).toContain('?ref=test&utm_source=');
        expect(result).not.toContain('?ref=test?utm_source=');
    });

    it('uses ? separator for URLs without query params', () => {
        const html = '<a href="https://acme.com/page">Click</a>';
        const result = injectUtmParams(html, 'step1', 'camp');
        expect(result).toContain('acme.com/page?utm_source=');
    });

    it('skips unsubscribe links', () => {
        const html = '<a href="https://acme.com/unsubscribe?token=abc">Unsub</a>';
        const result = injectUtmParams(html, 'step1', 'camp');
        expect(result).not.toContain('utm_source');
        expect(result).toContain('unsubscribe?token=abc');
    });

    it('skips gdpr links', () => {
        const html = '<a href="https://acme.com/gdpr-policy">GDPR</a>';
        const result = injectUtmParams(html, 'step1', 'camp');
        expect(result).not.toContain('utm_source');
    });

    it('skips links that already have UTM parameters', () => {
        const html = '<a href="https://acme.com/page?utm_source=other">Click</a>';
        const result = injectUtmParams(html, 'step1', 'camp');
        // Should not double-add UTMs
        expect(result).toBe(html);
    });

    it('processes multiple links in one HTML', () => {
        const html = `
      <a href="https://acme.com/page1">One</a>
      <a href="https://acme.com/page2">Two</a>
      <a href="https://acme.com/unsubscribe">Unsub</a>
    `;
        const result = injectUtmParams(html, 'step1', 'camp');
        // First two should have UTMs, third should not
        const matches = result.match(/utm_source/g);
        expect(matches).toHaveLength(2);
    });

    it('handles http:// links', () => {
        const html = '<a href="http://example.com">Click</a>';
        const result = injectUtmParams(html, 'step1', 'camp');
        expect(result).toContain('utm_source=outbound');
    });

    it('encodes special characters in campaign slug', () => {
        const html = '<a href="https://acme.com/page">Click</a>';
        const result = injectUtmParams(html, 'step1', 'my campaign/test');
        expect(result).toContain('utm_campaign=my%20campaign%2Ftest');
    });

    it('returns original HTML when no links present', () => {
        const html = '<p>No links here</p>';
        const result = injectUtmParams(html, 'step1', 'camp');
        expect(result).toBe(html);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// pickWeightedIndex
// ═══════════════════════════════════════════════════════════════════════

describe('pickWeightedIndex', () => {
    it('returns an index within range', () => {
        for (let i = 0; i < 100; i++) {
            const idx = pickWeightedIndex(5);
            expect(idx).toBeGreaterThanOrEqual(0);
            expect(idx).toBeLessThan(5);
        }
    });

    it('falls back to uniform random when weights is null', () => {
        const idx = pickWeightedIndex(3, null);
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(3);
    });

    it('falls back to uniform random when weights length mismatches', () => {
        const idx = pickWeightedIndex(3, [1, 2]); // Wrong length
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(3);
    });

    it('respects heavy weighting (statistical)', () => {
        // Weight index 0 heavily — run 1000 times, it should win majority
        const counts = [0, 0, 0];
        for (let i = 0; i < 1000; i++) {
            const idx = pickWeightedIndex(3, [100, 1, 1]);
            counts[idx]++;
        }
        // Index 0 should win > 80% of the time (100/(100+1+1) ≈ 98%)
        expect(counts[0]).toBeGreaterThan(800);
    });

    it('handles all-equal weights', () => {
        const counts = [0, 0, 0];
        for (let i = 0; i < 900; i++) {
            const idx = pickWeightedIndex(3, [10, 10, 10]);
            counts[idx]++;
        }
        // Each should get roughly 300 (±100 for randomness)
        for (const c of counts) {
            expect(c).toBeGreaterThan(150);
            expect(c).toBeLessThan(550);
        }
    });

    it('handles single item in pool', () => {
        const idx = pickWeightedIndex(1, [5]);
        expect(idx).toBe(0);
    });

    it('treats zero/negative weights as 1 (floor)', () => {
        // All weights are 0 → treated as [1,1,1] → uniform random
        const idx = pickWeightedIndex(3, [0, 0, 0]);
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(3);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// recordVariantEngagement
// ═══════════════════════════════════════════════════════════════════════

describe('recordVariantEngagement', () => {
    let kv: ReturnType<typeof createMockKV>;

    beforeEach(() => { kv = createMockKV(); });

    it('creates new variant entry when none exists', async () => {
        await recordVariantEngagement(kv, 'cold-outreach-step1', 'subject', 0, 'send');
        const raw = await kv.get('ab:variants:cold-outreach-step1');
        expect(raw).toBeTruthy();
        const data = JSON.parse(raw!);
        expect(data['subject:cold-outreach-step1']).toBeDefined();
    });

    /** Sends needed before a variant's own rate replaces the even split. */
    const FLOOR = 30;

    async function send(times: number, variantType: 'subject' | 'body' = 'subject', idx = 0) {
        for (let i = 0; i < times; i++) {
            await recordVariantEngagement(kv, 'step1', variantType, idx, 'send');
        }
    }

    const read = async () => JSON.parse(await kv.get('ab:variants:step1') as string);

    it('counts sends, which is the denominator the weight needs', async () => {
        await send(3);
        const data = await read();
        expect(data['subject:step1:sent'][0]).toBe(3);
    });

    it('scores a reply above a click above an open', async () => {
        await recordVariantEngagement(kv, 'step1', 'subject', 0, 'open');
        await recordVariantEngagement(kv, 'step1', 'subject', 1, 'click');
        await recordVariantEngagement(kv, 'step1', 'subject', 2, 'reply');
        const score = (await read())['subject:step1:score'];
        expect(score[0]).toBe(2);
        expect(score[1]).toBe(5);
        expect(score[2]).toBe(10);
    });

    it('holds every variant at an even weight until there is enough history', async () => {
        await send(FLOOR - 1);
        await recordVariantEngagement(kv, 'step1', 'subject', 0, 'reply');
        expect((await read())['subject:step1'][0]).toBe(1);
    });

    it('weighs a variant by its rate, not by how often it was sent', async () => {
        // Rare but effective: 30 sends, 3 replies.
        await send(FLOOR, 'subject', 0);
        for (let i = 0; i < 3; i++) await recordVariantEngagement(kv, 'step1', 'subject', 0, 'reply');

        // Sent far more often, and opened at the same count — a worse rate.
        await send(FLOOR * 10, 'subject', 1);
        for (let i = 0; i < 3; i++) await recordVariantEngagement(kv, 'step1', 'subject', 1, 'open');

        const weights = (await read())['subject:step1'];
        expect(weights[0]).toBeGreaterThan(weights[1]);
    });

    it('auto-extends arrays for new variant indices', async () => {
        await recordVariantEngagement(kv, 'step1', 'subject', 3, 'open');
        const data = await read();
        expect(data['subject:step1'].length).toBeGreaterThanOrEqual(4);
        expect(data['subject:step1:score'][3]).toBe(2);
        expect(data['subject:step1:score'][0]).toBe(0);
    });

    it('separates subject and body tracking', async () => {
        await recordVariantEngagement(kv, 'step1', 'subject', 0, 'click');
        await recordVariantEngagement(kv, 'step1', 'body', 0, 'open');
        const data = await read();
        expect(data['subject:step1:score'][0]).toBe(5);
        expect(data['body:step1:score'][0]).toBe(2);
    });

    it('leaves a promoted pool alone, but keeps counting underneath it', async () => {
        await promoteVariantWinner(kv, 'step1', 'subject', 1, 3);
        await send(FLOOR, 'subject', 0);
        for (let i = 0; i < FLOOR; i++) await recordVariantEngagement(kv, 'step1', 'subject', 0, 'reply');

        const data = await read();
        expect(data['subject:step1'][1]).toBe(9);
        expect(data['subject:step1'][0]).toBe(1);
        expect(data['subject:step1:score'][0]).toBe(FLOOR * 10);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// loadVariantWeights
// ═══════════════════════════════════════════════════════════════════════

describe('loadVariantWeights', () => {
    let kv: ReturnType<typeof createMockKV>;

    beforeEach(() => { kv = createMockKV(); });

    it('returns null when no data exists', async () => {
        const result = await loadVariantWeights(kv, 'nonexistent');
        expect(result).toBeNull();
    });

    it('returns parsed data when it exists', async () => {
        const data = { 'subject:step1': [5, 3, 1] };
        await kv.put('ab:variants:step1', JSON.stringify(data));
        const result = await loadVariantWeights(kv, 'step1');
        expect(result).toEqual(data);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// prepareTemplateContext with variantWeights
// ═══════════════════════════════════════════════════════════════════════

describe('prepareTemplateContext — variant weights', () => {
    const baseContext = {
        domain: 'acme.com',
        companyName: 'Acme Inc',
        contactEmail: 'john@acme.com',
        contactName: 'John Doe',
        auditScore: 72,
        auditGrade: 'C',
        issueCount: 5,
        passCount: 10,
        techStack: ['Next.js', 'Vercel', 'React'],
        primaryTopic: 'SaaS',
        angles: [{ type: 'critical-seo', hook: 'Missing meta', detail: 'Add meta descriptions' }],
    };

    it('works without variantWeights (backward compat)', () => {
        const result = prepareTemplateContext({ ...baseContext }, 'cold-outreach-step1');
        expect(result.variantSubject).toBeTruthy();
        expect(result.bodyVariant).toBeTruthy();
    });

    it('accepts variantWeights as third parameter', () => {
        // With no auditScore in baseContext, tier resolves to DEFAULT ('standard').
        // Weights must be keyed `subject:<tpl>:<tier>` to align with the active
        // tier-partitioned pool; legacy un-tiered keys no longer apply to
        // tier-scoped pools (they only back the legacy fallback pool).
        const weights = {
            'subject:cold-outreach-step1:standard': [10, 1, 1],
        };
        const result = prepareTemplateContext({ ...baseContext }, 'cold-outreach-step1', weights);
        expect(result.variantSubject).toBeTruthy();
    });

    it('tracks _subjectVariantIdx when variantWeights provided', () => {
        const weights = {
            'subject:cold-outreach-step1:standard': [100, 1, 1],
        };
        // With heavy weighting on index 0, most calls should return idx 0
        let zeroCount = 0;
        for (let i = 0; i < 50; i++) {
            const result = prepareTemplateContext({ ...baseContext }, 'cold-outreach-step1', weights);
            if (result._subjectVariantIdx === 0) zeroCount++;
        }
        // With 100 vs 1,1 — should be index 0 most of the time
        expect(zeroCount).toBeGreaterThan(35);
    });

    it('tracks _bodyVariantIdx as a number', () => {
        const result = prepareTemplateContext({ ...baseContext }, 'cold-outreach-step1');
        expect(typeof result._bodyVariantIdx).toBe('number');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// Warm retargeting — step3 engagement-aware variant selection
// ═══════════════════════════════════════════════════════════════════════

describe('prepareTemplateContext — warm retargeting step3', () => {
    const step3Context = {
        domain: 'acme.com',
        companyName: 'Acme Inc',
        contactEmail: 'john@acme.com',
        contactName: 'John Doe',
        auditScore: 72,
        issueCount: 5,
        passCount: 10,
        angles: [{ type: 'critical-seo', hook: 'Missing meta', detail: 'Add meta descriptions' }],
    };

    it('uses retarget body variants for step3 when _hasOpened is true', () => {
        const ctx = { ...step3Context, _hasOpened: true };
        const result = prepareTemplateContext(ctx, 'cold-outreach-step3');
        // Retarget variants reference engagement (e.g. "took a look", "showed some interest")
        expect(result.bodyVariant).toBeTruthy();
        expect(typeof result.bodyVariant).toBe('string');
    });

    it('uses default body variants for step3 when _hasOpened is falsy', () => {
        const result = prepareTemplateContext({ ...step3Context }, 'cold-outreach-step3');
        // Default step3 variants reference "last note" / "close the loop"
        expect(result.bodyVariant).toBeTruthy();
    });

    it('still tracks _bodyVariantIdx for warm retarget variants', () => {
        const ctx = { ...step3Context, _hasOpened: true };
        const result = prepareTemplateContext(ctx, 'cold-outreach-step3');
        expect(typeof result._bodyVariantIdx).toBe('number');
    });
});
