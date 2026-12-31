/**
 * The cold email that says what we found on someone's home page.
 *
 * Analytics sends up to three findings, by id, only when there is something worth
 * writing about. This turns them into words. Every sentence must be true of any
 * site with that finding, and nothing here is guessed or rounded up: a value that
 * is missing stops the email.
 */

import { APP_URLS } from '../../constants';

export const SITE_FINDINGS_TEMPLATE = 'site-findings';
/** Starts the series. "outbound." is what makes a series count as cold email. */
export const SITE_FINDINGS_TRIGGER = 'outbound.site_findings';

/** Sites change, so an older check may no longer be true. */
const MAX_AGE_DAYS = 14;
const MAX_FINDINGS = 3;
const MAX_NAME_CHARS = 40;
const MAX_TITLE_CHARS = 80;

export interface SiteFinding {
  id: string;
  /** The page's title, for findings about the title. */
  title?: string;
}

interface Wording {
  /** Follows the company name in the subject line. */
  subject: string;
  text: (title: string) => string;
  /** First line of the email when this is the main finding. It says all that `text` does. */
  opener?: (title: string) => string;
  needsTitle?: boolean;
}

const WORDING = new Map<string, Wording>(Object.entries({
  noindex: {
    subject: 'your home page is set to stay out of Google',
    text: () => 'The home page has a “noindex” setting, which tells Google not to show it in search results.',
  },
  empty_without_scripts: {
    subject: 'your home page looks almost empty to some crawlers',
    text: () => 'The home page has almost no text until its scripts run, and some search and AI crawlers do not run them.',
    opener: () => 'I noticed something unusual: your home page has almost no text until its scripts run, and some search and AI crawlers do not run them.',
  },
  no_description: {
    subject: 'your home page has no description for Google',
    text: () => 'The home page has no description, so Google picks its own text to show under your link.',
    opener: () => 'Have you noticed what Google shows under your link? Your home page has no description, so Google picks its own text.',
  },
  no_h1: {
    subject: 'your home page has no main heading',
    text: () => 'The home page has no main heading (an H1 tag). Search engines use it to understand what the page is about.',
  },
  title_says_home: {
    subject: 'your page title starts with “Home”',
    text: (title) => `The page title is “${title}”. Google can show this title in its results, so it could say what you do instead.`,
    needsTitle: true,
  },
  title_only_name: {
    subject: 'your page title is only your name',
    text: (title) => `The page title is only “${title}”. Google can show this title in its results, so it could also say what you do.`,
    opener: (title) => `Instead of only “${title}” as your page title, try “${title}” plus a few words on what you do. Google can show that title in its results.`,
    needsTitle: true,
  },
  no_share_preview: {
    subject: 'no preview when your link is shared',
    text: () => 'No picture or description is set for shared links, so the preview on LinkedIn or WhatsApp can look bare.',
    opener: () => 'Did you know that when someone shares your link on LinkedIn or WhatsApp, it can show up without a picture or description?',
  },
  no_share_picture: {
    subject: 'no picture when your link is shared',
    text: () => 'No picture is set for shared links, so the preview on LinkedIn or WhatsApp can look bare.',
    opener: () => 'Did you know that when someone shares your link on LinkedIn or WhatsApp, it can show up without a picture?',
  },
  no_canonical: {
    subject: 'one small search fix for your home page',
    text: () => 'The home page has no canonical tag, which tells search engines which address is the main one.',
  },
  no_structured_data: {
    subject: 'one small search fix for your home page',
    text: () => 'There is no structured data, the hidden labels that help search engines understand what you offer.',
  },
}));

export const SITE_FINDINGS_HTML = `
    <div style="font-family: sans-serif;">
      {{opening}}
      <p>I'm {{senderName}}. We make a tool that checks how easily people can find a website through search.</p>
      {{whatWeFound}}
      <p>You can see <a href="{{auditPageUrl}}">the full report for {{domain}}</a>.</p>
      <p>Want me to send you the exact steps to fix {{itOrThem}}? Just reply. If someone else looks after the website, feel free to pass this on.</p>
      <p>{{senderName}}<br>{{postalAddress}}</p>
      <p style="font-size:12px;color:#777">I found this address on your website. I won't follow up unless you reply.</p>
      {{unsubscribe}}
    </div>
  `;

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const tidy = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

/** The findings we have words for, most important first. */
export function usableFindings(value: unknown): SiteFinding[] {
  if (!Array.isArray(value)) return [];
  const usable = value.filter((finding): finding is SiteFinding => {
    const wording = WORDING.get(finding?.id);
    return wording !== undefined && (!wording.needsTitle || tidy(finding.title) !== '');
  });
  return usable.slice(0, MAX_FINDINGS);
}

const COUNTS = ['one', 'two', 'three'];
const things = (count: number, more = '') => `${COUNTS[count - 1]} ${more}${count === 1 ? 'thing' : 'things'}`;
const capitalised = (text: string) => text[0].toUpperCase() + text.slice(1);

/** Findings as HTML. The lines are already escaped. */
const listed = (lines: string[]) =>
  (lines.length === 1 ? `<p>${lines[0]}</p>` : `<ol>${lines.map((line) => `<li>${line}</li>`).join('')}</ol>`);

/** The part after "we make a tool". A finding used as the first line is not said twice. */
function whatWeFound(domain: string, lines: string[], opened: boolean): string {
  const ran = `I ran ${domain} through it, and`;
  if (!opened) return `<p>${ran} ${things(lines.length)} stood out:</p>${listed(lines)}`;
  const rest = lines.slice(1);
  if (rest.length === 0) return `<p>${ran} that is the one thing that stood out.</p>`;
  return `<p>${ran} that stood out most. ${capitalised(things(rest.length, 'more '))} came up:</p>${listed(rest)}`;
}

export interface SiteFindingsSender {
  senderName: string | null | undefined;
  /** Commercial email must show where the sender can be reached by post. */
  postalAddress: string | null | undefined;
  /** Unix seconds. */
  now: number;
}

/**
 * Values for the email's placeholders, or why it must not be sent. Values that go
 * into the body are escaped here, because the renderer puts them in as they are.
 */
export function siteFindingsValues(
  context: Record<string, unknown>,
  sender: SiteFindingsSender,
): { values: Record<string, unknown> } | { problem: string } {
  const findings = usableFindings(context.siteFindings);
  if (findings.length === 0) return { problem: 'No findings to write about' };

  const checkedAt = Date.parse(String(context.checkedAt ?? '')) / 1000;
  if (!Number.isFinite(checkedAt)) return { problem: 'Not known when the site was checked' };
  if (sender.now - checkedAt > MAX_AGE_DAYS * 86_400) return { problem: `The site was checked more than ${MAX_AGE_DAYS} days ago` };

  const domain = tidy(context.domain).toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return { problem: 'No valid website address' };

  const senderName = tidy(sender.senderName);
  const postalAddress = tidy(sender.postalAddress);
  if (!senderName) return { problem: 'No sender name is set' };
  if (!postalAddress) return { problem: 'No postal address is set (POSTAL_ADDRESS)' };

  const name = tidy(context.companyName);
  const firstName = tidy(context.contactName).split(' ')[0];
  const shownTitle = (title?: string) => {
    const text = tidy(title);
    return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS).trim()}…` : text;
  };
  const lines = findings.map(({ id, title }) => escapeHtml(WORDING.get(id)!.text(shownTitle(title))));
  const main = WORDING.get(findings[0].id)!;
  const opener = main.opener?.(shownTitle(findings[0].title));
  const greeting = firstName ? `Hi ${escapeHtml(firstName)}` : 'Hi there';

  return {
    values: {
      domain,
      companyName: name && name.length <= MAX_NAME_CHARS ? name : domain,
      mainFinding: main.subject,
      // Neither is ever empty: an email with an empty value is not sent.
      opening: `<p>${greeting},</p>${opener ? `<p>${escapeHtml(opener)}</p>` : ''}`,
      whatWeFound: whatWeFound(domain, lines, opener !== undefined),
      // For wording edited on the brands page. These always cover every finding.
      greeting,
      findingCount: things(findings.length),
      findingList: listed(lines),
      itOrThem: findings.length === 1 ? 'it' : 'them',
      senderName: escapeHtml(senderName),
      postalAddress: escapeHtml(postalAddress),
      auditPageUrl: `${APP_URLS.HOME}/audit?url=${encodeURIComponent(domain)}`,
      // The wording is final, so it is not handed to AI for rewriting.
      personalizationHints: undefined,
    },
  };
}
