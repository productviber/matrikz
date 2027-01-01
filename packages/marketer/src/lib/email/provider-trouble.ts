/**
 * When the provider takes none of a brand's mail: the key is wrong, the credits
 * are used up, the account is suspended, or it is out of order.
 *
 * That says nothing about the people being written to. Calling their emails
 * failed, one after another, would empty the queue, and nothing sends a failed
 * email again. So they wait, the provider is left alone for a while, and the
 * brand's Results page says what is wrong.
 */

import type { Env } from '../../types';
import { KV_PREFIX, TTL } from '../../constants';
import { now } from '../db';
import type { ProviderError } from './provider';

const REST_SECONDS = 1800;
const MAX_MESSAGE_CHARS = 300;

export interface ProviderTrouble {
  at: number;
  /** The HTTP status, or 0 for no answer at all. */
  status: number;
  message: string;
}

const keyFor = (brand: string) => `${KV_PREFIX.EMAIL_TROUBLE}${brand}`;

export async function noteTrouble(env: Env, brand: string, { status, message }: ProviderError): Promise<void> {
  console.error(`[Email] The provider takes nothing from ${brand}, so its emails wait: ${message}`);
  const trouble: ProviderTrouble = { at: now(), status, message: message.slice(0, MAX_MESSAGE_CHARS) };
  try {
    await env.KV_MARKETING.put(keyFor(brand), JSON.stringify(trouble), { expirationTtl: TTL.DAYS_30 });
  } catch (err) {
    console.error(`[Email] Could not note that for ${brand}:`, err);
  }
}

/** The last time it happened, which may be over by now. */
export async function lastTrouble(env: Env, brand: string): Promise<ProviderTrouble | null> {
  const noted = await env.KV_MARKETING.get(keyFor(brand));
  return noted ? JSON.parse(noted) as ProviderTrouble : null;
}

/** Whether it was so recent that this run leaves the provider alone. */
export const isResting = (trouble: ProviderTrouble | null, at: number): boolean =>
  trouble !== null && at - trouble.at < REST_SECONDS;
