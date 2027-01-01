/** What an address says about itself, before anybody is asked. */
import { describe, expect, it } from 'vitest';
import { PERSONAL_EMAIL_DOMAINS } from '../../src/constants';
import { addressMistake, companyDomain } from '../../src/lib/email/address';

describe('addressMistake', () => {
  it.each([
    ['sam.jewels@gmail.co', 'gmail.com'],
    ['sam.jewels@gmail.con', 'gmail.com'],
    ['Sam.Jewels@GMIAL.com', 'gmail.com'],
    ['sam.jewels@1994gmail.com', 'gmail.com'],
    ['sam.jewels@yahooo.com', 'yahoo.com'],
    ['sam.jewels@yahoo.com.in', 'yahoo.co.in'],
    ['sam.jewels@hotmail.com.com', 'hotmail.com'],
    ['sam.jewels@redifmail.com', 'rediffmail.com'],
  ])('%s was meant for %s', (email, meant) => {
    expect(addressMistake(email)).toMatch(new RegExp(`^misspelt: .+, probably ${meant.replace(/\./g, '\\.')}$`));
    expect(addressMistake(`sam.jewels@${meant}`)).toBeNull();
  });

  // Every one of these takes mail. A rule about likeness would refuse half of them,
  // and outlook.com was once on the list by mistake.
  it('leaves real mail services and real companies alone', () => {
    const real = [
      ...PERSONAL_EMAIL_DOMAINS,
      'outlook.com', 'outlook.in', 'hotmail.co.uk', 'hotmail.it', 'live.com', 'live.in', 'msn.com', 'yahoo.co.in', 'yahoo.in', 'yahoo.co.uk',
      'ymail.com', 'rocketmail.com', 'icloud.com', 'me.com', 'mac.com', 'rediffmail.com', 'rediff.com', 'radiffmail.com', 'proton.me', 'zoho.in',
      'mail.com', 'email.com', 'gmx.com', 'gmx.de', 'aol.com', 'googlemail.com',
      'sony.com', 'you.com', 'ably.com', 'cloud.com', 'amil.com', 'outlook.co', 'example.com',
    ];
    expect(real.filter((domain) => addressMistake(`sam.jewels@${domain}`) !== null)).toEqual([]);
  });

  it.each([
    ['sixsix@gmail.com', null],
    ['s.i.x.s.i.x@gmail.com', null],
    ['sam.jewels+shop@gmail.com', null],
    ['a'.repeat(30) + '@gmail.com', null],
    ['short@gmail.com', 'too short'],
    ['s.h.o.r.t@gmail.com', 'too short'],
    ['a'.repeat(31) + '@gmail.com', 'too long'],
    ['sam_jewels@gmail.com', 'only letters, digits and dots'],
    ['sam-jewels@googlemail.com', 'only letters, digits and dots'],
    ['.samjewels@gmail.com', 'dot is in the wrong place'],
    ['sam..jewels@gmail.com', 'dot is in the wrong place'],
    // Other services have other rules.
    ['sam_j@yahoo.com', null],
    ['info@acme.com', null],
  ])('%s: %s', (email, problem) => {
    if (problem === null) expect(addressMistake(email)).toBeNull();
    else expect(addressMistake(email)).toContain(problem);
  });
});

describe('companyDomain', () => {
  it('names the company, whatever the case', () => {
    expect(companyDomain('Info@Acme.co.in')).toBe('acme.co.in');
    expect(companyDomain('sales@live-jewels.com')).toBe('live-jewels.com');
  });

  it.each(['gmail.com', 'yahoo.co.in', 'yahoo.in', 'hotmail.co.uk', 'outlook.com', 'live.in', 'rediffmail.com', 'vsnl.net', 'del2.vsnl.net.in', 'bsnl.in', 'icloud.com'])(
    'knows that people at %s have nothing to do with each other', (domain) => {
      expect(companyDomain(`sam.jewels@${domain}`)).toBeNull();
    });
});
