import type { PutOffChoice } from './types';

/** Times are worked out on click, so a card left open overnight does not offer yesterday. */
export function putOffChoices(now = new Date()): PutOffChoice[] {
  const morning = new Date(now);
  morning.setDate(morning.getDate() + 1);
  morning.setHours(9, 0, 0, 0);
  return [
    { label: 'Later today', until: { kind: 'date', value: new Date(now.getTime() + 3 * 3_600_000).toISOString() } },
    { label: 'Tomorrow morning', until: { kind: 'date', value: morning.toISOString() } },
    { label: 'Until I bring it back', until: { kind: 'word' } },
  ];
}
