import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startClock, stopClock } from '../../scripts/eval-orders/orders.ts';
import { playProfile, sweepProfile } from '../../scripts/eval-orders/profile.ts';

// F46, for the line the profile makes of a rule (scripts/eval-orders/profile.ts). Orders of three acts run in the job of
// their own (`npm run test:orders`).
test('the line of the profile ends where the rules say: every order of two acts, and longer ones that used to end wrong', async (t) => {
	startClock(); t.after(stopClock);
	const { orders, wrong } = await sweepProfile(2);
	assert.ok(orders > 20, `${orders} orders`);
	assert.deepEqual(wrong, []);
	for (const order of ['say:A, say:B, say:A', 'say:A, line, say:A', 'say:A, record, undo', 'say:A, fix:B, say:A', 'say:B, say:A, fix:B, undo'])
		for (const same of [true, false]) for (const named of [true, false]) for (const each of [true, false]) {
			const { idle, held, trail } = await playProfile(order.split(', '), { same, named, each });
			// With no dreaming in between there is no line yet to act on.
			assert.equal(!!idle, !each && /line|fix/u.test(order), order);
			if (!idle) assert.equal(held, 'A', `${order}, ${JSON.stringify({ same, named, each })}: ${trail.join('; ')}`);
		}
});
