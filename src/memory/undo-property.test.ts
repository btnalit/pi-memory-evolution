import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore } from './memory-store.ts';
import { Database } from './sqlite.ts';
import { fingerprint } from './privacy.ts';

// A seeded sequence of user operations: after each step every rejected text has a block row, and for
// any event, undo then redo gives back the state after the event, and undoing the redo gives back the
// state after the first undo (records and block rows alike).
const SUMMARY = '## Critical Context\n- Atlas database port is 5432.\n- Deploys go to the staging cluster.\n- Reports are sent on Fridays.';
const TEXTS = ['Atlas database port is 5432.', 'Deploys go to the staging cluster.', 'Reports are sent on Fridays.', 'Atlas database port is 6543.'];
const rng = (seed: number) => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

// Learning that replaces a record blocks the text it replaced without any record rejecting it.
let learned = 0;
function learn(s: MemoryStore, replaces: string, content: string): string | undefined {
	const id = `learn-${++learned}`;
	s.capture({ id, scope: '/p', kind: 'user', content: `Remember: ${content}`, createdAt: new Date().toISOString() });
	const job = s.beginEvolution(id);
	if (!job) return undefined;
	s.finishEvolution(job, [{ kind: 'fact', content, replaces }], 'model');
	return s.history('/p')[0]?.id;
}

function snapshot(s: MemoryStore, stateDir: string) {
	const records = s.readMemories().map((m) => ({ id: m.id, status: m.status, content: m.content, layer: m.layer,
		suppressed: [...(m.suppressedHashes ?? [])].sort(), partners: [...(m.conflictsWith ?? [])].sort() })).sort((a, b) => a.id.localeCompare(b.id));
	const db = new Database(join(stateDir, 'memory.sqlite'));
	try { return { records, blocked: db.prepare('SELECT scope,hash FROM blocked ORDER BY scope,hash').all().map((r) => `${r.scope} ${r.hash}`) }; } finally { db.close(); }
}
function invariant(s: MemoryStore, stateDir: string, where: string) {
	const { records, blocked } = snapshot(s, stateDir);
	const scopes = new Map(s.readMemories().map((m) => [m.id, m.scope]));
	for (const m of records) for (const hash of m.suppressed) assert.ok(blocked.includes(`${scopes.get(m.id)} ${hash}`), `${where}: a rejected text has no block row`);
}

test('undo and redo are exact inverses over random sequences, and every rejected text stays blocked', () => {
	for (let seed = 1; seed <= 240; seed++) {
		const random = rng(seed), pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
		const dir = mkdtempSync(join(tmpdir(), 'pme-undo-prop-')), stateDir = join(dir, 'state');
		const s = new MemoryStore(stateDir);
		try {
			s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
			const events: string[] = [];
			for (let step = 0; step < 20; step++) {
				const all = s.readMemories('/p'), live = all.filter((m) => m.status !== 'forgotten');
				if (!live.length) break;
				const m = pick(live), other = pick(live);
				let event: string | undefined;
				try {
					switch (pick(['forget', 'correct', 'conflict', 'settle', 'resolve', 'wrong', 'right', 'pin', 'learn', 'learn', 'undo', 'undo'])) {
						case 'forget': event = s.act(m.id, 'forget'); break;
						case 'correct': event = s.act(m.id, 'correct', pick(TEXTS)); break;
						case 'conflict': event = s.act(m.id, 'conflict', other.id); break;
						case 'settle': event = s.settleConflict(m.id); break;
						case 'resolve': event = s.act(m.id, 'resolve'); break;
						case 'wrong': event = s.feedback(m.id, 'incorrect'); break;
						case 'right': event = s.feedback(m.id, 'accurate'); break;
						case 'pin': event = s.act(m.id, 'pin'); break;
						case 'learn': event = learn(s, m.id, pick(TEXTS)); break;
						case 'undo': if (events.length) event = s.undo(pick(events.slice(-3))); break;
					}
				} catch { continue; }
				if (!event) continue;
				events.push(event);
				const where = `seed ${seed} step ${step}`;
				invariant(s, stateDir, where);
				if (random() < 0.5) continue;
				const after = snapshot(s, stateDir);
				let undone: string;
				try { undone = s.undo(event); } catch { continue; }
				invariant(s, stateDir, `${where} undo`);
				const afterUndo = snapshot(s, stateDir);
				// A message captured in between changes no record, so the redo stays exact.
				if (random() < 0.5) s.capture({ id: `chat-${seed}-${step}`, scope: '/p', kind: 'user', content: 'Thanks, that looks good.', createdAt: new Date().toISOString() });
				const redone = s.undo(undone);
				invariant(s, stateDir, `${where} redo`);
				assert.deepEqual(snapshot(s, stateDir), after, `${where}: undo then redo gives back the state after the event`);
				events.push(undone, redone);
				if (random() < 0.5) {
					events.push(s.undo(redone));
					assert.deepEqual(snapshot(s, stateDir), afterUndo, `${where}: undoing the redo gives back the state after the undo`);
				}
			}
		} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	}
});

// Only the texts that are rejected grow with it: each undo says no to what it takes away.
test('one change after another can be undone, the newest first, and each gives back what was before it', () => {
	let undone = 0;
	for (let seed = 1; seed <= 120; seed++) {
		const random = rng(seed), pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
		const dir = mkdtempSync(join(tmpdir(), 'pme-undo-steps-')), s = new MemoryStore(join(dir, 'state'));
		const inUse = () => s.readMemories('/p').filter((m) => m.status !== 'forgotten').map((m) => ({ id: m.id, status: m.status, content: m.content, kind: m.kind, layer: m.layer,
			evidence: m.evidence, feedback: m.feedback, updatedAt: m.updatedAt, partners: [...(m.conflictsWith ?? [])].sort() })).sort((a, b) => a.id.localeCompare(b.id));
		try {
			s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
			const steps: { event: string; before: ReturnType<typeof inUse>; what: string }[] = [];
			for (let step = 0; step < 8; step++) {
				const live = s.readMemories('/p').filter((m) => m.status !== 'forgotten');
				if (!live.length) break;
				const m = pick(live), other = pick(live), before = inUse(), what = pick(['forget', 'correct', 'conflict', 'settle', 'resolve', 'wrong', 'right', 'pin', 'learn', 'learn', 'learn'] as const);
				try {
					const event = what === 'forget' || what === 'pin' || what === 'resolve' ? s.act(m.id, what) : what === 'correct' ? s.act(m.id, 'correct', pick(TEXTS)) : what === 'conflict' ? s.act(m.id, 'conflict', other.id)
						: what === 'settle' ? s.settleConflict(m.id) : what === 'learn' ? learn(s, m.id, pick(TEXTS)) : s.feedback(m.id, what === 'right' ? 'accurate' : 'incorrect');
					if (event && !steps.some((one) => one.event === event)) steps.push({ event, before, what });
				} catch { /* refused: nothing changed */ }
			}
			for (const { event, before, what } of steps.reverse()) {
				const was = s.readMemories('/p');
				s.undo(event); undone++;
				const now = new Map(s.readMemories('/p').map((m) => [m.id, m.revision]));
				assert.ok(was.every((m) => now.get(m.id)! >= m.revision), `seed ${seed}: ${what}: no record goes back to a revision it had`);
				assert.deepEqual(inUse(), before, `seed ${seed}: ${what}, of ${steps.map((one) => one.what).join(' < ')}`);
			}
		} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	}
	assert.ok(undone > 300, `${undone} undone`);
});

test('what was really changed since is not undone', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-undo-since-')), s = new MemoryStore(join(dir, 'state'));
	try {
		s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		const { id } = s.readMemories('/p').find((m) => m.content === TEXTS[0])!, first = s.act(id, 'correct', TEXTS[3]!), second = s.feedback(id, 'useful')!;
		assert.throws(() => s.undo(first), /Memory changed since this event/u);
		s.undo(second);
		s.undo(first);
		assert.equal(s.readMemories('/p').find((m) => m.id === id)!.content, TEXTS[0]);
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Records the redo does not touch may change between an undo and its redo. The redo then still keeps
// every rejected text blocked, never blocks a text an active record holds unless something rejects it
// or a record is conflicted over it, and refuses rather than set aside words another record now holds.
function noStaleBlock(s: MemoryStore, stateDir: string, where: string) {
	const { blocked } = snapshot(s, stateDir), all = s.readMemories();
	for (const m of all) {
		if (m.status === 'forgotten' || m.status === 'conflicted' || !blocked.includes(`${m.scope} ${fingerprint(m.content)}`)) continue;
		const hash = fingerprint(m.content);
		const why = all.some((x) => x.scope === m.scope && (x.suppressedHashes ?? []).includes(hash))
			|| all.some((x) => x.scope === m.scope && x.status === 'conflicted' && fingerprint(x.content) === hash);
		assert.ok(why, `${where}: an active record's text is blocked with no reason`);
	}
}

test('a redo after other changes keeps blocks consistent with the store as it is now', () => {
	let redone = 0, refused = 0;
	for (let seed = 1; seed <= 120; seed++) {
		const random = rng(seed * 7919), pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
		const dir = mkdtempSync(join(tmpdir(), 'pme-undo-mixed-')), stateDir = join(dir, 'state');
		const s = new MemoryStore(stateDir);
		const op = (): string | undefined => {
			const live = s.readMemories('/p').filter((m) => m.status !== 'forgotten');
			if (!live.length) return undefined;
			const m = pick(live), other = pick(live);
			switch (pick(['forget', 'correct', 'conflict', 'settle', 'resolve', 'wrong', 'right', 'pin'])) {
				case 'forget': return s.act(m.id, 'forget');
				case 'correct': return s.act(m.id, 'correct', pick(TEXTS));
				case 'conflict': return s.act(m.id, 'conflict', other.id);
				case 'settle': return s.settleConflict(m.id);
				case 'resolve': return s.act(m.id, 'resolve');
				case 'wrong': return s.feedback(m.id, 'incorrect');
				case 'right': return s.feedback(m.id, 'accurate');
				default: return s.act(m.id, 'pin');
			}
		};
		try {
			s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
			for (let step = 0; step < 20; step++) {
				const where = `seed ${seed} step ${step}`;
				let event: string | undefined;
				try { event = op(); } catch { continue; }
				if (!event) continue;
				let undone: string;
				try { undone = s.undo(event); } catch { continue; }
				for (let k = Math.floor(random() * 3); k > 0; k--) try { op(); } catch { /* refused: fine */ }
				try { s.undo(undone); redone++; } catch (error) { assert.match((error as Error).message, /Memory changed since this event/u); refused++; }
				invariant(s, stateDir, `${where} redo`);
				noStaleBlock(s, stateDir, `${where} redo`);
			}
		} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	}
	assert.ok(redone > 100 && refused > 0, `both outcomes exercised (${redone} redone, ${refused} refused)`);
});

test('a redo does not leave a text blocked after a conflict over it was settled in between', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-undo-settled-')), stateDir = join(dir, 'state');
	const s = new MemoryStore(stateDir);
	try {
		s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		const by = (text: string) => s.readMemories('/p').find((m) => m.content === text && m.status !== 'forgotten')!;
		const [a, b, c] = TEXTS.slice(0, 3).map(by);
		s.act(b.id, 'conflict', c.id);
		const corrected = s.act(a.id, 'correct', b.content);
		const undone = s.undo(corrected);
		s.act(b.id, 'resolve');
		s.undo(undone);
		const { blocked } = snapshot(s, stateDir);
		assert.equal(by(b.content).status, 'confirmed');
		assert.ok(!blocked.includes(`/p ${fingerprint(b.content)}`), 'the confirmed text is not left blocked');
		// An export leaves hashes out, the block rows an undo recorded included.
		const exported = JSON.parse(readFileSync(s.export().file, 'utf8')) as { events: Record<string, unknown>[] };
		assert.ok(exported.events.some((e) => e.undoes !== undefined) && exported.events.every((e) => e.blocks === undefined));
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('with nothing changed in between, a redo is exact even over a block no record gives a reason for', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-undo-reasonless-')), stateDir = join(dir, 'state');
	const s = new MemoryStore(stateDir);
	try {
		s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		const by = (text: string) => s.readMemories('/p').find((m) => m.content === text && m.status !== 'forgotten')!;
		const port = by(TEXTS[0]!);
		learn(s, port.id, TEXTS[3]!);
		assert.ok(snapshot(s, stateDir).blocked.includes(`/p ${fingerprint(TEXTS[0]!)}`), 'learning blocked the text it replaced');
		// A record corrected to the replaced text: the block stays, with no record rejecting it.
		const event = s.act(by(TEXTS[2]!).id, 'correct', TEXTS[0]!);
		const after = snapshot(s, stateDir);
		const undone = s.undo(event);
		// A message captured in between records an event that changes no record.
		s.capture({ id: 'chat', scope: '/p', kind: 'user', content: 'Thanks, that looks good.', createdAt: new Date().toISOString() });
		s.undo(undone);
		assert.deepEqual(snapshot(s, stateDir), after, 'the redo gives back the block rows too');
		// The same block, lifted by an undone conflict: the redo puts it back instead of refusing.
		const fridays = by(TEXTS[1]!);
		s.act(fridays.id, 'correct', TEXTS[0]!);
		const conflict = s.act(fridays.id, 'conflict', by(TEXTS[3]!).id);
		const afterConflict = snapshot(s, stateDir);
		const undoneConflict = s.undo(conflict);
		assert.doesNotThrow(() => s.undo(undoneConflict));
		assert.deepEqual(snapshot(s, stateDir), afterConflict);
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a redo keeps the block of a text a record moved back into its scope rejects', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-undo-adopt-')), stateDir = join(dir, 'state');
	const base = { version: 1, sourceEntryId: 'entry', createdAt: '2026-09-01T00:00:00Z' };
	const old = 'Database port is 5432.';
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, 'memories.jsonl'), [{ ...base, id: 'B', kind: 'fact', content: old }, { ...base, id: 'D', kind: 'fact', content: 'Reports are sent on Fridays.' }]
		.map((r) => JSON.stringify(r)).join('\n'));
	writeFileSync(join(stateDir, 'memory-actions.jsonl'), JSON.stringify({ ...base, memoryId: 'B', type: 'correct', createdAt: '2026-09-02T00:00:00Z', content: 'Database port is 9999.' }));
	const s = new MemoryStore(stateDir);
	try {
		// B, corrected away from the old port in the ledger, moves to another scope and back (an undone
		// adopt, recorded in that other scope) between an undo in `legacy` and its redo.
		const adopt = s.act('B', 'adopt', 'member-x');
		s.act('D', 'correct', old);
		s.feedback('D', 'incorrect');
		const undone = s.undo(s.act('D', 'resolve'));
		s.undo(adopt);
		assert.ok(s.readMemories().find((m) => m.id === 'B')!.suppressedHashes?.includes(fingerprint(old)));
		s.undo(undone);
		invariant(s, stateDir, 'redo');
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a redo that would set aside words another record now holds is refused', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-undo-twin-')), stateDir = join(dir, 'state');
	const s = new MemoryStore(stateDir);
	try {
		s.capture({ id: 'seed', scope: '/p', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		const [a, d] = s.readMemories('/p');
		const wrong = s.feedback(a!.id, 'incorrect')!;
		const undone = s.undo(wrong);
		s.act(d!.id, 'correct', a!.content);
		const before = snapshot(s, stateDir);
		assert.throws(() => s.undo(undone), /Memory changed since this event/u);
		assert.deepEqual(snapshot(s, stateDir), before, 'nothing changed');
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
