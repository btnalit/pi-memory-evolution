// Entity links: measure them on a real store before deciding to keep them. Read-only.
//
//   node scripts/eval-entity-links.mjs --synthetic
//   node scripts/eval-entity-links.mjs <copy of memory.sqlite> [questions.jsonl]
//
// Work on a COPY of the database (`cp ~/.pi/.../memory.sqlite /tmp/m.sqlite`, plus the -wal file if
// present). The script opens it read-only and writes nothing, but a copy keeps a running Pi out of it.
//
// questions.jsonl, one object per line (ids are memory ids; `/memory explain <query>` shows them):
//   {"kind":"multi-hop","prompt":"Hermes 的记忆库端口是多少","expect":["<id of the port record>"],"allow":["<id of the Hermes record>"]}
//   {"kind":"single-hop","prompt":"...","expect":["<id>"]}
//   {"kind":"unrelated","prompt":"帮我写一个快速排序","expect":[]}
// `expect` must all be selected for a hit; anything selected outside `expect` and `allow` is counted
// as an extra. Without a questions file, only the store's shape and sample links are printed.
import { readFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { retrieveMemories } from '../src/memory/retriever.ts';
import { entityKeys, hubLimit } from '../src/memory/entities.ts';

const [arg, questionFile] = process.argv.slice(2);
if (!arg) { console.error('usage: node scripts/eval-entity-links.mjs --synthetic | <memory.sqlite copy> [questions.jsonl]'); process.exit(2); }
const now = Date.now();
let records, questions = [];
if (arg === '--synthetic') {
	const fixture = JSON.parse(readFileSync(new URL('./fixtures/entity-links-synthetic.json', import.meta.url), 'utf8'));
	records = fixture.records.map((r) => ({ kind: 'fact', scope: '/synthetic', sourceEntryId: 's-' + r.id, createdAt: new Date(now - 86_400_000).toISOString(),
		updatedAt: new Date(now - 86_400_000).toISOString(), revision: 1, layer: 'durable', status: 'confirmed', ...r }));
	questions = fixture.questions;
} else {
	if (!existsSync(arg)) { console.error(`no such file: ${arg}`); process.exit(2); }
	const db = new DatabaseSync(arg, { readOnly: true });
	records = db.prepare('SELECT data FROM memories').all().map((row) => JSON.parse(String(row.data)));
	db.close();
	if (questionFile) questions = readFileSync(questionFile, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}
const activeRecords = records.filter((m) => m.status !== 'forgotten' && m.status !== 'conflicted');
const byId = new Map(records.map((m) => [m.id, m]));
const short = (text, n = 60) => text.replace(/\s+/gu, ' ').slice(0, n);

// 1. Shape: how many records carry a name, how many are linked to another, which names are hubs.
const keyed = activeRecords.map((m) => ({ id: m.id, keys: entityKeys(m) }));
const counts = new Map();
for (const { keys } of keyed) for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
const index = new Map();
for (const { id, keys } of keyed) for (const key of keys) index.set(key, [...(index.get(key) ?? []), id]);
for (const [key, ids] of index) if (ids.length > hubLimit(activeRecords.length)) index.delete(key);
const linked = new Set([...index.values()].filter((ids) => ids.length > 1).flat());
console.log(`# Store: ${records.length} records, ${activeRecords.length} active`);
console.log(`  with at least one name: ${keyed.filter((k) => k.keys.size).length}; linked to another record by a non-hub name: ${linked.size}`);
console.log(`  hub limit ${hubLimit(activeRecords.length)}; hub names (link nothing): ${[...counts].filter(([, n]) => n > hubLimit(activeRecords.length)).length}`);
console.log(`  most shared names: ${[...counts].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k}×${n}${n > hubLimit(activeRecords.length) ? '(hub)' : ''}`).join(', ')}`);
console.log('  sample shared names (a shared name alone decides nothing: recall follows one only to a record that completes the question):');
let shown = 0;
for (const [key, ids] of index) {
	if (ids.length < 2 || shown >= 10) continue;
	console.log(`    ${key}: ${short(byId.get(ids[0]).content)} <-> ${short(byId.get(ids[1]).content)}`);
	shown++;
}

// 2. Recall, links off vs on. The numbers that decide keep vs drop are in the summary lines.
const recall = questions.filter((q) => q.prompt !== undefined);
if (recall.length) {
	console.log(`\n# Recall (${recall.length} questions)`);
	const rows = {};
	for (const q of recall) retrieveMemories(activeRecords, q.prompt, 3, now); // warm the per-record cache, so timing compares like with like
	for (const link of [false, true]) {
		let ms = 0;
		for (const q of recall) {
			const start = performance.now();
			const result = retrieveMemories(activeRecords, q.prompt, 3, now, { link });
			ms += performance.now() - start;
			const ids = result.selected.map((m) => m.id);
			const row = (rows[q.kind] ??= { false: { hit: 0, extra: 0, injected: 0, n: 0 }, true: { hit: 0, extra: 0, injected: 0, n: 0, linked: 0 } })[link];
			row.n++;
			if (q.expect.length ? q.expect.every((id) => ids.includes(id)) : !ids.length) row.hit++;
			row.extra += ids.filter((id) => !q.expect.includes(id) && !(q.allow ?? []).includes(id)).length;
			if (ids.length) row.injected++;
			if (link && result.diagnostics.linked) row.linked++;
			if (link && process.env.V) console.log(`  ${q.expect.length && q.expect.every((id) => ids.includes(id)) ? '✓' : q.expect.length ? '✗' : ids.length ? '!' : '✓'} [${q.kind}] ${short(q.prompt, 50)} -> ${ids.join(',') || '-'}${result.diagnostics.linked ? ` (via ${result.diagnostics.linked.via})` : ''}`);
		}
		console.log(`  links ${link ? 'on ' : 'off'}: ${(ms / recall.length).toFixed(2)} ms per recall`);
	}
	for (const [kind, { false: off, true: on }] of Object.entries(rows)) {
		const what = kind === 'unrelated' ? 'injected nothing' : 'hit';
		console.log(`  ${kind.padEnd(10)} ${what} ${off.hit}/${off.n} -> ${on.hit}/${on.n}; extra records ${off.extra} -> ${on.extra}; questions that took a link ${on.linked}`);
	}
}
