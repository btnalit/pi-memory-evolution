// Documentation states numbers that only the code can be right about. This has shipped wrong twice:
// a README told users to expect a schema marker two versions behind, so a correct install looked broken.
// check-package.mjs verifies that documentation *links* resolve; this verifies what documentation *claims*.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
	ALIAS_ENTRY_TOKENS, MAX_ALIAS_ID_CHARS, MAX_ALIAS_RECORDS, MAX_SEARCH_TERMS_BYTES, MAX_CANDIDATES, MAX_CLAIMS, MAX_CLAIM_BYTES, MAX_CLAIM_CHARS, MIN_CLAIM_CHARS, MAX_DREAM_OUTPUT_BYTES, MAX_OUTPUT_BYTES, MAX_OUTPUT_TOKENS, RELATED_CONTAINMENT,
	MAX_SEARCH_TERMS, MAX_SEARCH_TERM_CHARS, MIN_SEARCH_TERM_CHARS, MIN_FOCUS_COVERAGE, MAX_HISTORY_TURN_BYTES, MAX_QUERY_BYTES, SCHEMA_VERSION,
} from '../src/memory/limits.ts';
import { AGING } from '../src/memory/quality.ts';
import { MAX_TAIL_ASK_BYTES, MAX_TAIL_BYTES, MAX_TAIL_REPLY_BYTES, MIN_TAIL_TOOL_RESULTS } from '../src/adapter/session-tail.ts';
import { RECALL_BUDGET } from '../src/memory/recall-tool.ts';

const files = ['README.md', 'README.cn.md', ...readdirSync('docs').filter(f => f.endsWith('.md')).map(f => join('docs', f))];
const read = new Map(files.map(f => [f, readFileSync(f, 'utf8')]));
const group = (n) => Number(n).toLocaleString('en-US'); // docs write 2,400 rather than 2400
const failures = [];
const check = (file, text, found, expected, what) => {
	if (String(found) !== String(expected)) failures.push(`${file}: ${what} says ${found}, code says ${expected}\n    ${text.trim().slice(0, 120)}`);
};

// 1. Statements about the *current* version. These are what a user compares their own output against,
//    so they are never allowed to lag; there is no legitimate reason for them to name an older marker.
const CURRENT = [
	[/SQLite ok \(schema (\d+)\)/g, SCHEMA_VERSION, 'status output'],
	[/reject schema (\d+)/g, SCHEMA_VERSION, 'rejection notice'],
	[/upgrades? transactionally to \**(\d+)/gi, SCHEMA_VERSION, 'upgrade target'],
];
for (const [file, body] of read) {
	for (const line of body.split('\n')) {
		for (const [pattern, expected, what] of CURRENT) {
			for (const m of line.matchAll(pattern)) check(file, line, m[1], expected, what);
		}
	}
}

// 2. Every other mention of a schema number. Naming an older one is legitimate when describing what a
//    migration starts from, so those are allowed — but only by explicit entry, so new prose forces a
//    decision instead of silently drifting. Keep `why` accurate; it is the whole value of the list.
const HISTORICAL = [
	['docs/progress-pipeline.md', 'keeps schema 5', 'records what the unreleased 0.2.0 follow-up did at the time'],
	['docs/testing.md', 'schema-6 scheduling migration', 'names the version being upgraded from'],
	['docs/core-quality.md', 'schema-4 migration', 'names the version being upgraded from'],
	['docs/design.md', 'schema-2-through-6-to-7 upgrade', 'spells out the supported upgrade range'],
	['docs/design.md', 'from the actual schema-3 table shape', 'describes a fixture reconstructing an old shape'],
	['docs/core-quality.md', 'Schema 2/3/4/5/6 upgrades transactionally to', 'lists the versions upgraded from; the target is checked above'],
	['docs/quality-validation.md', 'Schema-2-to-3 upgrade tests', 'names a historical upgrade path covered by tests'],
];
for (const [file, body] of read) {
	for (const line of body.split('\n')) {
		for (const m of line.matchAll(/schema[ -](\d+)/gi)) {
			if (m[1] === SCHEMA_VERSION) continue;
			// The entry must name the very mention it excuses, so a second unvetted number sharing the
			// line is still reported rather than covered by its neighbour's exemption.
			const allowed = HISTORICAL.some(([f, phrase]) => f === file && line.includes(phrase)
				&& phrase.toLowerCase().includes(m[0].toLowerCase()));
			if (!allowed) failures.push(`${file}: mentions schema ${m[1]}, current is ${SCHEMA_VERSION}. If it names a version being\n`
				+ `    upgraded *from*, add it to HISTORICAL in this script with a reason; otherwise correct it.\n    ${line.trim().slice(0, 120)}`);
		}
	}
}
for (const [file, phrase, why] of HISTORICAL) {
	assert.ok(why, `HISTORICAL entry for ${file} needs a reason`);
	assert.ok(read.get(file)?.includes(phrase), `Stale HISTORICAL entry: ${file} no longer contains "${phrase}" — remove it`);
}

// 3. Bounds a reader may act on: what they may type, and what they use to reason about payload size.
//    Anchored on stable surrounding wording rather than a bare number, so a match is unambiguous.
const BOUNDS = [
	['docs/usage.md', /literal replacement, (\d+)–(\d+) characters/, [MIN_CLAIM_CHARS, MAX_CLAIM_CHARS], 'correct command bounds'],
	['docs/design.md', /and (\d+) claims of (\d+)–(\d+) UTF-16 code units/, [MAX_CLAIMS, MIN_CLAIM_CHARS, MAX_CLAIM_CHARS], 'claim shape'],
	['docs/design.md', /each capped at ([\d,]+) bytes/, [group(MAX_CLAIM_BYTES)], 'existing-claim clip'],
	['docs/design.md', /up to (\d+) existing active claims/, [MAX_CANDIDATES], 'candidate cap'],
	['docs/usage.md', /using up to (\d+)\n  recently updated active memories/, [MAX_CANDIDATES], 'candidate cap'],
	['docs/design.md', /mentions at\nleast ([\d.]+) of its vocabulary/, [RELATED_CONTAINMENT], 'candidate threshold'],
	['docs/design.md', /be \*\*>=([\d.]+)\*\*; that is the right measure for a recall question/, [MIN_FOCUS_COVERAGE], 'focus coverage floor'],
	['docs/design.md', /a claim may run to (\d+) characters and carry (\d+) bilingual aliases/, [MAX_CLAIM_CHARS, MAX_SEARCH_TERMS], 'why the subject side has no share floor'],
	['docs/design.md', /validated JSON \(an outer Markdown fence is tolerated\), at most ([\d,]+) bytes/, [group(MAX_OUTPUT_BYTES)], 'output size guard'],
	['docs/dreaming.md', /At most 24 operations and ([\d,]+) bytes/, [group(MAX_DREAM_OUTPUT_BYTES)], 'dream output size guard'],
	['docs/design.md', /declaring no limit is reserved ([\d,]+) tokens/, [group(MAX_OUTPUT_TOKENS)], 'reserved answer budget'],
	['docs/design.md', /plus ([\d,]+) for each record the reply is asked to give aliases/, [group(ALIAS_ENTRY_TOKENS)], 'reserved alias room'],
	['docs/design.md', /characters, with total JSON <=([\d,]+) bytes/, [MAX_SEARCH_TERMS_BYTES], 'search-term JSON budget'],
	['docs/design.md', /up to\s+([\d,]+) UTF-8 bytes reach feature extraction, not the ([\d,]+)-byte-per-turn budget/,
		[group(MAX_QUERY_BYTES), group(MAX_HISTORY_TURN_BYTES)], 'live-prompt vs replayed-history query budgets'],
	['docs/usage.md', /run up to ([\d,]+) UTF-8 bytes before feature extraction/, [group(MAX_QUERY_BYTES)], 'live-prompt query budget'],
	['docs/usage.md', /your messages \(up to ([\d,]+)\s+bytes\) with the assistant's final reply to it \(up to ([\d,]+) bytes\), newest first within ([\d,]+)\s+bytes[^]*?fewer than (\d+) tool results/,
		[group(MAX_TAIL_ASK_BYTES), group(MAX_TAIL_REPLY_BYTES), group(MAX_TAIL_BYTES), MIN_TAIL_TOOL_RESULTS], 'session-tail bounds'],
	['docs/usage.md', /returns up to (\w+) relevant claims \/ (\d+) UTF-8/, [['zero', 'one', 'two', 'three', 'four', 'five', 'six'][RECALL_BUDGET.rows], RECALL_BUDGET.bytes], 'memory_recall budget'],
	['docs/core-quality.md', /returning at most (\w+) claims within (\d+) UTF-8 bytes/, [['zero', 'one', 'two', 'three', 'four', 'five', 'six'][RECALL_BUDGET.rows], RECALL_BUDGET.bytes], 'memory_recall budget'],
	['src/index.ts', /Read-only; at most (\d+) claims \/ (\d+) UTF-8 bytes/, [RECALL_BUDGET.rows, RECALL_BUDGET.bytes], 'memory_recall tool description'],
	['docs/usage.md', /keeps the smaller\n  ([\d,]+)-byte-per-turn budget/, [group(MAX_HISTORY_TURN_BYTES)], 'replayed-history query budget'],
	['docs/design.md', /selecting at most 6 user\ntexts of ([\d,]+) UTF-8 bytes each/, [group(MAX_HISTORY_TURN_BYTES)], 'per-turn history scan budget'],
	['docs/progress-pipeline.md', /retaining at most six sanitized user\ntexts of ([\d,]+) bytes each/, [group(MAX_HISTORY_TURN_BYTES)], 'per-turn history scan budget'],
];
for (const [file, pattern, expected, what] of BOUNDS) {
	const body = read.get(file) ?? (file.startsWith('src/') ? readFileSync(file, 'utf8') : undefined);
	assert.ok(body, `${file} is listed in BOUNDS but was not read`);
	const m = body.match(pattern);
	assert.ok(m, `${file}: ${what} — anchor ${pattern} no longer matches. The sentence was reworded; update this check with it.`);
	expected.forEach((value, i) => check(file, m[0], m[i + 1], value, what));
}

// 4. The prompt is documentation too: it tells the model bounds the parser then judges its reply by.
//    They are one constant now, and this asserts the rendered prompt still says so.
const prompt = readFileSync('src/memory/evolution.ts', 'utf8');
for (const [needle, what] of [
	[`At most \${MAX_CLAIMS} claims, each \${MIN_CLAIM_CHARS}-\${MAX_CLAIM_CHARS} characters.`, 'claim bounds'],
	[`Write the claims exactly as you would if input.aliasesFor were absent`, 'claims never give way to aliases'],
	[`up to \${MAX_SEARCH_TERMS} concise English AND Chinese searchTerms per claim (\${MIN_SEARCH_TERM_CHARS}-\${MAX_SEARCH_TERM_CHARS} characters each)`, 'search-term bounds'],
]) assert.ok(prompt.includes(needle), `evolution.ts PROMPT no longer interpolates its ${what}; a literal number there can drift from the validator`);

// Two rules the ceiling must keep. It stays the model's own, because a ceiling of ours is spent on
// reasoning before the answer is written — a thinking model burns all of it and returns `length` with
// zero bytes, the defect this replaced. And the number reserved locally stays the number sent, because
// reserving less lets a payload be packed that leaves no room for the reply the request permits.
// Comments explain all that, so strip them before checking what the code actually does. Statements are
// read up to their `;` rather than to end of line, so wrapping a long line cannot fail the check.
const statement = (file, name) => {
	const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '');
	const found = new RegExp(String.raw`^\s*const ${name} =[\s\S]*?;`, 'mu').exec(source);
	assert.ok(found, `${file} no longer declares \`${name}\` in one statement; this check cannot verify it`);
	return found[0].replace(/\s+/gu, ' ').trim();
};
for (const [file, name] of [['src/adapter/pi-api.ts', 'maxTokens'], ['src/memory/evolution.ts', 'answerReserve']]) {
	const text = statement(file, name);
	assert.ok(text.includes('answerCeiling('),
		`${file} must take \`${name}\` from answerCeiling() in limits.ts. It is one function so that the\n`
		+ `    ceiling sent to the provider and the budget reserved for it cannot drift apart:\n    ${text}`);
	// MAX_OUTPUT_TOKENS is the documented fallback when a model declares no limit of its own; any
	// other number, or a narrowing helper, would be a ceiling we invented.
	assert.ok(!/\d/u.test(text.replace(/MAX_OUTPUT_TOKENS/gu, '')) && !/\bMath\.(?:min|max)\b/u.test(text),
		`${file} must not narrow the model's own output ceiling. A smaller number is spent on reasoning\n`
		+ `    before the answer is written, which is how a thinking model returns nothing:\n    ${text}`);
}
assert.ok(!/\bEVOLUTION_MAX_TOKENS\b/u.test(readdirSync('src', { recursive: true }).filter(f => String(f).endsWith('.ts'))
	.map(f => readFileSync(join('src', String(f)), 'utf8')).join('\n')), 'EVOLUTION_MAX_TOKENS is back; the ceiling belongs to the model');
// A bare `throw new Error` inside finishEvolution becomes 'unknown', which evolution.ts maps to the
// current stage: write_rejected. That pauses the source permanently and never tells the model what
// it broke, so one formatting mistake by a weak model destroys a source. Only refusals the store
// makes on its own authority may do that; a broken output contract must raise a typed
// EvolutionError('invalid_output', { reason }) so it can be corrected and retried on another model.
// Each survivor is allowed by name with the reason it is not the model's mistake to fix.
const AUTHORITY_ERRORS = [
	['Invalid memory diagnostics', 'rejects a malformed argument from a caller, before any model output is read'],
	['Invalid or sensitive claim', 'the model echoed something credential-shaped; retrying would resend the same\n'
		+ '    unredacted source to another call and, invalid_output being sibling-eligible, to another vendor'],
];
const writePath = readFileSync('src/memory/memory-store.ts', 'utf8');
const region = (from, to) => {
	const start = writePath.indexOf(from);
	assert.ok(start >= 0, `${from} could not be located; this check cannot verify it`);
	const end = writePath.indexOf(to, start);
	assert.ok(end > start, `the end of ${from} could not be located; this check cannot verify it`);
	return writePath.slice(start, end);
};
// claim() is called from inside finishEvolution and throws the credential barrier, so its body is
// scanned too: a check that stopped at finishEvolution's own text would be blind to the one throw
// whose classification matters most.
const finish = region('\tfinishEvolution(run: EvolutionRun', '\tfailEvolution(') + region('\tprivate claim(', '\n\t}');
assert.ok(finish.length > 500, 'finishEvolution could not be located; this check cannot verify it');
// Wrapping that call is how the barrier was accidentally made correctable once already.
assert.ok(!/try\s*\{[^}]*this\.claim\(/u.test(finish),
	'finishEvolution must call this.claim() unwrapped. Catching it turns the credential barrier into a\n'
	+ '    correctable invalid_output, which resends the same unredacted source to another provider.');
for (const [message] of AUTHORITY_ERRORS)
	assert.ok(finish.includes(`throw new Error("${message}")`) || finish.includes(`throw new Error('${message}')`),
		`Stale AUTHORITY_ERRORS entry: finishEvolution no longer throws "${message}" — remove it`);
for (const m of finish.matchAll(/throw new Error\((["'])(.*?)\1\)/gu))
	assert.ok(AUTHORITY_ERRORS.some(([message]) => message === m[2]),
		`finishEvolution throws a bare Error the classification does not allow: "${m[2]}".\n`
		+ '    A bare Error there becomes write_rejected, which pauses the source for good and never tells\n'
		+ '    the model what it broke. If it is the model breaking the output contract, raise\n'
		+ "    EvolutionError('invalid_output', { reason }) instead. If the store is refusing on its own\n"
		+ '    authority, add it to AUTHORITY_ERRORS in this script with the reason it cannot be corrected.');

// The replacement-authority refusal (pinned, cross-origin, or a record already newer than the source)
// is the one authority error that is typed rather than bare: its reason must reach /memory status,
// because it used to pause the source with an empty diagnostic. It must stay write_rejected — the
// same evidence is refused however often it is offered — and it is defence in depth only, because
// selectCandidates withholds those records before the model is asked (evolution.test.ts pins both).
assert.ok(/throw new EvolutionError\('write_rejected', \{ \.\.\.diagnostic, reason: refusal/u.test(finish),
	'finishEvolution must refuse a pinned, cross-origin or newer replacement target with\n'
	+ "    EvolutionError('write_rejected', { ...diagnostic, reason: refusal, ... }): typed so the reason is\n"
	+ '    recorded, and write_rejected because the store\'s own authority is not the model\'s mistake to correct.');
for (const reason of ['pinned_replaces', 'origin_replaces', 'newer_replaces'])
	assert.ok(finish.includes(`'${reason}'`), `finishEvolution no longer names the authority refusal reason ${reason}`);
assert.ok(!/invalid_output[^;]*(?:pinned|origin|newer)_replaces/u.test(finish),
	'an authority refusal must never be raised as invalid_output: that makes it correctable, and the\n'
	+ '    same evidence would be refused again on the next paid call');

// The set shown to the model is the set it may name. If those ever come apart, the model can be
// offered a record the store will then refuse, turning a good reply into a paid rejected write.
assert.ok(/run\.candidates\.find\(\(m\) => m\.id === claim\.replaces\)/u.test(readFileSync('src/memory/memory-store.ts', 'utf8')),
	'finishEvolution must resolve replaces against run.candidates: the records shown are the records nameable');
assert.ok(/existing: run\.candidates\.map\(/u.test(readFileSync('src/memory/evolution.ts', 'utf8')),
	'the payload must be built from run.candidates, or the shown set stops matching the nameable set');
// Containment ranks a restated record above the contradicted one, so sorting by it and cutting to a
// small cap drops exactly the record that needed superseding. It filters; it must never order.
const RANKING = 'candidate selection must not sort by containment: it scores agreement above contradiction, so\n'
	+ '    ranking by it drops the record the source actually changed. Filter only.';
// Two lists are ordered by it on purpose, and are held to their exact order below: what is shown beside a message of the
// person's without being mentioned in it, and beside each line a summary filed or record shown.
assert.ok(!/mentions\([\s\S]{0,200}?\.sort\(/u.test(readFileSync('src/memory/memory-store.ts', 'utf8').replace(/const known = [^;]+;/u, '').replace(/const closest = [^;]+;/u, '')), RANKING);
// The regex above only catches a sort inserted AFTER a mentions() call. Ranking is just as easily
// written into the comparator itself, where mentions() comes second - that shape passed every gate
// and every test until it was found in review. Check the selection structurally instead: what a source
// mentions has one sort, and that sort is recency. What a message of the person's does not mention
// is shown beside it in another, by the few words they do share first: all of it is below the bar, where there is no restatement to put on top.
// So has what is shown beside a line of a summary, or beside a record shown, which comes after all that the source mentions.
{
	const store = readFileSync('src/memory/memory-store.ts', 'utf8');
	const start = store.indexOf('private selectCandidates');
	assert.ok(start > 0, 'selectCandidates must remain the single definition of what a source is shown');
	const body = store.slice(start, store.indexOf('\n\t}', start));
	assert.equal((body.match(/\.sort\(/gu) ?? []).length, 3, `${RANKING}\n    Candidate selection must contain exactly three sorts.`);
	assert.ok(/\.sort\(\(a,b\) => Date\.parse\(b\.updatedAt\)-Date\.parse\(a\.updatedAt\)\)/u.test(body),
		`${RANKING}\n    The sort of what is mentioned must be exactly the recency comparator, with nothing else in it.`);
	assert.ok(/const known = [^;]+\.sort\(\(a,b\) => b\.near-a\.near \|\| Number\(firm\(b\.m\)\)-Number\(firm\(a\.m\)\) \|\| rule\(b\.m\)-rule\(a\.m\)\)/u.test(body),
		`${RANKING}\n    The other sort is of what the message does not mention: the words they share, what the person laid down, rules before facts.`);
	assert.ok(/const closest = [^;]+\.sort\(\(a,b\) => b\.near-a\.near\)\.slice\(0, MAX_CLOSEST\)/u.test(body) && body.indexOf('const candidates = ') < body.indexOf('const closest'),
		`${RANKING}\n    The third is of what a line of a summary, or a record shown, is closest to, a few each, and only after what the source mentions.`);
}
assert.ok(MAX_OUTPUT_BYTES >= MAX_CLAIMS * (MAX_CLAIM_BYTES + MAX_SEARCH_TERMS_BYTES) + MAX_ALIAS_RECORDS * (MAX_ALIAS_ID_CHARS + MAX_SEARCH_TERMS_BYTES),
	'MAX_OUTPUT_BYTES must still admit the worst reply the claim, search-term and record-alias caps allow');
assert.ok(MAX_OUTPUT_TOKENS === MAX_CLAIMS * MAX_CLAIM_CHARS, 'MAX_OUTPUT_TOKENS must stay derived from the claim contract');
assert.ok(ALIAS_ENTRY_TOKENS * 3 >= MAX_ALIAS_ID_CHARS + MAX_SEARCH_TERMS_BYTES + 4, 'ALIAS_ENTRY_TOKENS must still cover an id and a full term set at three bytes per token');
assert.ok(MAX_CLAIM_BYTES === MAX_CLAIM_CHARS * 3, 'MAX_CLAIM_BYTES must stay worst-case UTF-8 for MAX_CLAIM_CHARS');
assert.ok(MAX_SEARCH_TERM_CHARS > MIN_SEARCH_TERM_CHARS && MAX_CLAIM_CHARS > MIN_CLAIM_CHARS, 'bounds inverted');
assert.ok(MAX_QUERY_BYTES > MAX_HISTORY_TURN_BYTES, 'the live-prompt budget must stay larger than the replayed-history budget, or the live prompt is clipped back down to one turn\'s bound');

// The aging table has never been gated, and constant drift has shipped before. Each kind states a
// half-life, a floor and a dormancy horizon, and all three change ranking or what gets injected.
{
	const doc = read.get('docs/core-quality.md');
	for (const [kind, policy] of Object.entries(AGING)) {
		const row = new RegExp(`^\\| ${kind} \\| ([0-9]+) days \\| ([0-9.]+) \\| ([0-9]+) days \\|$`, 'mu').exec(doc);
		if (!row) { failures.push(`docs/core-quality.md: no aging row for ${kind}`); continue; }
		check('docs/core-quality.md', row[0], row[1], policy.halfLifeDays, `${kind} half-life`);
		check('docs/core-quality.md', row[0], Number(row[2]).toFixed(2), policy.floor.toFixed(2), `${kind} floor`);
		check('docs/core-quality.md', row[0], row[3], policy.dormantDays, `${kind} dormancy horizon`);
	}
	const listed = /([0-9]+) days for project state, ([0-9]+) for facts, ([0-9]+) for decisions, ([0-9]+) for preferences/u.exec(read.get('docs/design.md'));
	if (!listed) failures.push('docs/design.md: the dormancy horizons are no longer stated where the gate can check them');
	else for (const [i, kind] of ['project_state', 'fact', 'decision', 'preference'].entries())
		check('docs/design.md', listed[0], listed[i + 1], AGING[kind].dormantDays, `${kind} dormancy horizon`);
}
// Confirmation must move only the decay anchor. `updatedAt` is the replacement authority gate, and
// bumping it would make a refreshed record refuse a legitimately older queued source; routing it
// through `record()` would create an undo point for the mere fact of having been mentioned.
{
	const store = readFileSync('src/memory/memory-store.ts', 'utf8');
	const start = store.indexOf('private reinforce(');
	assert.ok(start > 0, 'reinforce() must remain the single place confirmation is written');
	const body = store.slice(start, store.indexOf('\n\t}', start));
	// Reads of updatedAt are required; only assignment is forbidden, in either syntax.
	assert.ok(!/updatedAt\s*[:=][^=]/u.test(body),
		'reinforce() must never assign updatedAt: it is the replacement authority gate, and a refreshed\n'
		+ '    record that carries a newer updatedAt refuses a legitimately older queued source.');
	assert.ok(/this\.db\.prepare\("UPDATE memories SET data=\? WHERE id=\?"\)/u.test(body) && !/this\.record\(/u.test(body),
		'reinforce() must write the row directly and must not route through record() or a helper that\n'
		+ '    does: confirmation changes no content, evidence or status, so it must not create an undo\n'
		+ '    point or an event snapshot for every mentioned record.');
}

// Dormancy is documented four times as "still recallable on request". That is only true while the
// explicit surfaces actually ask for dormant records: `includeDormant` has a default of false, so
// forgetting it turns dormancy into silent deletion for anyone trying to find their own record.
{
	const index = readFileSync('src/index.ts', 'utf8');
	const tool = readFileSync('src/memory/recall-tool.ts', 'utf8');
	// Anchored to the two call sites, not counted: a count is satisfied by moving the option from a
	// surface that needs it to one that does not, which restores the exact defect it guards.
	assert.ok(/name: "memory_recall"[\s\S]{0,1200}?= recall\(/u.test(index)
		&& /const result = retrieveMemories\([^\n]*includeDormant: true/u.test(tool),
		'the memory_recall tool must pass includeDormant: true - it is an explicit request, and\n'
		+ '    dormancy governs what is pushed unprompted, not what can be found.');
	assert.ok(/operation === "search"\)[\s\S]{0,240}?includeDormant: true/u.test(index),
		'`/memory search` must pass includeDormant: true, or dormancy silently deletes a record from\n'
		+ '    the one surface a user reaches for when they know it is there.');
	const start = index.indexOf('before_agent_start');
	const injection = index.slice(start, index.indexOf('buildRuntimeDigest', start));
	assert.ok(start > 0 && !/includeDormant/u.test(injection),
		'automatic injection must NOT include dormant records: not being pushed unprompted is the\n'
		+ '    entire meaning of dormancy.');
}

// Injection relevance has two sides on purpose, and only one of them survives a long prompt. Asking
// the query side alone is what made automatic injection look dead outside short questions: coverage is
// a fraction of everything asked, so it falls as the user says more about the very task the record is
// about. Anchor the pairing, its order, and what the subject side is measured by.
{
	const retriever = readFileSync('src/memory/retriever.ts', 'utf8');
	// The subject side must be carried by naming, never by a share of the record's own vocabulary. The
	// store's candidate containment was tried there and it made recall depend on claim length: a claim
	// may run to MAX_CLAIM_CHARS characters and carry MAX_SEARCH_TERMS bilingual aliases, so the two
	// matches that carried a one-line claim were rejected once it explained itself, and the aliases
	// written to widen a record's recall narrowed it. Review reproduced both.
	assert.ok(!/\bcontainment\(/u.test(retriever) && !/\bmentions\([^)]*searchTerms/u.test(retriever),
		'retriever.ts must not measure relevance as a share of a record\'s own vocabulary (containment or\n'
		+ '    mentions). Any such share makes a record harder to recall the more it says or the more aliases\n'
		+ '    it carries; the subject side is carried by a match that names the topic, see limits.ts.');
	// The gates before the floor are what keep unrelated records out. If the floor were moved ahead of
	// those, a record could clear it that the subject gates would have refused.
	const chain = ['resource-mismatch', 'no-focus-match', 'question-only', 'subject-attribute-mismatch', 'context-mismatch', 'incidental-overlap', 'thin-match']
		.map(reason => retriever.indexOf(`'${reason}'`));
	chain.forEach((at, i) => assert.ok(at > 0 && (i === 0 || at > chain[i - 1]),
		'the relevance gates must stay in order, with the coverage floor after the literal, focus and\n'
		+ '    subject gates: those decide relatedness, the floor only decides aboutness.'));
	// The subject side is crossed by coincidence otherwise: two everyday words shared with a long prompt
	// are as many matches as the claim's real topic, and score as high. Review reproduced an unrelated
	// badge-access note being injected on an ordinary task prompt. Only a match that names a topic
	// separates them, so the requirement is not optional — and it is the whole subject side now, so the
	// query-side floor must stay paired with it: dropping either half restores a single-sided gate.
	assert.ok(/coverage < MIN_FOCUS_COVERAGE && !topicMatches \? 'incidental-overlap'/u.test(retriever),
		'a record the prompt is not mostly about must still match a concept, a literal or one of its own\n'
		+ '    searchTerms, and nothing else may reject it for being that. Requiring query-side coverage\n'
		+ '    alone makes a relevant record unreachable in proportion to how fully the user described the\n'
		+ '    task; without the topic match, two coincidental everyday words inject an unrelated claim.');
	assert.ok(!/MIN_FOCUS_COVERAGE\s*&&(?!\s*!topicMatches)/u.test(retriever),
		'the query-side floor may be paired only with the topic-match requirement: any second condition\n'
		+ '    on the subject side is a floor on the record, and that is what made recall depend on claim length.');
	// What may count as naming a topic — an exact resource, or a concept or model-written alias that is
	// rare in the store, never a bare prose word — is pinned by behaviour rather than by the shape of
	// the statement: src/memory/conversation-recall.test.ts holds the clutter fixtures that go red when
	// a prose word counts, the aliased/alias-less twin pair that goes red when an everyday alias counts,
	// and the rare-alias positive control that goes red when a rare one stops counting.
}

// The live current-turn prompt and replayed history turns must keep separate byte budgets, or
// this regresses to the defect the fix above found: the live prompt clipped to a REPLAYED turn's
// bound, silently discarding a task's own topic past byte 2048 before any feature was extracted.
{
	const query = readFileSync('src/memory/query.ts', 'utf8');
	const sessionContext = readFileSync('src/adapter/session-context.ts', 'utf8');
	assert.ok(query.includes('MAX_QUERY_BYTES') && query.includes('MAX_HISTORY_TURN_BYTES'),
		'query.ts must source the live-prompt and replayed-history budgets from limits.ts by name, not\n'
		+ '    reintroduce a shared literal that collapses the two back into one bound');
	assert.ok(!/\b2048\b/u.test(query) && !/\b2048\b/u.test(sessionContext),
		'query.ts and session-context.ts must not clip by a bare 2048 literal; use MAX_HISTORY_TURN_BYTES\n'
		+ '    so the replayed-history bound cannot drift from the one enforced at its source');
}

// docs/usage.md lists the English directive cues by name. That list is the feature's user-facing
// contract and there is no number in it for the checks above to catch, so anchor the cues
// themselves: dropping one, or dropping the sentence-start anchor that keeps "Do you always ...?"
// a question, must fail here rather than leave the documentation quietly wrong.
{
	const learning = readFileSync('src/memory/learning.ts', 'utf8');
	const directive = /^const DIRECTIVE = .*$/mu.exec(learning);
	assert.ok(directive, 'learning.ts must declare DIRECTIVE in one statement; this check cannot verify it');
	for (const cue of ['from now on', 'going forward', 'in (?:the )?future', 'always', 'never', "don['’]?t", 'do not'])
		assert.ok(directive[0].includes(cue), `DIRECTIVE no longer contains the cue ${cue} that docs/usage.md promises`);
	// One regex, one anchor: every alternative must sit inside the single group that follows the
	// sentence-start anchor, so no cue can be appended as a top-level `|` alternative and thereby
	// match mid-sentence. "in the future" is the case that was once unanchored: unanchored it turned
	// "will this work in the future?" into a directive and overrode the recall-question gate. The
	// walk below checks that the group opened right after the anchor closes only at the very end.
	const prefix = "const DIRECTIVE = /(?:^|[.!?。！？\\n]\\s*)(?:please\\s+)?(?:";
	const anchored = () => {
		if (!directive[0].startsWith(prefix) || !directive[0].endsWith(')/iu;')) return false;
		let depth = 1;
		const inner = directive[0].slice(prefix.length, -'/iu;'.length);
		for (let i = 0; i < inner.length - 1; i++) {
			if (inner[i] === '\\') { i++; continue; }
			if (inner[i] === '(') depth++; else if (inner[i] === ')' && --depth === 0) return false;
		}
		return depth === 1 && inner.at(-1) === ')';
	};
	assert.ok(anchored(),
		'every DIRECTIVE alternative must stay behind the sentence-start anchor, inside the one group that\n'
		+ '    follows it. Position is the only thing separating a standing rule from a question about one.');
	const usage = read.get('docs/usage.md');
	for (const cue of ['from now on', 'going forward', 'in the future', 'always', 'never', "don't", 'do not'])
		assert.ok(usage.includes(`\`${cue}\``), `docs/usage.md no longer documents the ${cue} cue that learning.ts implements`);
}

// "Requires Pi X.Y+" is a promise only the minimum-host CI lane can keep: the development host moves
// with Dependabot, so a minimum stated anywhere else would silently stop being tested.
{
	const minimum = String(parse(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs.integration_min_host.env.MIN_PI_HOST).split('.').slice(0, 2).join('.');
	let claims = 0;
	for (const [file, body] of read) {
		for (const line of body.split('\n')) {
			// Requirement statements only; "on Pi 1.8+ this also ..." describes a newer host's extra, not the floor.
			for (const m of line.matchAll(/(?:\bRequires|\bUse|\bsupports|需要)\s*\**Pi (\d+\.\d+)\+/gu)) { claims++; check(file, line, m[1], minimum, 'minimum Pi host (ci.yml integration_min_host)'); }
		}
	}
	assert.ok(claims >= 5, 'README.md, README.cn.md, docs/usage.md, docs/testing.md and docs/embedding.md must state the minimum Pi host ("Requires Pi X.Y+")');
}

if (failures.length) {
	console.error(`FAIL: ${failures.length} documented constant(s) disagree with the code:\n\n` + failures.join('\n\n') + '\n');
	process.exit(1);
}
console.log(`PASS: documented constants match the code across ${files.length} files; ${HISTORICAL.length} historical mentions allowed by name.`);
