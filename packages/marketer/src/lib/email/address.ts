/**
 * What an email address says about itself: whether it can be right at all, and
 * whether it belongs to a company or to someone using a public mail service.
 *
 * Nobody is asked and nothing is looked up. For what the domain says see
 * verify.ts, and for both together see address-check.ts.
 */

import { PERSONAL_EMAIL_DOMAINS } from '../../constants';

/**
 * Mail services as people mistype them, and the one they meant.
 *
 * Each was found in a real list or is one letter from one that was. It is a list
 * and not a measure of likeness on purpose: "within two letters of a mail
 * service" also describes sony.com, you.com and ably.com, which have all taken
 * delivery. Some of these domains exist and accept mail, so it would arrive in a
 * stranger's inbox and look like a success.
 *
 * Before adding one, look up who runs its mail. cloud.com is a company, and
 * radiffmail.com belongs to Rediff and accepts mail for its users.
 */
const MISSPELT: ReadonlyMap<string, string> = new Map(Object.entries({
  'gmail.com': ['gmail.co', 'gmail.cm', 'gmail.con', 'gmail.om', 'gmail.in', 'gmail.co.in', 'gmail.com.in', 'gmail.com.com', 'g.mail.com', 'gamil.com', 'gmial.com', 'gmil.com', 'gmal.com', 'gmai.com', 'gmaill.com', 'gmain.com', 'gnail.com', 'gimil.com', 'gimail.com', 'gail.com'],
  'yahoo.com': ['yahoo.co', 'yahoo.con', 'yahoo.cm', 'yahoo.com.com', 'yaho.com', 'yahooo.com', 'yhoo.com', 'yohoo.com', 'jahoo.com', 'hahoo.com', 'kyahoo.com', 'yahgoo.com', 'yahoomail.com'],
  'yahoo.co.in': ['yahooco.in', 'yohoo.co.in', 'yaho.co.in', 'yahoo.con.in', 'yahoo.com.in', 'yahoomail.co.in'],
  'yahoo.in': ['yohoo.in', 'yaho.in'],
  'ymail.com': ['ymail.co', 'yamil.com'],
  'hotmail.com': ['hotmail.co', 'hotmail.con', 'hotmail.com.com', 'hotmial.com', 'hotmal.com', 'hotmai.com', 'hotamil.com', 'totmail.com', 'notmail.com'],
  'outlook.com': ['outlook.con', 'outlok.com', 'outloo.com'],
  'icloud.com': ['icloud.co', 'icloud.con', 'iclod.com', 'icloyd.com'],
  'rediffmail.com': ['rediffmail.co', 'rediffmail.con', 'redifmail.com', 'redfmail.com', 'reddifmail.com', 'reddiffmail.com', 'refiffmail.com', 'rediimail.com', 'redifemail.com', 'rediffimail.com', 'redffmail.com', 'rediffmial.com'],
}).flatMap(([meant, typed]) => typed.map((domain) => [domain, meant] as const)));

/** Part of the name typed after the @, as in name@1994gmail.com. */
const NAME_AFTER_AT = /^\d+gmail\.com$/;

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

const localPartOf = (email: string) => email.slice(0, Math.max(0, email.lastIndexOf('@'))).trim().toLowerCase();
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();

/** Why mail to this address could never reach the person meant, in plain words. Null when nothing says so. */
export function addressMistake(email: string): string | null {
  const domain = domainOf(email);
  const meant = MISSPELT.get(domain) ?? (NAME_AFTER_AT.test(domain) ? 'gmail.com' : null);
  if (meant) return `misspelt: ${domain}, probably ${meant}`;

  if (GMAIL.has(domain)) {
    // Gmail's own rules for a username. What follows a "+" is a label, not part of it.
    const name = localPartOf(email).split('+')[0];
    if (!/^[a-z0-9.]+$/.test(name)) return 'not a possible Gmail address: only letters, digits and dots are allowed';
    if (/^\.|\.$|\.\./.test(name)) return 'not a possible Gmail address: a dot is in the wrong place';
    const length = name.replace(/\./g, '').length;
    if (length < 6 || length > 30) return `not a possible Gmail address: too ${length < 6 ? 'short' : 'long'}`;
  }
  return null;
}

/** Mail services in any country's version, such as yahoo.co.in or hotmail.it. */
const SHARED_ANYWHERE = /^(yahoo|ymail|rocketmail|hotmail|live|outlook|msn|gmx|aol|proton|protonmail|zohomail|rediffmail|rediff)\.[a-z]{2,3}(\.[a-z]{2})?$/;
/** Internet providers and portals that give addresses to their customers. */
const SHARED_IN_INDIA = new Set([
  'airtelmail.in', 'bsnl.in', 'bsnl.co.in', 'dataone.in', 'eth.net', 'hathway.com', 'indiatimes.com', 'mtnl.net.in',
  'sancharnet.in', 'satyam.net.in', 'sify.com', 'tatanova.com', 'vsnl.com', 'vsnl.net', 'vsnl.net.in',
]);
const SHARED_ELSEWHERE = new Set(['email.com', 'fastmail.fm', 'googlemail.com', 'usa.net']);

/**
 * The company an address belongs to, as its domain. Null for a public mail
 * service, where the people sharing a domain have nothing to do with each other.
 */
export function companyDomain(email: string): string | null {
  const domain = domainOf(email);
  const shared = PERSONAL_EMAIL_DOMAINS.has(domain) || SHARED_ANYWHERE.test(domain) || SHARED_IN_INDIA.has(domain)
    || SHARED_ELSEWHERE.has(domain) || domain.endsWith('.vsnl.net.in');
  return !domain || shared ? null : domain;
}
