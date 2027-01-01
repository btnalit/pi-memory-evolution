import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from './memory-store.ts';
import { actsOf, describe, play, right, startClock, stopClock, sweep, type Kind } from '../../scripts/eval-orders/orders.ts';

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
	for (const order of ['say:A, say:B, say:A', 'say:A, say:B, undo, say:B', 'say:A, forget, talk:A, sum:B, sum:A', 'sum:A, sum:B, past:A', 'sum:A, sum:B, old:A', 'sum:A, sum:B, again:A', 'sum:A, sum:B, sum:A',
		'say:A, fix:B, late:A, say:A', 'say:A, clear, old:A, sum:A', 'say:A, sum:B, say:B, say:A', 'talk:A, sum:B, side:A, say:A', 'say:A, forget, again:A, forget, old:A'])
		for (const kind of ['preference', 'fact'] satisfies Kind[]) for (const same of [true, false]) {
			const acts = order.split(', '), end = play(acts, { kind, same });
			assert.ok(!end.idle && right(end) && end.trail.length === acts.length, describe({ order: acts, same: end, other: end }));
		}
	const states = actsOf('project_state').filter((act) => !actsOf('fact').includes(act));
	assert.deepEqual(states, ['tool:A', 'tool:B']);
	assert.deepEqual(play(['say:A', 'tool:B', 'tool:A'], { kind: 'project_state', same: true }).trail.at(-1), 'tool:A -> A');
});

test('the check sees it when what is said again does not count', (t) => {
	clock(t);
	const store = MemoryStore.prototype as unknown as Record<string, unknown>, again = store.again;
	assert.equal(typeof again, 'function');
	store.again = () => undefined;
	t.after(() => { store.again = again; });
	assert.deepEqual(sweep('preference', 3, ['say:A', 'say:B']).wrong.map(({ order, same, other }) => [order.join(' '), same.held, other.held]), [['say:A say:B say:A', 'B', 'A'], ['say:B say:A say:B', 'A', 'B']]);
});
