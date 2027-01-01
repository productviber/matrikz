/** How a day's invitations are spread out. Times are UTC: 10:00 in India is 04:30. */
import { describe, expect, it } from 'vitest';
import { inviteSlots } from '../../src/lib/email/invitations';

const DAY_START = Date.parse('2027-01-04T00:00:00Z') / 1000;
const RUN = 300;

/** Send whatever is due at every run of a day, from `from` on. Returns when each one left, in hours UTC. */
function aDay(limit: number, from = 0) {
  const left: number[] = [];
  let busiest = 0;
  for (let at = DAY_START + from * 3600; at < DAY_START + 86_400; at += RUN) {
    const slots = inviteSlots(at, left.length, limit);
    busiest = Math.max(busiest, slots);
    for (let i = 0; i < slots; i++) left.push((at - DAY_START) / 3600);
  }
  return { left, busiest };
}

describe('inviteSlots', () => {
  it.each([
    ['2027-01-04T04:29:59Z', 0], // 09:59 in India
    ['2027-01-04T04:30:00Z', 1], // 10:00
    ['2027-01-04T12:29:59Z', 3], // 17:59, with a day to catch up on
    ['2027-01-04T12:30:00Z', 0], // 18:00
    ['2027-01-04T00:00:00Z', 0], // 05:30, when a day's worth used to leave at once
  ])('at %s allows %i', (iso, slots) => {
    expect(inviteSlots(Date.parse(iso) / 1000, 0, 25)).toBe(slots);
  });

  it.each([1, 25, 50, 200, 300])('spreads %i a day over the day, and sends them all', (limit) => {
    const { left, busiest } = aDay(limit);
    expect(left).toHaveLength(limit);
    expect(left[0]).toBe(4.5);
    expect(left.at(-1)!).toBeLessThan(12.5);
    expect(busiest).toBeLessThanOrEqual(Math.ceil(limit / 96) + 1);
    // Half by the middle of the day, so the first results are in before the rest go.
    const byNoon = left.filter((hour) => hour < 8.5).length;
    expect(Math.abs(byNoon - limit / 2)).toBeLessThanOrEqual(1);
  });

  it('catches up after a late start without sending a burst', () => {
    const { left, busiest } = aDay(25, 11);
    expect(left).toHaveLength(25);
    expect(busiest).toBe(3);
  });

  it('counts what has already gone out today, and never passes the limit', () => {
    const noon = DAY_START + 8.5 * 3600;
    expect(inviteSlots(noon, 25, 25)).toBe(0);
    expect(inviteSlots(noon, 400, 25)).toBe(0);
    expect(inviteSlots(noon, 0, 0)).toBe(0);
  });
});
