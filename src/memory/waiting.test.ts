import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Claim } from './extractor.ts';
import { MemoryStore, type Source } from './memory-store.ts';

// K50: the person forgets, corrects or rejects a record while a message or a summary that repeats it still waits to be
// learned from. That text is gone from it; what else it says is learned all the same.
const NPM = 'The Atlas repository installs packages with npm', DAY = 'Releases go out on Tuesdays', BOTH = `Remember: ${NPM}. Remember: ${DAY}.`;
const at = (minute: number) => new Date(Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000).toISOString();
const using = (fn: (s: MemoryStore) => void, options?: ConstructorParameters<typeof MemoryStore>[1]) => () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-waiting-')), s = new MemoryStore(dir, options);
	try { fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const typed = (id: string, minute: number, content: string, scope = '/p'): Source => ({ id: `user:${id}`, scope, kind: 'user', content, createdAt: at(minute) });
const said = (s: MemoryStore) => { s.capture(typed('a', 1, `Remember: ${NPM}.`)); s.finishEvolution(s.beginEvolution('user:a')!, [{ kind: 'preference', content: NPM }], 'model'); return s.readMemories().find((m) => m.content === NPM)!.id; };
const day: Claim[] = [{ kind: 'decision', content: DAY }];
const row = (s: MemoryStore) => (s as unknown as { db: { prepare(q: string): { get(): Record<string, unknown> } } }).db.prepare("SELECT state,failures,retry_at FROM sources WHERE id='user:b'").get();
const holds = (s: MemoryStore) => s.readMemories().filter((m) => ['confirmed', 'provisional'].includes(m.status)).map((m) => m.content).sort();

test('forgotten, corrected or called wrong: what else a waiting message says is learned, and that text not', () => {
	for (const [act, left] of [[(s: MemoryStore, id: string) => void s.act(id, 'forget'), []], [(s: MemoryStore, id: string) => void s.act(id, 'correct', 'The Atlas repository installs packages with pnpm'), ['The Atlas repository installs packages with pnpm']],
		[(s: MemoryStore, id: string) => void s.feedback(id, 'incorrect', 'user:x', new Date().toISOString()), []]] as [(s: MemoryStore, id: string) => void, string[]][]) using((s) => {
		const id = said(s);
		s.capture(typed('b', 2, BOTH));
		act(s, id);
		assert.equal(s.pending('/p'), 'user:b');
		const run = s.beginEvolution('user:b')!;
		assert.ok(!run.source.content.includes('npm') && run.source.content.includes(DAY), run.source.content);
		s.finishEvolution(run, [...day, { kind: 'preference', content: NPM }], 'model');
		assert.deepEqual(holds(s), [...left, DAY].sort());
	})();
});

test('the forget undone before it is learned from, the message is whole again', using((s) => {
	const id = said(s);
	s.capture(typed('b', 2, BOTH));
	s.undo(s.act(id, 'forget'));
	assert.equal(s.beginEvolution('user:b')!.source.content, BOTH);
}));

test('a message that says nothing else ends there, and so does one that cannot be told apart from it', using((s) => {
	const id = said(s);
	s.capture(typed('b', 2, `Remember: ${NPM}.`));
	s.capture(typed('c', 3, `\`\`\`\n${NPM}\n\`\`\`\nRemember: ${NPM}. Remember: ${DAY}.`));
	s.act(id, 'forget');
	assert.equal(s.pending('/p'), undefined);
}));

test('the same message twice, in words that do not tell which part of it is gone: the second is not learned from', using((s) => {
	const message = '记住：那个仓库装包走老办法。记住：发版在周二。';
	s.capture(typed('a', 1, message));
	s.finishEvolution(s.beginEvolution('user:a')!, [{ kind: 'preference', content: NPM }, ...day], 'model');
	s.capture(typed('b', 2, message));
	s.act(s.readMemories().find((m) => m.content === NPM)!.id, 'forget');
	assert.equal(s.pending('/p'), undefined);
}));

test('only what says the thing itself goes: a sentence on something else in the same place stays', using((s) => {
	const id = said(s), other = 'The Atlas repository has a script for fonts';
	s.capture(typed('b', 2, `Remember: ${NPM}. Remember: ${other}.`));
	s.act(id, 'forget');
	assert.match(s.beginEvolution('user:b')!.source.content, /has a script for fonts/u);
}));

test('a call under way was sent the text: what comes of it is not taken, and the message waits again without a failure', using((s) => {
	const id = said(s);
	s.capture(typed('b', 2, BOTH));
	const run = s.beginEvolution('user:b', false, undefined, undefined, 'p/m', { provider: 'p' })!;
	s.act(id, 'forget');
	assert.throws(() => s.finishEvolution(run, [{ kind: 'preference', content: 'npm installs the packages of Atlas' }], 'model'), /stale/u);
	s.failEvolution(run, 'stale');
	const { state, failures } = row(s);
	assert.deepEqual([state, failures, holds(s)], ['pending', 0, []]);
	assert.ok(!s.beginEvolution('user:b')!.source.content.includes('npm'));
}));

test('one that failed waits for its next attempt as before; a summary goes the same way', using((s) => {
	const id = said(s);
	s.capture(typed('b', 2, BOTH));
	s.failEvolution(s.beginEvolution('user:b')!, 'provider');
	const before = row(s);
	s.capture({ id: 'compact:c:1', scope: '/p', kind: 'summary', content: `## Key Decisions\n- ${NPM}\n- ${DAY}`, createdAt: at(3) });
	s.act(id, 'forget');
	assert.deepEqual([before.state, row(s)], ['failed', before]);
	assert.equal(s.beginEvolution('compact:c:1')!.source.content, `## Key Decisions\n- ${DAY}`);
}));

test('a summary of which nothing would be left to learn ends at once; a tool\'s observation of it goes whole', using((s) => {
	const id = said(s), fonts = 'The Atlas repository has a script for fonts';
	s.capture({ id: 'compact:c:1', scope: '/p', kind: 'summary', content: `## Notes\n${NPM}. ${fonts}.`, createdAt: at(3) });
	const state = (content: string) => { s.capture({ id: `compact:${content.length}:1`, scope: '/p', kind: 'summary', content: `## Progress\n### In Progress\n- ${content}`, createdAt: at(2) }); s.finishEvolution(s.beginEvolution(`compact:${content.length}:1`)!, [], 'model'); return s.readMemories().find((m) => m.kind === 'project_state' && m.content.includes(content))!; };
	const tests = state('The tests of the exporter are red'), docs = state('The docs are being written');
	s.capture({ id: 'progress:c:1', scope: '/p', kind: 'progress', content: `${tests.content}\nThe docs are out`, createdAt: at(5), targets: [tests.id, docs.id] });
	assert.equal(s.pending('/p'), 'progress:c:1', 'fixture');
	s.act(tests.id, 'forget');
	assert.equal(s.pending('/p'), 'compact:c:1');
	s.act(id, 'forget');
	assert.equal(s.pending('/p'), undefined);
}));

test('everything forgotten, nothing of what waits is learned', using((s) => {
	said(s);
	s.capture(typed('b', 2, BOTH));
	s.forgetAll('/p');
	assert.equal(s.pending('/p'), undefined);
}));

test('where a forget holds in every origin, the same in another one', using((s) => {
	const id = said(s);
	s.capture(typed('b', 2, BOTH, 'member-42'));
	s.capture(typed('c', 3, `Remember: ${NPM}.`, 'member-42'));
	s.act(id, 'forget');
	assert.equal(s.pending('member-42'), 'user:b');
	assert.ok(!s.beginEvolution('user:b')!.source.content.includes('npm'));
	assert.equal(s.beginEvolution('user:c'), undefined);
}, { legacyImport: false, sharedBlocks: true }));
