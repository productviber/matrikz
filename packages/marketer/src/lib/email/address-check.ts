/**
 * Whether an email nobody asked for should go to this address at all.
 *
 * Asked twice: when the address is handed over, and again just before sending,
 * because a queue can be weeks long and a domain can lapse in the meantime. The
 * first Glitr invitations bounced at 24% because nothing asked at either end.
 *
 * Welcome emails and the like do not pass through here. Someone typed that
 * address in to hear from us, and a doubt of ours is no reason to stay silent.
 */

import type { Env } from '../../types';
import { isDoNotContactAddress } from '../../constants';
import { blockAddresses, domainHasOptedOut } from '../suppression';
import { addressMistake, companyDomain } from './address';
import { verifyEmailDomain } from './verify';

export interface AddressProblem {
  /** In plain words, for whoever reads the queue or the do-not-email list. */
  why: string;
  /** No later look could change it, so the address belongs on the list. */
  forGood: boolean;
}

const DOMAIN_PROBLEMS: Record<string, string> = {
  no_such_domain: 'does not exist',
  no_mx_records: 'has no mail server',
  refuses_all_mail: 'refuses all mail',
  disposable_domain: 'only gives out throwaway addresses',
};

export async function findAddressProblem(env: Env, email: string): Promise<AddressProblem | null> {
  const mistake = addressMistake(email);
  if (mistake) return { why: mistake, forGood: true };

  // The rest can change, or matters only for mail nobody asked for, so it is
  // looked at again every time and never listed.
  if (isDoNotContactAddress(email)) return { why: 'nobody reads this address, or it is where complaints go', forGood: false };

  const company = companyDomain(email);
  if (company && await domainHasOptedOut(env.DB, company)) return { why: `someone at ${company} asked us to stop`, forGood: false };

  const { valid, reason = '' } = await verifyEmailDomain(env.KV_MARKETING, email);
  if (valid) return null;
  return { why: `${email.split('@')[1] ?? 'its domain'} ${DOMAIN_PROBLEMS[reason] ?? 'cannot take mail'}`, forGood: false };
}

/** Put an address that can never be right on the do-not-email list, and stop everything waiting for it. */
export async function listBadAddress(env: Env, email: string, why: string, via = 'address_check'): Promise<void> {
  await blockAddresses(env.DB, [email], { via, why });
}
