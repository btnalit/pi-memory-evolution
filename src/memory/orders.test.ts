import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from './memory-store.ts';
import { actsOf, describe, play, right, startClock, stopClock, sweep, WAYS, type Kind } from '../../scripts/eval-orders/orders.ts';

// F46: what the person said last holds, whatever was done in which order and in whatever words. Every order of two acts here;
// of three in a job of its own (`npm run test:orders`), with what the acts are and what must come out in scripts/eval-orders.

const clock = (t: TestContext) => { startClock(); t.after(stopClock); };
for (const kind of ['preference', 'fact', 'project_state'] satisfies Kind[]) test(`every order of two acts ends where the rules say: ${kind}`, (t) => {
	clock(t);
	const { orders, wrong } = sweep(kind, 2);
	assert.ok(orders > 250, `${orders} orders`);
	assert.deepEqual(wrong.map(describe), []);
});

test('longer orders that used to end wrong', (t) => {
	clock(t);
	const endsRight = (order: string, kinds: readonly Kind[]) => { for (const kind of kinds) {
		const acts = order.split(', '), ends = WAYS.map((way) => play(acts, { kind, way }));
		assert.ok(ends.every((end) => !end.idle && right(end) && end.trail.length === acts.length), describe({ order: acts, ends }));
	} };
	for (const order of ['say:A, say:B, say:A', 'say:A, say:B, undo, say:B', 'say:A, forget, talk:A, sum:B, sum:A', 'sum:A, sum:B, past:A', 'sum:A, sum:B, old:A', 'sum:A, sum:B, again:A', 'sum:A, sum:B, sum:A',
		'say:A, fix:B, late:A, say:A', 'say:A, clear, old:A, sum:A', 'say:A, sum:B, say:B, say:A', 'talk:A, sum:B, side:A, say:A', 'say:A, forget, again:A, forget, old:A']) endsRight(order, ['preference', 'fact']);
	// A line under a heading, filed as a draft before it is read; and a message that waits while a summary with the same is learned from.
	for (const order of ['talk:A, sum:B, old:A', 'talk:A, past:B, old:B', 'talk:A, talk:A, old:B', 'sum:B, sum:A, sum:B', 'say:A, old:A, past:B', 'say:A, sum:B, late:B']) endsRight(order, ['preference', 'fact', 'project_state']);
	// Taken back, and an earlier message with other words for it is learned from only then. Back and forth, and the person says the last of it in
	// passing in an old conversation, or does not say it there.
	for (const order of ['sum:B, say:A, undo, late:A', 'talk:A, again:B, talk:A, again:B', 'sum:B, sum:B, again:A, old:B', 'side:A, past:A, again:B, talk:A, again:B', 'say:A, forget, talk:B']) endsRight(order, ['preference', 'fact', 'project_state']);
	// What had been replaced goes with everything, and an undo brings back what was only on record as it was. A corrected record is not what its message said.
	for (const order of ['old:A, say:B, clear, old:A', 'say:A, close, say:B, clear, old:A', 'sum:C, side:A, clear, undo, old:A', 'say:A, fix:B, old:B, forget, late:A']) endsRight(order, ['preference', 'fact', 'project_state']);
	// They had said A again before they forgot B, and it is learned from only then: A is what they said last, whichever way it had given way to B.
	for (const order of ['sum:A, fix:B, forget, late:A', 'say:A, fix:B, forget, late:A', 'say:A, say:B, forget, late:A', 'talk:A, say:B, forget, late:A']) endsRight(order, ['preference', 'fact', 'project_state']);
	// Undone, and undone again, and another conversation has it in other words; three that have it, and it is forgotten once.
	for (const order of ['talk:A, undo, undo, talk:A', 'talk:A, talk:A, talk:A, forget', 'talk:A, sum:B, sum:B, forget', 'pass:B, talk:A, past:A, forget', 'talk:A, past:A, past:B']) endsRight(order, ['preference', 'fact', 'project_state']);
	endsRight('sum:A, wrong, sum:B, clear, undo, sum:A', ['fact']);
	const [facts, states] = (['fact', 'project_state'] as const).map((kind) => actsOf(kind).map((acts) => acts.filter((act) => act.startsWith('tool'))));
	assert.deepEqual([facts, states], [[[], [], []], [['tool:A', 'tool:B'], ['tool:A', 'tool:B'], ['tool:A', 'tool:B']]]);
	assert.deepEqual(play(['say:A', 'tool:B', 'tool:A'], { kind: 'project_state', way: WAYS[0] }).trail.at(-1), 'tool:A -> A');
});

test('the check sees it when what is said again does not count', (t) => {
	clock(t);
	const store = MemoryStore.prototype as unknown as Record<string, unknown>, again = store.again;
	assert.equal(typeof again, 'function');
	store.again = () => undefined;
	t.after(() => { store.again = again; });
	assert.deepEqual(sweep('preference', 3, [['say:A', 'say:B']]).wrong.map(({ order, ends }) => [order.join(' '), ...ends.map((end) => end.held)]), [['say:A say:B say:A', 'B', 'A', 'A'], ['say:B say:A say:B', 'A', 'B', 'B']]);
});
