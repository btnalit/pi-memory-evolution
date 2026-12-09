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
//   {"kind":"update","update":"WireGuard 的 MTU 改成 1380","target":"<id of the record it should replace>"}
// `expect` must all be selected for a hit; anything selected outside `expect` and `allow` is counted
// as an extra. Without a questions file, only the store's shape and sample links are printed.
import { readFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { retrieveMemories } from '../src/memory/retriever.ts';
import { entityKeys, entityIndex, hubLimit, namedBy } from '../src/memory/entities.ts';
import { features, mentions } from '../src/memory/search.ts';
import { MAX_CANDIDATES, RELATED_CONTAINMENT } from '../src/memory/limits.ts';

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
const index = entityIndex(keyed, activeRecords.length);
const linked = new Set([...index.values()].filter((ids) => ids.length > 1).flat());
console.log(`# Store: ${records.length} records, ${activeRecords.length} active`);
console.log(`  with at least one name: ${keyed.filter((k) => k.keys.size).length}; linked to another record by a non-hub name: ${linked.size}`);
console.log(`  hub limit ${hubLimit(activeRecords.length)}; hub names (link nothing): ${[...counts].filter(([, n]) => n > hubLimit(activeRecords.length)).length}`);
console.log(`  most shared names: ${[...counts].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k}×${n}${n > hubLimit(activeRecords.length) ? '(hub)' : ''}`).join(', ')}`);
console.log('  sample links (check these read as "about the same thing"):');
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

// 3. Learning candidates: is the record an update should replace shown to the model at all, and at what cost?
const updates = questions.filter((q) => q.update !== undefined);
const shownFor = (text, scope) => {
	const scoped = activeRecords.filter((m) => m.scope === scope).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	const vocabulary = features(text);
	const related = scoped.filter((m) => mentions(vocabulary, m.content, m.searchTerms) >= RELATED_CONTAINMENT);
	const named = namedBy(text, scoped);
	const seen = new Set(related.map((m) => m.id));
	return { base: related.slice(0, MAX_CANDIDATES).map((m) => m.id),
		linked: [...related, ...scoped.filter((m) => named.has(m.id) && !seen.has(m.id))].slice(0, MAX_CANDIDATES).map((m) => m.id) };
};
if (updates.length) {
	console.log(`\n# Learning candidates (${updates.length} updates)`);
	let base = 0, linkedHits = 0, baseSize = 0, linkedSize = 0;
	for (const q of updates) {
		const target = byId.get(q.target);
		if (!target) { console.log(`  unknown target ${q.target}`); continue; }
		const shown = shownFor(q.update, target.scope);
		base += shown.base.includes(q.target); linkedHits += shown.linked.includes(q.target);
		baseSize += shown.base.length; linkedSize += shown.linked.length;
		if (process.env.V) console.log(`  ${shown.base.includes(q.target) ? '✓' : '✗'}→${shown.linked.includes(q.target) ? '✓' : '✗'} ${short(q.update, 50)} (${shown.base.length} -> ${shown.linked.length} candidates)`);
	}
	console.log(`  target shown: ${base}/${updates.length} -> ${linkedHits}/${updates.length}; candidates per call ${(baseSize / updates.length).toFixed(1)} -> ${(linkedSize / updates.length).toFixed(1)}`);
}

// 4. Real history: past replacements in the store, replayed with the successor as the source. Every one
//    of them was found by containment at the time, so this measures cost (extra candidates), not gain.
const replaced = records.filter((m) => m.status === 'forgotten' && m.supersededBy && byId.has(m.supersededBy));
if (replaced.length && arg !== '--synthetic') {
	let base = 0, both = 0, extra = 0;
	for (const old of replaced) {
		const successor = byId.get(old.supersededBy);
		const scoped = [old, ...activeRecords.filter((m) => m.scope === old.scope && m.id !== successor.id)];
		const vocabulary = features(successor.content);
		const related = scoped.filter((m) => mentions(vocabulary, m.content, m.searchTerms) >= RELATED_CONTAINMENT);
		const named = namedBy(successor.content, scoped);
		base += related.some((m) => m.id === old.id); both += related.some((m) => m.id === old.id) || named.has(old.id);
		extra += [...named].filter((id) => !related.some((m) => m.id === id)).length;
	}
	console.log(`\n# Past replacements replayed (${replaced.length}): old record shown ${base} -> ${both}; extra name-only candidates per call ${(extra / replaced.length).toFixed(1)}`);
}
