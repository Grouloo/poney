// A long conversation is drawn from its end: its last turns first, the ones before when they
// are looked at. Here, where its events can be cut, and how many turns to draw at a time.
import type { AgentEvent } from '../types.ts';

export interface PastTurn {
  start: number; // (its first event; the first turn has what comes before its request)
  whole: boolean; // nothing started before it ends in it or after: the events can be cut here
  size: number; // the characters it shows, about
  cost: number; // the work of drawing it, in characters
  text: string; // the request
}

const EVENT_COST = 300; // (an event drawn without text takes about as long as this many characters)
/** The characters drawn at once: a few screens, in about a tenth of a second. */
export const DRAWN_AT_ONCE = 60_000;

const shownLength = (e: AgentEvent) => {
  switch (e.type) {
    case 'user_message': return e.text.length;
    case 'assistant_end': return (e.text?.length ?? 0) + (e.thinking?.length ?? 0);
    case 'action_end': return e.diff?.length ?? e.output?.length ?? 0;
    default: return 0;
  }
};

/** The turns of a conversation: a request and what follows it. */
export function turnsOf(events: AgentEvent[]): PastTurn[] {
  const turns: PastTurn[] = [];
  const startedIn = new Map<number, number>(); // (an answer or an action -> its turn)
  for (const [i, e] of events.entries()) {
    if (e.type === 'user_message' && !e.agentId) turns.push({ start: turns.length ? i : 0, whole: true, size: 0, cost: 0, text: e.text });
    const now = turns.length - 1;
    if ('id' in e && typeof e.id === 'number') {
      if (e.type === 'action_start' || e.type === 'assistant_start') startedIn.set(e.id, now);
      for (let k = (startedIn.get(e.id) ?? now) + 1; k <= now; k++) turns[k].whole = false;
    }
    if (e.agentId) for (let k = (startedIn.get(e.agentId) ?? now) + 1; k <= now; k++) turns[k].whole = false;
    if (now < 0) continue;
    const length = shownLength(e);
    if (!e.agentId) turns[now].size += length; // (a sub-agent's work is in the side panel)
    turns[now].cost += length + EVENT_COST;
  }
  return turns;
}

/** The first turn to draw so that those from it to `end` (not included) take about `budget`: one at least. */
export function drawFrom(turns: PastTurn[], end: number, budget = DRAWN_AT_ONCE): number {
  let first = end;
  for (let cost = 0; first > 0 && cost < budget;) {
    first--;
    // (a turn that would take it far over the budget waits for the next time)
    if (first < end - 1 && turns[first + 1].whole && cost + turns[first].cost > 1.5 * budget) return first + 1;
    cost += turns[first].cost;
  }
  while (first > 0 && !turns[first].whole) first--;
  return first;
}
