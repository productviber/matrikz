import { describe, expect, it } from 'vitest';
import { renderTemplate } from '../../src/lib/email/renderer';

const env = {} as Parameters<typeof renderTemplate>[0];
const render = (key: string, vars: Record<string, unknown> = {}) =>
  renderTemplate(env, key, { to: 'new@customer.test', ...vars });

describe('customer email links', () => {
  it.each([
    'onboarding-welcome',
    'onboarding-day1',
    'onboarding-day3',
    'welcome-signup',
    'welcome-day1',
    'share-engaged-owner',
    'share-cta-dropout',
    'share-conversion-owner',
  ])('%s opens the customer dashboard, not the public demo', async (key) => {
    const html = await render(key);
    expect(html).toContain('href="https://visibility.clodo.dev/my?utm_source=');
    expect(html).not.toContain('/cockpit');
  });
});

describe('onboarding-welcome opening line', () => {
  it.each([
    ['trial', 'Your free trial is active.'],
    ['monthly', "You've just unlocked the <strong>monthly</strong> plan."],
    [undefined, 'Your account is ready.'],
  ])('plan %s', async (plan, expected) => {
    const html = await render('onboarding-welcome', { plan });
    expect(html).toContain(`<p>${expected} Here's how`);
    expect(html).not.toContain('{{');
  });
});

describe('onboarding-day1 steps', () => {
  it('describes the site picker customers get after signing in', async () => {
    const html = await render('onboarding-day1');
    expect(html).toContain('Pick your site from the list');
    expect(html).not.toContain('Add Site');
  });
});
