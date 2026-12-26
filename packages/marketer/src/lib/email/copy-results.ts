/**
 * Copies what became of past cold emails to the Copilot in visibility-analytics.
 *
 * New results reach it as they happen (lib/telemetry.ts). Those from before that worked
 * are only known here. This reads them and tells the Copilot. It does not change a
 * contact, nor send, move or cancel an email, and the Copilot only fills in what it is
 * missing, so it is safe to repeat.
 */

import type { Env } from '../../types';
import { EMAIL_STATUS, EVENT_TYPES, TELEMETRY, WORKER_NAME } from '../../constants';
import { DEFAULT_BRAND } from '../brands';
import { query } from '../db';
import { sendAnalyticsEvent } from '../telemetry';

/** People per page. visibility-analytics refuses more. */
export const PEOPLE_PER_PAGE = 200;

/** A problem worth telling the person who asked. */
export class CopyResultsError extends Error {}

export interface CopiedPage {
  /** Pass this back to carry on, or null when there is no more. */
  cursor: string | null;
  /** How many people this page was about. */
  people: number;
  /** How many of them the Copilot knows. It ignores the others. */
  matched: number;
  /** How many of its records changed. */
  updated: number;
}

/** One person: the first time each thing happened, in Unix seconds. */
interface PersonResults {
  email: string;
  sent_at: number;
  delivered_at: number | null;
  bounced_at: number | null;
  opened_at: number | null;
  clicked_at: number | null;
  replied_at: number | null;
  /** Why we no longer write to them, as kept in suppression_list. */
  stop_reason: string | null;
  stopped_at: number | null;
}

/**
 * Copy one page, in order of email address. The cursor is the last address done.
 * Only Visibility's cold emails: the Copilot counts prospects, and only Visibility's.
 */
export async function copyResultsPage(env: Env, cursor: string | null): Promise<CopiedPage> {
  // The "+" keeps SQLite off the index on status. That one reads every email for each
  // page, where the index on the address reads only the page.
  const people = await query<PersonResults>(
    env.DB,
    `SELECT es.contact_email AS email, MIN(es.sent_at) AS sent_at, MIN(es.delivered_at) AS delivered_at,
            MIN(es.bounced_at) AS bounced_at, MIN(es.opened_at) AS opened_at, MIN(es.clicked_at) AS clicked_at,
            MIN(es.replied_at) AS replied_at, s.reason AS stop_reason, s.created_at AS stopped_at
       FROM email_sends es
       JOIN email_sequences seq ON seq.id = es.sequence_id
       LEFT JOIN suppression_list s ON s.email = es.contact_email
      WHERE es.contact_email > ? AND +es.status = '${EMAIL_STATUS.SENT}'
        AND seq.brand = '${DEFAULT_BRAND}' AND seq.trigger_event LIKE 'outbound.%'
      GROUP BY es.contact_email
      ORDER BY es.contact_email
      LIMIT ${PEOPLE_PER_PAGE}`,
    [cursor ?? ''],
  );
  if (people.length === 0) return { cursor: null, people: 0, matched: 0, updated: 0 };

  let answer: Awaited<ReturnType<typeof sendAnalyticsEvent>>;
  try {
    answer = await sendAnalyticsEvent(env, {
      type: EVENT_TYPES.OUTBOUND_EMAIL_HISTORY,
      source: WORKER_NAME,
      schema_version: TELEMETRY.SCHEMA_VERSION,
      data: { people },
    }, TELEMETRY.SCHEMA_VERSION);
  } catch {
    throw new CopyResultsError('The Copilot did not answer. What was copied so far is kept; please try again.');
  }
  if (answer.status === 429) throw new CopyResultsError('The Copilot is busy. Wait a minute, then try again.');
  if (!answer.ok) throw new CopyResultsError(`The Copilot refused the results (error ${answer.status}).`);

  const { matched, updated } = await answer.json() as { matched: number; updated: number };
  return {
    cursor: people.length === PEOPLE_PER_PAGE ? people[people.length - 1].email : null,
    people: people.length,
    matched,
    updated,
  };
}
