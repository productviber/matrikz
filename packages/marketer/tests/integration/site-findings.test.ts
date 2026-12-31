import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleProspectEnriched } from '../../src/events/outbound-events';
import { processDueEmails } from '../../src/lib/email';
import { SITE_FINDINGS_HTML, siteFindingsValues } from '../../src/lib/email/site-findings';
import { createRealDb, type RealDb } from '../real-db';

const TO = 'hello@acme.example';
const ADDRESS = '1 Example Street, Exampletown';

let db: RealDb;
let env: any;
beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });

beforeEach(async () => {
  vi.restoreAllMocks();
  await db.run('DELETE FROM email_sends');
  await db.run('DELETE FROM marketing_contacts');
  await db.run('DELETE FROM email_templates');
  await db.run(`UPDATE email_sequences SET is_active = 0 WHERE trigger_event LIKE 'outbound.%'`);
  env = db.env({ FROM_EMAIL: 'product@example.com', FROM_NAME: 'Robin from Clodo', POSTAL_ADDRESS: ADDRESS } as any);
});

const switchOn = (trigger = 'outbound.site_findings') =>
  db.run('UPDATE email_sequences SET is_active = 1 WHERE trigger_event = ?', trigger);

const prospect = (change: Record<string, unknown> = {}): any => ({
  prospectId: 7,
  domain: 'acme.example',
  companyName: 'Acme & Sons',
  contactEmail: TO,
  contactName: null,
  score: 70,
  auditScore: 61,
  auditGrade: 'C',
  issueCount: 4,
  passCount: 9,
  techStack: [],
  primaryTopic: null,
  angles: [],
  wordCount: 300,
  addressSource: 'published',
  siteFindings: [{ id: 'no_description' }, { id: 'title_only_name', title: 'Acme <b>& Sons</b>' }, { id: 'no_share_preview' }],
  ...change,
});

const enrich = (change?: Record<string, unknown>, at = new Date()) => handleProspectEnriched(env, prospect(change), at.toISOString());
const sends = () => db.all<{ id: number; status: string; error: string | null; rendered_subject: string | null }>(
  'SELECT id, status, error, rendered_subject FROM email_sends ORDER BY id',
);

/** Sends whatever is scheduled and returns what the provider received. */
async function deliver(): Promise<any[]> {
  await db.run(`UPDATE email_sends SET scheduled_at = 0 WHERE status = 'scheduled'`);
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).includes('dns-query')) return Response.json({ Answer: [{ type: 15, data: '10 mx.acme.example' }] });
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ messageId: '<provider-id>' });
  });
  await processDueEmails(env, 50, { force: true });
  vi.unstubAllGlobals();
  return sent;
}

describe('site findings email', () => {
  it('is off until someone switches it on', async () => {
    await enrich();
    expect(await sends()).toEqual([]);
  });

  it('says what was found, who it is from and how to opt out', async () => {
    await switchOn();
    await enrich();
    const [email, ...others] = await deliver();

    expect(others).toEqual([]);
    expect(email.to).toEqual([{ email: TO }]);
    expect(email.subject).toBe('Acme & Sons: your home page has no description for Google');
    const text = email.htmlContent.replace(/\s+/g, ' ');
    expect(text).toContain("<p>Hi there,</p><p>Have you noticed what Google shows under your link? Your home page has no description, so Google picks its own text.</p> <p>I'm Robin from Clodo.");
    expect(text).toContain('I ran acme.example through it, and that stood out most. Two more things came up:');
    expect(text.match(/<li>/g)).toHaveLength(2);
    expect(text.match(/no description/g)).toHaveLength(1);
    expect(text).toContain('only “Acme &lt;b&gt;&amp; Sons&lt;/b&gt;”');
    expect(text).toContain('steps to fix them?');
    expect(text).toContain(`Robin from Clodo<br>${ADDRESS}`);
    expect(text).toContain('https://visibility.clodo.dev/audit?url=acme.example&utm_source=outbound');
    expect(text).toContain('/unsubscribe?email=hello%40acme.example');
    expect(text).not.toMatch(/\{\{|undefined|null/);
    expect(email.headers['List-Unsubscribe']).toContain('/unsubscribe');
    expect((await sends()).map((send) => send.status)).toEqual(['sent']);
  });

  it('says a single finding once, in the first line', async () => {
    await switchOn();
    await enrich({ siteFindings: [{ id: 'no_share_picture' }] });
    const [email] = await deliver();
    expect(email.htmlContent).toContain('it can show up without a picture?</p>');
    expect(email.htmlContent).toContain('and that is the one thing that stood out.</p>');
    expect(email.htmlContent).not.toContain('can look bare');
  });

  it('reads well with one finding and a known name', async () => {
    await switchOn();
    await enrich({ contactName: 'Sam Lee', siteFindings: [{ id: 'no_h1' }] });
    const [email] = await deliver();
    expect(email.htmlContent).toContain('Hi Sam,');
    expect(email.htmlContent).toContain('one thing stood out:');
    expect(email.htmlContent).toContain('steps to fix it?');
    expect(email.htmlContent).not.toContain('<li>');
  });

  it.each([
    ['nothing was found', { siteFindings: [] }],
    ['the event carries no findings', { siteFindings: undefined }],
    ['we have no words for the finding', { siteFindings: [{ id: 'something_new' }, { id: 'constructor' }] }],
    ['a finding about the title comes without it', { siteFindings: [{ id: 'title_only_name' }] }],
    ['the address was guessed', { addressSource: 'guessed' }],
    ['nobody knows where the address came from', { addressSource: undefined }],
    ['the prospect scores low', { score: 39 }],
  ])('is not scheduled when %s', async (_, change) => {
    await switchOn();
    await enrich(change);
    expect(await sends()).toEqual([]);
  });

  it('needs a postal address, to be scheduled and to be sent', async () => {
    await switchOn();
    env.POSTAL_ADDRESS = '';
    await enrich();
    expect(await sends()).toEqual([]);

    env.POSTAL_ADDRESS = ADDRESS;
    await enrich();
    env.POSTAL_ADDRESS = ' ';
    expect(await deliver()).toEqual([]);
    expect(await sends()).toMatchObject([{ status: 'cancelled', error: 'No postal address is set (POSTAL_ADDRESS)' }]);
  });

  it('goes to nobody twice, and not to people who had the older series', async () => {
    await switchOn();
    await enrich();
    await deliver();
    await enrich();
    expect(await sends()).toHaveLength(1);

    await db.run('DELETE FROM email_sends');
    await db.run(
      `INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at)
       SELECT ?, seq.id, est.id, 'paused', 0 FROM email_sequences seq JOIN email_steps est ON est.sequence_id = seq.id
        WHERE seq.trigger_event = 'outbound.prospect_discovered' LIMIT 1`,
      TO,
    );
    await enrich();
    expect(await sends()).toHaveLength(1);
  });

  it('is dropped when the check is too old to rely on', async () => {
    await switchOn();
    await enrich({}, new Date(Date.now() - 15 * 86_400_000));
    expect(await deliver()).toEqual([]);
    expect(await sends()).toMatchObject([{ status: 'cancelled', error: 'The site was checked more than 14 days ago' }]);
  });

  it('uses edited wording, with the same values', async () => {
    await switchOn();
    await db.run(
      `INSERT INTO email_templates (brand, template_key, subject, html, is_live)
       VALUES ('visibility', 'site-findings', 'About {{domain}}', '<p>{{greeting}}</p>{{findingList}}', 1)`,
    );
    await enrich({ siteFindings: [{ id: 'no_h1' }] });
    const [email] = await deliver();
    expect(email.subject).toBe('About acme.example');
    expect(email.htmlContent).toContain('<p>Hi there</p><p>The home page has no main heading');
    expect(email.htmlContent).toContain('/unsubscribe?email=');
  });
});

describe('site findings values', () => {
  const sender = { senderName: 'Robin', postalAddress: ADDRESS, now: Date.now() / 1000 };
  const context = { domain: 'acme.example', companyName: 'Acme', checkedAt: new Date().toISOString(), siteFindings: [{ id: 'no_h1' }] };

  it('uses the web address when there is no usable name', () => {
    for (const companyName of [null, '  ', 'A very long name that is really a sentence about them']) {
      expect(siteFindingsValues({ ...context, companyName }, sender)).toMatchObject({ values: { companyName: 'acme.example' } });
    }
  });

  const read = (siteFindings: unknown) => {
    const result = siteFindingsValues({ ...context, siteFindings }, sender);
    if ('problem' in result) throw new Error(result.problem);
    return result.values as Record<string, string>;
  };

  it.each([
    ['no_description', 'Have you noticed what Google shows under your link?'],
    ['no_share_picture', 'Did you know that when someone shares your link'],
    ['no_share_preview', 'without a picture or description?'],
    ['title_only_name', 'Instead of only “Acme &amp; Sons” as your page title'],
    ['empty_without_scripts', 'I noticed something unusual:'],
  ])('opens with the main finding: %s', (id, line) => {
    expect(read([{ id, title: 'Acme & Sons' }]).opening).toContain(line);
    // Second place is not the first line, so it is listed in the plain wording.
    const second = read([{ id: 'no_h1' }, { id, title: 'Acme & Sons' }]);
    expect(second.opening).toBe('<p>Hi there,</p>');
    expect(second.whatWeFound).toContain('two things stood out:</p><ol>');
  });

  it('never leaves a value empty, because an empty one stops the email', () => {
    const keys = [...SITE_FINDINGS_HTML.matchAll(/\{\{(\w+)\}\}/g)].map(([, key]) => key)
      .filter((key) => key !== 'unsubscribe');
    const ids = ['noindex', 'empty_without_scripts', 'no_description', 'no_h1', 'title_says_home', 'title_only_name',
      'no_share_preview', 'no_share_picture', 'no_canonical', 'no_structured_data'];
    for (const id of ids) {
      const values = read([{ id, title: 'Home' }]);
      for (const key of keys) expect(values[key]?.trim(), `${id}: ${key}`).toBeTruthy();
    }
  });

  it('refuses rather than leave a gap', () => {
    for (const change of [{ domain: '<b>x</b>' }, { domain: undefined }, { checkedAt: undefined }, { siteFindings: 'no_h1' }]) {
      expect(siteFindingsValues({ ...context, ...change }, sender)).toHaveProperty('problem');
    }
    expect(siteFindingsValues(context, { ...sender, senderName: '' })).toHaveProperty('problem');
  });
});
