import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { saysNothing, withoutRefused } from './refused.ts';

// F34, invariant I18: what the person forgot, corrected or undid is not learned again from a summary of the conversation
// that still holds it. First the text alone, then what the store does with it; src/forgotten-summary.test.ts has the
// same through the whole extension.

const record = (r: string | { content: string; searchTerms: string[] }) => (typeof r === 'string' ? { content: r } : r) as DurableMemory;
type Records = Parameters<typeof record>[0][];
/** `text` without what says again one of `refused`, all turned down at 10. */
const left = (refused: Records, text: string, { records = [], said = [] }: { records?: Records; said?: { text: string; at: number }[] } = {}) =>
	withoutRefused(refused.map((r) => ({ was: record(r), at: 10 })), () => ({ records: records.map(record), said }))(text);

test('a line that says again what was turned down goes: reworded, in another language, or by its number alone', () => {
	const PORT = 'Database port is 7444.', MYSQL = 'The project database is MySQL.', POSTGRES = 'The project database is Postgres.', NPM = 'Use npm to install dependencies.';
	for (const [refused, line, goes, records] of [
		[PORT, 'The database of this service listens on port 7444', true],
		[PORT, '数据库端口是 7444', true],
		[PORT, 'Restarted on 7444.', true],
		['用 pnpm 装依赖。', 'Install packages through pnpm', true],
		[MYSQL, 'MySQL is the database of this project', true, [POSTGRES]],
		// What the person put in its place stays, and so does the news of the change.
		[MYSQL, 'The project database is Postgres', false, [POSTGRES]],
		[MYSQL, 'Database moved from MySQL to Postgres', false, [POSTGRES]],
		[NPM, 'Dependencies are installed with pnpm', false, ['Always use pnpm to install dependencies.']],
		// But not where the line still holds the number that was turned down.
		[PORT, 'Database port is 7444, not 8555', true, ['Database port is 8555.']],
		[PORT, 'Database port is 7444, it was 8555 before', true, ['Database port is 8555.']],
		// Another value of the same thing is another fact. A path or a hyphenated name is no value.
		[PORT, 'Database port is 8555', false],
		['Keep docs/embedding.md in sync with the options.', 'The options and docs/embedding.md are kept in sync for release-v2', true],
		['Retry webhooks 3 times.', 'Three reviewers, 3 days', false],
		['The security audit of the billing service began on 2026-05-04.', 'Lunch with Ana moved to 2026-05-04', false],
		// Work once open, and the news that it is done.
		['[pending] Move the Atlas database to Oslo.', '[done] Moved the Atlas database to Oslo', false],
		['[pending] Move the Atlas database to Oslo.', '[x] Move the Atlas database to Oslo', false],
		['[pending] Move the Atlas database to Oslo.', '[ ] Move the Atlas database to Oslo', true],
		['The staging host is lyra.', 'Log output goes to journald', false],
		// Two of its five words, or one of five.
		['Nightly backups land in the Oslo vault.', 'The vault for backups needs a second key', true],
		['Nightly backups land in the Oslo vault.', 'The vault needs a second key', false],
		// A short line with hardly a word of its own says a part of it.
		['The staging server in Oslo runs Debian and keeps nightly backups in the archive bucket Ana set up.', 'Oslo runs Debian', true],
	] as [string, string, boolean, string[]?][]) {
		assert.equal(left([refused], `## Context\n- ${line}\n- Ana reviews on Fridays`, { records: records ?? [] }), `## Context\n${goes ? '' : `- ${line}\n`}- Ana reviews on Fridays`, `${refused} / ${line}`);
	}
});

test('a very short record takes no line along that only touches the same everyday word, or names the user', () => {
	for (const [refused, line, goes] of [
		['Use the test database.', 'The test suite passes on the main branch', false],
		['Use the test database.', 'The test database is used for everything', true],
		['检查通过后再提交', '已提交解析器的改动', false],
		['用户现在用闪卡背单词', '用户要求标题用蓝色', false],
		['用户现在用闪卡背单词', '每天用闪卡背单词', true],
	] as const) assert.equal(left([refused], `- ${line}`), goes ? '' : `- ${line}`, `${refused} / ${line}`);
});

test('aliases find a line in another language, and do not hide that what stands since says it better', () => {
	const mysql = { content: 'The project database is MySQL.', searchTerms: ['database engine', '项目数据库'] };
	const text = '- Database engine of the project is Postgres (项目数据库)\n- Database engine of the project is MySQL (项目数据库)';
	assert.equal(left([mysql], text), '');
	assert.equal(left([mysql], text, { records: ['The project database is Postgres.'] }), text.split('\n')[0]);
	assert.equal(left([{ content: 'Toner is ordered from Lumen.', searchTerms: ['碳粉供应商', 'printer supplies'] }], '- 碳粉供应商还是那家老店'), '', 'no word of the record itself');
});

test('a line of several sentences loses only the one; headings and code stay, whoever speaks', () => {
	assert.equal(left(['The database port is 7444.'], [
		'## Port 7444', '- Moved the config to disk. The database listens on 7444 now. The staging host is lyra.', '1. 数据库端口是 7444。日志写到 journald。',
		'U: Restart it. The database port is 7444.', 'A: Restarted on 7444.', '```', 'port 7444', '```', '  - port 7444 here'].join('\n')),
	['## Port 7444', '- Moved the config to disk. The staging host is lyra.', '1. 日志写到 journald。', 'U: Restart it.', '```', 'port 7444', '```'].join('\n'));
});

test('what is indented under a line that goes, goes with it; under one that only loses a sentence it stays', () => {
	const OSLO = 'The staging servers are in Oslo.';
	const production = '- Production servers:\n  - run Debian 12';
	assert.equal(left([OSLO], `${production}\n- Staging servers (Oslo):\n  - are wiped every Sunday night\n\n    at two\n- Ana reviews on Fridays`), `${production}\n\n- Ana reviews on Fridays`);
	assert.equal(left([OSLO], `- Servers:\n  - Staging servers are in Oslo\n    wiped on Sundays\n  - Production runs Debian 12`), '- Servers:\n  - Production runs Debian 12');
	assert.equal(left([OSLO], `- Staging servers are in Oslo. Ana set them up.\n  - She has the keys`), '- Ana set them up.\n  - She has the keys');
	// A block of code under it too, however it is indented; what follows is read as ever.
	for (const [open, close] of [['  ```', '  ```'], ['  ```', '```']])
		assert.equal(left([OSLO], `- Staging servers are in Oslo\n${open}\nssh stage\n${close}\n- Staging servers in Oslo run Debian\n- Ana reviews on Fridays`), '- Ana reviews on Fridays');
	assert.equal(left([OSLO], `Staging servers are in Oslo\n\`\`\`\nssh stage\n\`\`\``), '```\nssh stage\n```', 'not one beside it');
});

test('a heading says whether the work under it is open', () => {
	const MOVE = 'Move the Atlas database to Oslo';
	assert.equal(left([`[pending] ${MOVE}.`], `### Done\n- ${MOVE}\n### Next Steps\n- ${MOVE}\n- [x] ${MOVE}\n### Notes\n- ${MOVE}`),
		`### Done\n- ${MOVE}\n### Next Steps\n- [x] ${MOVE}\n### Notes`);
});

test('what the person said again themselves stays, from then on and as far as they said it', () => {
	const NPM = 'Use npm to install dependencies.', text = '- Install dependencies with npm\n- The staging host is lyra';
	const again = 'Fine. From now on use npm to install all dependencies.';
	assert.equal(left([NPM], text, { said: [{ text: again, at: 11 }] }), text);
	assert.equal(left([NPM], text, { said: [{ text: again, at: 9 }] }), '- The staging host is lyra', 'said before they turned it down');
	assert.equal(left([NPM], text, { said: [{ text: 'Order toner for the printer.', at: 11 }] }), '- The staging host is lyra', 'something else');
	assert.equal(left(['The database port is 7444.'], '- Database port is 7444', { said: [{ text: 'The database port moved.', at: 11 }] }), '', 'without the number');
});

test('saying no to it keeps no line that asks for it, and the other way round', () => {
	for (const [refused, since, old, now] of [
		['Always install packages with yarn.', 'From now on never use yarn to install packages.', 'Packages are installed with yarn', 'Never use yarn to install packages'],
		['用 yarn 装依赖', '以后不要再用 yarn 装依赖了', '用户习惯用 yarn 装依赖', '不要用 yarn 装依赖'],
		['晚上不能直接推送到主分支', '晚上可以直接推送到主分支', '晚上不能直接推送到主分支', '晚上可以直接推送到主分支'],
	] as const) for (const stands of [{ records: [since] }, { said: [{ text: since, at: 11 }] }])
		assert.equal(left([refused], `- ${old}\n- ${now}`, stands), `- ${now}`, `${refused} / ${since}`);
});

test('what was said since is asked for only when a line would go', () => {
	const cut = withoutRefused([{ was: record('The database port is 7444.'), at: 10 }], () => assert.fail('asked'));
	assert.equal(cut('## Goal\n- Ship the parser'), '## Goal\n- Ship the parser');
});

test('a summary of headings and "none" says nothing', () => {
	assert.equal(saysNothing('## Goal\n- (none)\n\n## Next Steps\n1. None'), true);
	assert.equal(saysNothing('## Goal\n- Ship it'), false);
});

// In the store. Every source and act is an hour after the one before; the conversation began before all of them.
const HOUR = 3_600_000;
interface Hand {
	s: MemoryStore;
	/** A message of the person's; `learned` is what the model answers, nothing said means it waits. */
	say: (id: string, content: string, learned?: string[]) => void;
	/** A summary of the conversation, as it is stored. */
	sum: (id: string, content: string, options?: { began?: number; ancestors?: string[]; turns?: string[]; scope?: string }) => { content: string; turns?: string[]; state: string };
	/** What goes to the learning model for a source, if anything does. */
	sent: (id: string) => { content: string; turns?: string[] } | undefined;
	act: (match: RegExp, type: 'forget' | 'correct', value?: string) => string;
	undo: (event: string) => string;
	of: (match: RegExp) => DurableMemory;
	live: (match: RegExp) => number;
	dream: (...changes: DurableMemory[]) => string;
}
const using = (fn: (h: Hand) => void) => (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-refused-')), start = Date.parse('2026-06-01T08:00:00Z');
	let clock = start;
	t.mock.timers.enable({ apis: ['Date'], now: clock });
	const s = new MemoryStore(dir);
	const later = <T>(write: () => T): T => { t.mock.timers.setTime(clock += HOUR); return write(); };
	const live = (match: RegExp) => s.readMemories().filter((m) => ['provisional', 'confirmed'].includes(m.status) && match.test(m.content));
	const h: Hand = { s,
		say: (id, content, learned) => {
			assert.ok(later(() => s.capture({ id, scope: '/p', kind: 'user', content, createdAt: new Date().toISOString() })));
			if (learned) s.finishEvolution(s.beginEvolution(id)!, learned.map((text) => ({ kind: 'fact' as const, content: text })), 'model');
		},
		sum: (id, content, { began = start, ancestors, turns, scope = '/p' } = {}) => {
			assert.ok(later(() => s.capture({ id, scope, kind: 'summary', content, createdAt: new Date().toISOString() }, { earliest: () => began, ...(ancestors ? { ancestors } : {}), ...(turns ? { turns } : {}) })));
			const row = (s as unknown as { db: { prepare(q: string): { get(id: string): Record<string, unknown> } } }).db.prepare('SELECT data,state FROM sources WHERE id=?').get(id);
			return { ...JSON.parse(String(row.data)), state: row.state };
		},
		sent: (id) => { const run = s.beginEvolution(id, true); if (run) s.finishEvolution(run, [], 'model'); return run?.source; },
		act: (match, type, value) => later(() => s.act(h.of(match).id, type, value)),
		undo: (event) => later(() => s.undo(event)),
		of: (match) => { const found = live(match); assert.equal(found.length, 1, `fixture: ${match}`); return found[0]!; },
		live: (match) => live(match).length,
		dream: (...changes) => later(() => {
			const event = s.applyDream(changes, new Map(changes.map((m) => [m.id, m.revision - 1])), 'model', 'Dream 0a1b2c3d model: merged=1');
			assert.ok(event, 'fixture');
			return event;
		}) };
	try { fn(h); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const RACK = 'The Lisbon rack is called walrus.', AGAIN = '## Critical Context\n- The rack in Lisbon is named walrus', KEPT = '- Deploys go out on Tuesdays';
const TEXT = `${AGAIN}\n${KEPT}`, REST = `## Critical Context\n${KEPT}`;

test('a summary is filed without it once the person forgot or corrected it, unless its conversation began after that', using((h) => {
	assert.equal(h.sum('compact:s0:1', TEXT).content, TEXT, 'nothing turned down');
	h.say('user:s1:m', RACK, [RACK]);
	h.undo(h.act(/is called walrus/u, 'forget'));
	assert.equal(h.sum('compact:s1:1', TEXT).content, TEXT, 'the forget was taken back');
	h.act(/is called walrus/u, 'forget');
	assert.equal(h.sum('compact:s1:2', TEXT).content, REST);
	assert.equal(h.sum('compact:s2:1', TEXT, { began: Date.now() }).content, TEXT, 'who says it in a new conversation says it anew');
	assert.equal(h.live(/named walrus/u), 1, 'and it is drafted from there');
	assert.equal(h.sum('compact:s3:1', TEXT, { scope: '/q' }).content, TEXT, 'no more than a block, it does not reach another directory');
}));

test('a correction: the old value goes, the new one stays, and the old one again once it is undone', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	const both = '## Critical Context\n- The rack in Lisbon is named walrus\n- The rack in Lisbon is named otter';
	const corrected = h.act(/walrus/u, 'correct', 'The Lisbon rack is called otter.');
	assert.equal(h.sum('compact:s1:1', both).content, '## Critical Context\n- The rack in Lisbon is named otter');
	h.undo(corrected);
	assert.equal(h.sum('compact:s1:2', both).content, '## Critical Context\n- The rack in Lisbon is named walrus');
}));

test('a summary already waiting goes to the model without it; the store keeps it whole, for when the forget is taken back', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	h.sum('compact:s1:1', TEXT);
	h.sum('compact:s1:2', TEXT);
	const forgotten = h.act(/is called walrus/u, 'forget');
	assert.equal(h.sent('compact:s1:1')!.content, REST);
	assert.equal(h.s.sourceContent('compact:s1:1')!.content, TEXT);
	h.undo(forgotten);
	assert.equal(h.sent('compact:s1:2')!.content, TEXT);
}));

test("the person's own messages are never cut, and what they said since keeps its line, learned from or not", using((h) => {
	h.say('user:s1:m1', RACK, [RACK]);
	h.act(/is called walrus/u, 'forget');
	const message = 'Hold on, keep that one. Our rack in Lisbon is called walrus. And order toner.';
	h.say('user:s1:m2', message);
	assert.equal(h.sum('compact:s1:1', TEXT).content, TEXT);
	assert.equal(h.sent('user:s1:m2')!.content, message);
}));

test('what the person stated since, in another language, keeps the line the record of it says', using((h) => {
	const line = '## Critical Context\n- Dependencies are installed with pnpm';
	h.say('user:s1:m', 'Use npm to install dependencies.', ['Use npm to install dependencies.']);
	h.act(/npm/u, 'forget');
	assert.equal(h.sum('compact:s1:1', line).content, '## Critical Context', 'fixture');
	h.say('user:s1:n', '以后装依赖都用 pnpm。', ['Always use pnpm to install dependencies.']);
	assert.equal(h.sum('compact:s1:2', line).content, line);
}));

test('with nothing left it is filed as done: no request, nothing waits, and the stretch counts as filed', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	h.sum('compact:s1:1', AGAIN);
	h.act(/is called walrus/u, 'forget');
	assert.deepEqual([h.sent('compact:s1:1'), h.s.pending(undefined, true)], [undefined, undefined], 'one that waited');
	const filed = h.sum('compact:s1:2', AGAIN);
	assert.deepEqual([filed.content, filed.state], ['## Critical Context', 'done']);
	assert.equal(h.sent('compact:s1:2'), undefined);
}));

test("the person's turns kept with a summary go the same way, when it is filed and when it waited", using((h) => {
	h.s.traceResident('s1', [{ habit: 'h', pattern: 'p' }] as never);
	const turns = [`Remember: ${RACK}`, 'Label it before lunch. The rack in Lisbon is named walrus.', 'Fix the footer.'], rest = ['Label it before lunch.', 'Fix the footer.'];
	h.say('user:s1:m', RACK, [RACK]);
	assert.deepEqual(h.sum('compact:s1:1', TEXT, { turns }).turns, turns);
	h.act(/is called walrus/u, 'forget');
	assert.deepEqual(h.sum('compact:s1:2', REST, { turns }).turns, rest, 'though the summary itself does not say it');
	assert.equal(h.sum('compact:s1:3', REST, { turns: turns.slice(0, 1) }).turns, undefined);
	assert.deepEqual(h.sent('compact:s1:1')!.turns, rest);
}));

test('the first line of a session tail is ours and stays, whatever it shares with a record', using((h) => {
	const header = 'Last turns of a session, the user and the assistant:', tail = `${header}\nU: Restart the rack.\nA: The rack in Lisbon is named walrus.`;
	h.say('user:s1:m', 'The last turns of a session are kept.', ['The last turns of a session are kept.']);
	h.say('user:s1:n', RACK, [RACK]);
	h.act(/last turns/u, 'forget'); h.act(/walrus/u, 'forget');
	assert.equal(h.sum('tail:s1:1', tail).content, `${header}\nU: Restart the rack.`);
}));

test('undoing a merge or a rewrite of dreaming turns nothing down: the lines of both records stay', using((h) => {
	const SLOTS = 'The Lisbon rack walrus has 42 slots.', ROOM = 'The Lisbon rack walrus sits in the cellar.', text = `## Critical Context\n- The rack walrus in Lisbon has 42 slots\n- The rack walrus in Lisbon sits in the cellar`;
	h.say('user:s1:m', SLOTS, [SLOTS]); h.say('user:s1:n', ROOM, [ROOM]);
	const next = (m: DurableMemory, change: Partial<DurableMemory>) => ({ ...m, revision: m.revision + 1, updatedAt: new Date().toISOString(), ...change });
	const [slots, room] = [h.of(/42/u), h.of(/cellar/u)], now = () => h.s.memory(room.id)!;
	const merged = h.dream(next(slots, { status: 'forgotten', supersededBy: room.id }), next(room, { content: 'The Lisbon rack walrus has 42 slots and sits in the cellar.' }));
	h.undo(merged);
	assert.equal(h.sum('compact:s1:1', text).content, text);
	h.undo(h.dream(next(now(), { content: 'The Lisbon rack walrus stands in the cellar.' })));
	assert.equal(h.sum('compact:s1:2', text).content, text);
	// Nor does taking such an undo back, which merges them again.
	const again = h.dream(next(h.s.memory(slots.id)!, { status: 'forgotten', supersededBy: room.id }), next(now(), { content: 'The Lisbon rack in the cellar has 42 slots.' }));
	h.undo(h.undo(again));
	assert.equal(h.s.memory(slots.id)!.status, 'forgotten', 'fixture');
	assert.equal(h.sum('compact:s1:3', text).content, text);
	h.s.act(room.id, 'forget');
	assert.doesNotMatch(h.sum('compact:s1:4', text).content, /cellar/u, 'while a forget does');
}));

test('forgetting a record something newer replaced counts too, until it is undone', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	const old = h.of(/walrus/u);
	h.say('user:s1:n', 'The Lisbon rack is labelled otter now, not walrus.');
	h.s.finishEvolution(h.s.beginEvolution('user:s1:n')!, [{ kind: 'fact', content: 'The Lisbon rack is labelled otter.', replaces: old.id }], 'model');
	assert.ok(h.s.memory(old.id)!.supersededBy, 'fixture');
	assert.equal(h.sum('compact:s1:1', TEXT).content, TEXT, 'what learning replaced was not turned down');
	const forgotten = h.s.act(old.id, 'forget');
	assert.equal(h.s.quotable()('user:s1:m'), false, 'nor is its source quoted from');
	assert.equal(h.sum('compact:s1:2', TEXT).content, REST);
	h.undo(forgotten);
	assert.equal(h.s.quotable()('user:s1:m'), true);
	assert.equal(h.sum('compact:s1:3', TEXT).content, TEXT);
}));

test('an open item a cut line still lists is not dropped from memory; one that is gone from the list is', using((h) => {
	const list = (...items: string[]) => `## Progress\n### In Progress\n${items.map((i) => `- [ ] ${i}`).join('\n')}\n## Critical Context\n${KEPT}`;
	const [EXPORT, IMPORT, LOG] = ['Move the billing export job to the Lisbon runner', 'Move the billing import job to the Lisbon runner', 'Write the changelog for the shop release'];
	h.sum('compact:s1:1', list(EXPORT, IMPORT, LOG));
	h.act(/import job/u, 'forget');
	assert.doesNotMatch(h.sum('compact:s1:2', list(EXPORT, IMPORT), { ancestors: ['compact:s1:1'] }).content, /export|import/u, 'fixture: the neighbour goes with it');
	assert.deepEqual([h.live(/export job/u), h.live(/import job/u), h.live(/changelog/u)], [1, 0, 0]);
}));

test('a cut line that says an open item is done does not keep the item open', using((h) => {
	const list = (box: string) => `## Progress\n- [${box}] Move the billing export job to the Lisbon runner\n## Critical Context\n${KEPT}`;
	h.sum('compact:s1:1', list(' '));
	h.say('user:s1:m', 'The billing import job runs on the Lisbon runner.', ['The billing import job runs on the Lisbon runner.']);
	h.act(/import job/u, 'forget');
	assert.equal(h.live(/export job/u), 1, 'fixture');
	assert.doesNotMatch(h.sum('compact:s1:2', list('x'), { ancestors: ['compact:s1:1'] }).content, /export/u, 'fixture');
	assert.equal(h.live(/export job/u), 0);
}));
