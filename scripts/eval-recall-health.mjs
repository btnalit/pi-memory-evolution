// Recall health on a real store: coverage by origin, freshness, and probes that need no hand-written
// questions. Read-only. Run it on main and on a branch, and diff the two outputs.
//
//   node scripts/eval-recall-health.mjs <copy of memory.sqlite> [name ...]
//
// Work on a COPY of the database (`cp ~/.pi/.../memory.sqlite /tmp/m.sqlite`, plus the -wal file if
// present). The extra names are projects you expect to find (e.g. Hermes NextTime-AI); each is probed
// as typed, lower-cased and with a filler question around it.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { retrieveMemories } from '../src/memory/retriever.ts';
import { buildRuntimeDigest } from '../src/injector/digest.ts';
import { memoryQuality } from '../src/memory/quality.ts';

const [file, ...names] = process.argv.slice(2);
if (!file || !existsSync(file)) { console.error('usage: node scripts/eval-recall-health.mjs <memory.sqlite copy> [name ...]'); process.exit(2); }
const tool = await import('../src/memory/recall-tool.ts').catch(() => undefined);
const db = new DatabaseSync(file, { readOnly: true });
const records = db.prepare('SELECT data FROM memories').all().map((row) => JSON.parse(String(row.data)));
db.close();
const now = Date.now();
const live = (m) => m.status !== 'forgotten' && m.status !== 'conflicted';
const active = records.filter(live);
const base = (scope) => scope.split(/[\\/]/u).filter(Boolean).at(-1) ?? scope;
const pct = (a, b) => (b ? `${Math.round(100 * a / b)}%` : '-');
const day = (iso) => iso.slice(0, 10);

// The explicit tool as this checkout implements it; on a checkout without recall-tool.ts, the old call.
const ask = (prompt) => {
	if (tool) { const r = tool.recall(records, prompt, now); return { ids: r.selected.map((m) => m.id), text: r.text }; }
	const r = retrieveMemories(records, prompt, 3, now, { includeDormant: true });
	return { ids: r.selected.map((m) => m.id), text: buildRuntimeDigest(r.selected, prompt, now) ?? '' };
};
const inject = (prompt) => retrieveMemories(records, prompt, 3, now).selected.map((m) => m.id);

// 1. Coverage. Memory is captured from Pi sessions (mostly at compaction), so an origin with many short
// sessions and few records is a capture gap, not a recall bug.
console.log(`# Store: ${records.length} records, ${active.length} active; recall: ${tool ? 'memory_recall (recall-tool.ts)' : 'retrieveMemories, limit 3'}`);
const origins = new Map();
for (const m of active) {
	const o = origins.get(m.scope) ?? { n: 0, sessions: new Set(), latest: '', kinds: {} };
	o.n++; o.kinds[m.kind] = (o.kinds[m.kind] ?? 0) + 1;
	const [, owner] = String(m.evidence?.sourceId ?? m.sourceEntryId).split(':');
	if (owner) o.sessions.add(owner);
	if (m.updatedAt > o.latest) o.latest = m.updatedAt;
	origins.set(m.scope, o);
}
console.log('\n# Coverage by origin (active records, sessions they came from, records per session, latest update)');
for (const [scope, o] of [...origins].sort((a, b) => b[1].n - a[1].n).slice(0, 20))
	console.log(`  ${base(scope).padEnd(28)} ${String(o.n).padStart(5)} ${pct(o.n, active.length).padStart(4)}  sessions ${o.sessions.size ? String(o.sessions.size).padStart(3) : '  -'}  ${o.sessions.size ? (o.n / o.sessions.size).toFixed(1).padStart(5) : '    -'}/session  latest ${day(o.latest)}  ${Object.entries(o.kinds).map(([k, n]) => `${k}:${n}`).join(' ')}`);
if (origins.size > 20) console.log(`  … ${origins.size - 20} more origins`);
const channels = {};
for (const m of active) { const id = String(m.evidence?.sourceId ?? m.sourceEntryId), c = id.includes(':') ? id.split(':')[0] : 'other'; channels[c] = (channels[c] ?? 0) + 1; }
console.log(`  by capture channel: ${Object.entries(channels).sort((x, y) => y[1] - x[1]).map(([c, n]) => `${c} ${n} (${pct(n, active.length)})`).join(', ')}  (tail = sessions that ended without compacting, #85)`);

// 2. Freshness: what share of each kind is aging or dormant, and how old the newest project state of
// each origin is. A dormant state is not injected but is still returned by memory_recall.
console.log('\n# Freshness by kind (aging = past half its horizon; dormant = not injected unprompted)');
const byKind = {};
for (const m of active) {
	const q = memoryQuality(m, now), k = (byKind[m.kind] ??= { n: 0, aging: 0, dormant: 0, old: 0 });
	k.n++; if (q.aging) k.aging++; if (q.dormant) k.dormant++; if (q.ageDays > 60) k.old++;
}
for (const [kind, k] of Object.entries(byKind)) console.log(`  ${kind.padEnd(14)} ${String(k.n).padStart(5)}  aging ${pct(k.aging, k.n).padStart(4)}  dormant ${pct(k.dormant, k.n).padStart(4)}  older than 60 days ${pct(k.old, k.n).padStart(4)}`);

// 3. Name probes: an origin's own name, in other cases, by its distinctive parts, and with filler
// around it, should reach that origin's records. Hit = at least one record of that origin returned.
const probes = [];
for (const scope of [...origins.keys()].sort((a, b) => origins.get(b).n - origins.get(a).n).slice(0, 12)) {
	const name = base(scope);
	const parts = name.split('-').filter((p) => p.length >= 4);
	for (const prompt of [name, name.toUpperCase(), name.toLowerCase(), `${name} 最近什么情况`, `${name} 现在进度如何`, ...(parts.length > 1 ? parts.map((p) => `${p} 项目最近在做什么`) : [])])
		probes.push({ group: 'origin-name', prompt, want: (m) => m.scope === scope });
}
for (const name of names) for (const prompt of [name, name.toLowerCase(), `${name} 最近什么情况`])
	probes.push({ group: 'named', prompt, want: (m) => m.scope.toLowerCase().includes(name.toLowerCase()) || m.content.toLowerCase().includes(name.toLowerCase()) });
// Newest state: for each origin with several live project states, the newest should come first.
for (const scope of origins.keys()) {
	const states = active.filter((m) => m.scope === scope && m.kind === 'project_state').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	if (states.length >= 3) probes.push({ group: 'newest-state', prompt: `${base(scope)} 现在进度如何`, newest: states[0].id, want: (m) => m.scope === scope });
}

const byId = new Map(records.map((m) => [m.id, m]));
const rows = {};
let ms = 0, bytes = 0;
for (const p of probes) {
	const start = performance.now();
	const { ids, text } = ask(p.prompt);
	ms += performance.now() - start; bytes += Buffer.byteLength(text);
	const r = (rows[p.group] ??= { n: 0, hit: 0, inject: 0, first: 0, stale: 0, staleMarked: 0, misses: [] });
	r.n++;
	const hit = ids.some((id) => p.want(byId.get(id)));
	if (hit) r.hit++; else if (r.misses.length < 6) r.misses.push(p.prompt);
	if (inject(p.prompt).some((id) => p.want(byId.get(id)))) r.inject++;
	if (p.newest && ids[0] === p.newest) r.first++;
	const dormant = ids.map((id) => byId.get(id)).filter((m) => m.kind === 'project_state' && memoryQuality(m, now).dormant);
	if (dormant.length) { r.stale++; if (/"stale"|"age"/u.test(text)) r.staleMarked++; }
}
console.log(`\n# Probes (${probes.length}; ${(ms / Math.max(1, probes.length)).toFixed(2)} ms and ${Math.round(bytes / Math.max(1, probes.length))} bytes per explicit recall)`);
for (const [group, r] of Object.entries(rows)) {
	console.log(`  ${group.padEnd(13)} hit ${pct(r.hit, r.n).padStart(4)} (${r.hit}/${r.n})  injection hit ${pct(r.inject, r.n).padStart(4)}`
		+ (group === 'newest-state' ? `  newest first ${pct(r.first, r.n)}` : '')
		+ (r.stale ? `  answers with a dormant state ${r.stale}, of them marked with age/stale ${pct(r.staleMarked, r.stale)}` : ''));
	if (r.misses.length) console.log(`    misses: ${r.misses.join(' | ')}`);
}

// 4. What an empty answer looks like: the user's question names something the store may not hold.
console.log('\n# Empty answers (a subject that is probably not stored)');
for (const prompt of ['视频剪辑用什么软件', '那个游戏项目进展如何', 'iOS app 的上架流程']) {
	const { ids, text } = ask(prompt);
	console.log(`  ${prompt} -> ${ids.length ? ids.join(',') : text.split('\n').slice(0, 2).join(' / ')}`);
}
