import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawFrom, turnsOf } from '../src/renderer/past-turns.ts';
import type { AgentEvent } from '../src/types.ts';

const turn = (n: number, length = 100): AgentEvent[] => [
  { type: 'user_message', text: `demande ${n}`, turnId: `u${n}` },
  { type: 'turn_start' },
  { type: 'assistant_start', id: n * 10 },
  { type: 'assistant_end', id: n * 10, text: 'x'.repeat(length), thinking: '', hasActions: false },
  { type: 'turn_end', reason: 'done', stats: null },
];
const many = (n: number, length?: number) => Array.from({ length: n }, (_, i) => turn(i + 1, length)).flat();

test('past turns: one per request, the first with what comes before it', () => {
  const turns = turnsOf([{ type: 'notice', text: 'avant' }, ...many(3)]);
  assert.deepEqual(turns.map((t) => t.start), [0, 6, 11]);
  assert.deepEqual(turns.map((t) => t.text), ['demande 1', 'demande 2', 'demande 3']);
  assert.equal(turns[1].size, 'demande 2'.length + 100);
  assert.deepEqual(turnsOf([{ type: 'notice', text: 'seul' }]), []);
});

test('past turns: the last ones first, then the ones before, until the start', () => {
  const turns = turnsOf(many(100, 10_000));
  const drawn: number[] = [];
  for (let end = turns.length; end > 0;) {
    const first = drawFrom(turns, end);
    assert.ok(first < end);
    drawn.push(end - first);
    end = first;
  }
  assert.ok(drawn[0] >= 4 && drawn[0] <= 8, String(drawn));
  assert.equal(drawn.reduce((a, b) => a + b, 0), 100);
});

test('past turns: a very long turn is drawn alone, a short conversation at once', () => {
  const turns = turnsOf([...turn(1, 500_000), ...turn(2), ...turn(3)]);
  assert.equal(drawFrom(turns, 3), 1);
  assert.equal(drawFrom(turns, 1), 0);
  assert.equal(drawFrom(turnsOf(many(5)), 5), 0);
});

test('past turns: no cut between an action and its end', () => {
  const events: AgentEvent[] = [
    ...turn(1, 100_000),
    { type: 'user_message', text: 'demande 2' },
    { type: 'action_start', id: 7, tool: 'run', args: {} },
    { type: 'user_message', text: 'demande 3' },
    { type: 'action_end', id: 7, ok: true, output: 'y'.repeat(100_000) },
    ...turn(4),
  ];
  const turns = turnsOf(events);
  assert.deepEqual(turns.map((t) => t.whole), [true, true, false, true]);
  assert.equal(drawFrom(turns, 3), 1);
});
