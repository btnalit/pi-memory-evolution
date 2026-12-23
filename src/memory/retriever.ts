import type { DurableMemory } from "./memory-store.ts";
import { isPathScope } from "./origin.ts";
import { clipBytes, fingerprint, redact } from "./privacy.ts";
import { features, featureOffset, foldPlural, LITERALS, MIXED_CASE } from "./search.ts";
import { entityKeys, hubLimit, type EntityKey } from "./entities.ts";
import { memoryQuality } from "./quality.ts";
import { MIN_FOCUS_COVERAGE } from "./limits.ts";
import { FACETS, pastedLiterals, queryFeatures, resolveRecallQuery, withoutRequests, type RecallInput } from "./query.ts";
export { recallQuery, resolveRecallQuery } from "./query.ts";

/** Question words that frame a short question and name no subject, in the forms the query side keeps
 * (most question words never reach it: see FILLER and DISCOURSE in query.ts). */
const QUESTION_WORDS = new Set(['时候', '几点', '几号', '几月', '哪天', '哪里', '哪儿', '哪家', '哪个', '哪些', '多少', '怎么', '怎样', '要注意', '今天', '明天', '昨天',
	'when', 'where', 'how', 'much', 'time']);

function overlap(text: string, query: Set<string>): number {
	const tokens = features(text, false, 'both');
	return [...query].filter((word) => tokens.has(word)).length;
}

/** Relevance scores are NOT confidence/truth scores. No authority bonus for cwd,
 * legacy labels, source IDs or dates. Metadata can only help an explicit origin query. */
/** `link: false` turns entity links off; only the evaluation script and tests use it. */
type RecallOptions = { includeDormant?: boolean; link?: boolean; /** internal: the second pass, after live records answered nothing */ revive?: boolean;
	/** internal: the first pass's documents and word counts, and the dormant states the second pass adds to them */
	base?: { documents: readonly Document[]; dormant: readonly Document[]; frequency: ReadonlyMap<string, number>; qualities: ReadonlyMap<string, ReturnType<typeof memoryQuality>> };
	/** internal: keep the words that only ask, after the question without them found nothing */
	asTyped?: boolean };
type RankedMemory = { memory: DurableMemory; score: number; rankScore: number; quality: ReturnType<typeof memoryQuality>; coverage: number; matches: string[]; reason?: string };
export interface RecallDiagnostics {
	mode: string;
	query: string[];
	context: string[];
	eligible: number;
	excluded: number;
	matched: number;
	selected: string[];
	candidates: { id: string; score: number; rankScore: number; quality: ReturnType<typeof memoryQuality>; coverage: number; matches: string[]; reason: string }[];
	exclusions?: { id: string; reason: string }[];
	/** The record added through a shared name, if any: which key, and which asked-about words it supplied. */
	linked?: { id: string; via: string; supplies: string[] };
}

// Shared across calls, so read-only: a caller that mutated one would corrupt every later recall.
type DocumentFeatures = { readonly body: ReadonlySet<string>; readonly mentions: ReadonlySet<string>; readonly aliases: ReadonlySet<string>; readonly origin: ReadonlySet<string>; readonly entities: ReadonlySet<EntityKey>;
	/** the names in mixed case it states, and the words it has only as pieces of them: `mysql` and `sql` */
	readonly names: readonly string[]; readonly pieces: ReadonlySet<string>;
	/** how many words the body says: a name does not count again beside its pieces */
	readonly length: number;
	/** its neighbouring English words written as one, `claudecode` for "Claude Code", and where it says them */
	readonly joined: ReadonlyMap<string, "body" | "aliases"> };
/** Above this many records the cache is dropped and rebuilt; a store this size is far past any measured one. */
export const DOCUMENT_CACHE_LIMIT = 50_000;
const documentCache = new Map<string, { content: string; terms: string; scope: string; features: DocumentFeatures }>();
/** Test hook: the cache is a pure function of the record text, so clearing it changes no result. */
export function documentCacheSize(clear = false): number { if (clear) for (const kept of [documentCache, originCache, writtenApart, writtenTogether]) kept.clear(); return documentCache.size; }
/** The words that any record read so far holds as two neighbours, and those it holds as one: what is in neither
 * need not be looked for record by record. They only grow, so a record edited since leaves a word too many. */
const writtenApart = new Set<string>(), writtenTogether = new Set<string>();
/** Shorter ones are too often a word of their own: "to do", "is it". */
const MIN_JOINED = 5;
/** An English word, and the next one when a single space or hyphen is between them. */
const NEIGHBOURS = /(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9]*(?=([ -][A-Za-z][A-Za-z0-9]*)(?![A-Za-z0-9_]))/gu;
/** Each two neighbouring words of a text, written as one: `claudecode` for "Claude Code". Not those of a path. */
function eachPair(text: string, found: (one: string, pair: string) => void): void {
	const prose = /\/|\.\w|-\w+-/u.test(text) ? text.replace(LITERALS, "\n") : text;
	for (const [word, next] of prose.matchAll(NEIGHBOURS)) {
		const one = (word + next!.slice(1)).toLowerCase();
		if (one.length >= MIN_JOINED) found(one.endsWith("s") ? foldPlural(one) : one, word + next);
	}
}
/** What an origin says: a store has few of them and many records of each. */
const originCache = new Map<string, ReadonlySet<string>>();
function originWords(scope: string): ReadonlySet<string> {
	let words = originCache.get(scope);
	// Only a working-directory path says anything about a topic; an opaque host label (one per user,
	// the same on every record) or `legacy` would only match prompts that happen to name it.
	if (!words) originCache.set(scope, words = new Set(!isPathScope(scope) ? [] : [scope, scope.split(/[\\/]/u).at(-1) ?? ""]
		.flatMap((text) => [...features(text, false, 'both')]).filter((word) => !word.startsWith("concept:"))));
	return words;
}
/** The names in mixed case in a text, in lower case, each with the words it is split into. */
const namesIn = (text: string) => new Map([...text.matchAll(MIXED_CASE)].map(([name]) => [foldPlural(name.toLowerCase()), [...features(name, false, true)]] as const));
/** A record's search features. `features()` is a pure function of its text, so the result is kept
 * per record id for the life of the process and reused while the content, aliases and scope are the
 * same strings - checked on every read, so an edit, a rewrite, a dream merge or another store's
 * record with the same id never sees stale features, whatever its revision says. Only stored record
 * text is cached, never a user query. */
function documentFeatures(memory: DurableMemory): DocumentFeatures {
	const terms = (memory.searchTerms ?? []).join(" ");
	const hit = documentCache.get(memory.id);
	if (hit && hit.content === memory.content && hit.terms === terms && hit.scope === memory.scope) return hit.features;
	// Within one record, the body and mention texts are often identical: segment them once.
	const local = new Map<string, Set<string>>();
	const tokenize = (text: string) => {
		let result = local.get(text);
		if (!result) { result = features(text, false, 'both'); local.set(text, result); }
		return result;
	};
	const mentions = tokenize(memory.content), aliases = tokenize(terms);
	const names = [...namesIn(`${memory.content}\n${terms}`).keys()];
	const alone = new Set(names.length ? [memory.content, terms].flatMap((text) => [...features(text, false, 'whole')]) : []);
	// A quoted question in an incident/replay note is a mention, not its answer.
	const said = memory.content.replace(/“[^”\n]*[?？]”|「[^」\n]*[?？]」|"[^"\n]*[?？]"/gu, ' '), body = tokenize(said);
	const joined = new Map<string, "body" | "aliases">();
	eachPair(terms, (one) => { joined.set(one, "aliases"); writtenApart.add(one); });
	eachPair(said, (one) => { joined.set(one, "body"); writtenApart.add(one); });
	for (const words of [mentions, aliases]) for (const word of words) if (word.length >= MIN_JOINED && word < "{" && word >= "a") writtenTogether.add(word);
	const computed: DocumentFeatures = {
		body,
		mentions,
		aliases,
		origin: originWords(memory.scope),
		entities: entityKeys(memory, mentions),
		names,
		pieces: new Set(names.length ? [...mentions, ...aliases].filter((word) => !alone.has(word)) : []),
		length: names.length ? features(said, false, true).size : body.size,
		joined,
	};
	if (documentCache.size >= DOCUMENT_CACHE_LIMIT) { documentCache.clear(); originCache.clear(); }
	documentCache.set(memory.id, { content: memory.content, terms, scope: memory.scope, features: computed });
	return computed;
}

/** Reads the records for a question that states names in mixed case. The question holds such a name only as
 * the words it is split into (GitHub: `git`, `hub`), so two things about each record are settled here:
 * - one that states the name in any case ("github") has all of those words;
 * - a word it has only as a piece of another name is not one of them: `git` in GitLab, `sql` in PostgreSQL
 *   when MySQL is asked for. A name around the asked one or inside it is not another (getUser, getUserName). */
function readerFor(text: string): (d: Document) => Document {
	const names = namesIn(text);
	if (!names.size) return (d) => d;
	const typedAlone = queryFeatures(text, 'whole');
	const all = [...names];
	const pieces = new Set(all.flatMap(([, words]) => words).filter((word) => !typedAlone.has(word)));
	// The same names recur across records: which asked names contain it or are in it is settled once for each.
	const seen = new Map<string, readonly string[]>();
	const kin = (other: string) => {
		let words = seen.get(other);
		if (!words) seen.set(other, words = [...new Set(all.filter(([name]) => other.includes(name) || name.includes(other)).flatMap(([, parts]) => parts))]);
		return words;
	};
	return (d) => {
		const stated = all.filter(([name]) => d.mentions.has(name) || d.aliases.has(name));
		const foreign = new Set<string>();
		for (const word of d.pieces) if (pieces.has(word)) foreign.add(word);
		if (foreign.size) {
			for (const [, words] of stated) for (const word of words) foreign.delete(word);
			for (const other of d.names) if (foreign.size) for (const word of kin(other)) foreign.delete(word);
		}
		if (!stated.length && !foreign.size) return d;
		const read = (words: ReadonlySet<string>) => {
			const result = new Set(words);
			for (const [name, parts] of stated) if (words.has(name)) for (const part of parts) result.add(part);
			for (const word of foreign) result.delete(word);
			return result;
		};
		return { ...d, body: read(d.body), mentions: read(d.mentions), aliases: read(d.aliases), foreign };
	};
}

/** Reads the records for a question that writes as one what a record writes as two words, or the other way
 * round: "claudecode 端口" and "Claude Code 端口是…", "open webui" and "openwebui". The record then says the
 * asked words. Only exactly the same letters, only two words, and never a list of names. */
function joinedReader(text: string, asked: Iterable<string>): (d: Document) => Document {
	const together = [...asked].filter((word) => writtenApart.has(word));
	const apart = new Map<string, string[]>();
	eachPair(text, (one, pair) => { if (writtenTogether.has(one) && !apart.has(one)) apart.set(one, [...features(pair, false, true)]); });
	if (!together.length && !apart.size) return (d) => d;
	return (d) => {
		const body: string[] = [], aliases: string[] = [];
		for (const word of together) { const where = d.joined.get(word); if (where) (where === "body" ? body : aliases).push(word); }
		for (const [one, words] of apart) {
			if (d.body.has(one)) body.push(...words);
			if (d.aliases.has(one)) aliases.push(...words);
		}
		if (!body.length && !aliases.length) return d;
		return { ...d, body: new Set([...d.body, ...body]), mentions: new Set([...d.mentions, ...body]), aliases: new Set([...d.aliases, ...aliases]) };
	};
}

/** A short question of its own, not a task prompt or a follow-up: "车保养做了吗？", "did the car service happen?". */
const ASKED = /[?？]\s*$|(?:[吗呢么嘛没]|没有|如何|怎么样了?|怎样了?|多少|几[点号天个次]?|哪[里儿天个些家])[\s。.!！]*$|^\s*(?:did|does|is|are|was|were|has|had|what|when|where|which|who|how|why)\b/iu;
/** Features a question may have and still count as asking about one thing. */
export const ASKED_FEATURES = 6;
/** Status words a question wraps around its subject ("is X done?"): a record tagged [done] is not about X for saying it. */
const STATUS_WORDS = new Set(['concept:done', 'concept:pending', 'concept:status', 'concept:progress']);

function evaluateOnce(memories: readonly DurableMemory[], prompt: RecallInput, now: number, options: RecallOptions) {
	const plan = typeof prompt === 'string' ? resolveRecallQuery(prompt) : prompt;
	const context = queryFeatures(withoutRequests(plan.context ?? ''), true);
	// Words that only ask are left out (see withoutRequests), unless one word is all that remains
	// ("看一下代码"): that prompt is as likely to ask for work on the thing as for what is remembered of it,
	// and with its request words a lone match stays as thin as it was.
	const bare = options.asTyped ? plan.query : withoutRequests(plan.query);
	let query = queryFeatures(bare, true);
	const shortened = bare !== plan.query && (query.size > 1 || context.size > 0);
	if (bare !== plan.query && !shortened) query = queryFeatures(plan.query, true);
	for (const word of query) context.delete(word);
	const qualities = options.base?.qualities ?? new Map(memories.map(m => [m.id, memoryQuality(m, now)]));
	// Dormancy keeps a week-old state out of prompts nobody asked it for. A user who asks about that
	// very thing is owed it, done or not, marked stale: "车保养做了吗" must not get nothing because the
	// answer was written eight days ago. Only project state, only for a short question of its own,
	// only when the record is most of what was asked, and only when no live record answers it.
	const askedDirectly = !options.includeDormant && plan.mode === 'direct' && !context.size && query.size <= ASKED_FEATURES && ASKED.test(plan.query);
	const revivable = (m: DurableMemory) => !!options.revive && askedDirectly && m.kind === 'project_state' && qualities.get(m.id)!.dormant;
	const excludedState = (m: DurableMemory) => ["forgotten", "conflicted"].includes(m.status) ? m.status
		: m.feedback?.accuracy?.verdict === "incorrect" ? "disputed" : undefined;
	const excludedReason = (m: DurableMemory) => excludedState(m)
		?? (!options.includeDormant && qualities.get(m.id)!.dormant && !revivable(m) ? "dormant" : undefined);
	const active = memories.filter(m => !excludedReason(m));
	const diagnostics: RecallDiagnostics = { mode: plan.mode, query: [...query].slice(0, 32), context: [...context].slice(0, 32),
		eligible: active.length, excluded: memories.length - active.length, matched: 0, selected: [], candidates: [],
		exclusions: memories.filter(m => excludedReason(m)).slice(0, 10).map(m => ({ id: clipBytes(redact(m.id), 120), reason: excludedReason(m)! })) };
	if (!query.size) return { ranked: [] as RankedMemory[], diagnostics, documents: [] as Document[], dormant: [] as Document[], query, unknown: new Set<string>(), evaluated: [] as RankedMemory[], canRevive: false, shortened: false, frequency: new Map<string, number>(), qualities };
	// Segmentation of the stored records is the cost of every recall (Intl.Segmenter over every
	// record, every prompt), so it is cached across calls - see documentFeatures. Queries are never cached.
	// The second pass is the first pass's store plus the dormant states, so it reuses what the first pass
	// counted and only adds the dormant states: on a large store, counting again is most of its cost.
	const typed = `${plan.query}\n${plan.context ?? ''}`, named = readerFor(typed);
	const read = (records: readonly DurableMemory[]) => {
		// joinedReader looks for what the records hold, so they are all read first.
		const documents: Document[] = records.map((memory) => ({ memory, ...documentFeatures(memory) }));
		const joined = joinedReader(typed, [...query, ...context]);
		return documents.map((d) => joined(named(d)));
	};
	const added = options.base?.dormant ?? [];
	const documents = options.base ? [...options.base.documents, ...added] : read(active);
	const unknown = new Set<string>();
	const frequency = new Map<string, number>();
	const weights = new Map([...query, ...context].map((word) => {
		const has = (d: Document) => d.mentions.has(word) || d.aliases.has(word) || d.origin.has(word);
		// Words left out of a record (see readerFor) still count for how common they are, so no weight moves.
		let df = options.base?.frequency.has(word) ? options.base.frequency.get(word)! : 0, stated = false;
		for (const d of options.base?.frequency.has(word) ? added : documents) if (has(d)) { df++; stated = true; } else if (d.foreign?.has(word)) df++;
		frequency.set(word, df);
		if (!stated && !(options.base && documents.some(has))) unknown.add(word);
		// No evidence is not rare evidence: unseen question words must not receive
		// the largest IDF. Exact resource constraints and thin-match gates still apply.
		return [word, (word.startsWith("literal:") ? 2 : 1) * (df ? 1 + Math.log((documents.length + 1) / (df + 1)) : 1)];
	}));
	// A word names a topic only if it is rare in the store. The subject side is only as strong as
	// its weakest alias: the evolution prompt asks for aliases grounded in the claim, so a compliant
	// model writes `server` for a note about the server room, and that everyday word then carried the
	// note onto any task prompt mentioning a server — while its alias-less twin was correctly held
	// out. Rarity is data-driven and prompt-invariant, the property the subject side already has:
	// the same document frequency that weights the word decides whether it can name anything.
	// Exact paths and filenames are identities, not vocabulary, and are exempt. The floor is where
	// the rule's two costs meet: at 2 it silenced a real topic as soon as three records carried it
	// (three notes aliased `billing` recalled nothing on a long billing prompt in any store under
	// 150 records), which is the ordinary shape of a project store; at 3 a topic keeps naming its
	// records up to three of them, and an everyday alias is held out from df 4. Below that the data
	// cannot tell an everyday word from a topic: in a store where only one note talks about servers,
	// "server" is that note's topic. See conversation-recall.test.ts for both sides of the line.
	const rare = (word: string) => frequency.get(word)! <= Math.max(3, 0.02 * documents.length);
	const total = [...query].reduce((sum, word) => sum + weights.get(word)!, 0);
	// Every literal the user typed is a constraint on every record. One that arrived inside pasted
	// material — a stack frame, a diff, fenced code, a file:line reference — keeps its weight above
	// but is not required, or a trace ahead of the ask would reject the whole store (query.ts).
	const pasted = new Set([...pastedLiterals(plan.query), ...pastedLiterals(plan.context ?? '')]);
	const literals = [...query, ...context].filter(word => word.startsWith('literal:') && !pasted.has(word));
	const subjects = [...context].filter(word => !FACETS.has(word));
	const subjectWeight = subjects.reduce((sum, word) => sum + weights.get(word)!, 0);
	const namedSubjects = subjects.filter(word => !word.startsWith('concept:'));
	// A short named-subject attribute query must not substitute another subject or
	// another attribute when its best answer has been forgotten/quarantined.
	// Generic status/progress words describe the request, not a required answer token.
	const directNames = [...query].filter(word => !word.startsWith('concept:') && !word.startsWith('literal:') && !/^\d/u.test(word) && !FACETS.has(word));
	const directFacets = [...query].filter(word => FACETS.has(word) && !['concept:status', 'concept:progress', 'error', '错误'].includes(word));
	const focusedDirect = !context.size && query.size <= 4 && directNames.length === 1 && directFacets.length > 0;
	// Words that frame a short question rather than name its subject: a lone Han character (房租怎么交的
	// has 怎 and 交) and the question words both languages wrap around one subject. They do not make a
	// question long enough to need two matches; see `thin` below.
	const framing = (word: string) => /^\p{Script=Han}$/u.test(word) || QUESTION_WORDS.has(word);
	const subjectWords = [...query].filter(word => !framing(word));
	// A lone match is thin when the prompt says something the store has never heard of. An unknown
	// single Han character counts for that, with one exception. Treating such characters as grammar
	// everywhere injected unrelated records into generic prompts on a real store ("帮我看看这段代码有什么
	// 问题" matched one model-written alias, 代码, and 段 no longer counted). But a short question whose one
	// match is a rare word the record's own text states ("房租怎么交的" → 房租, "when is my physical" →
	// physical) has found its subject; only an unknown subject word, not 怎 or 交 or `when`, can still
	// make it thin. Measured on a copy of a real store (809 active records): 0 → 12 of 28 short Chinese
	// and 35 → 56 of 60 short English questions found their record, the 43 real prompts unchanged.
	const thin = (matches: readonly string[], focusMatches: number, body: ReadonlySet<string>) => {
		if (subjectWords.length >= 3 && focusMatches < 2) return true;
		if (focusMatches !== 1) return false;
		const lone = matches.find(word => query.has(word))!;
		if (subjectWords.some(word => word !== lone && unknown.has(word) && !FACETS.has(word))) return true;
		const named = !lone.startsWith('concept:') && lone.length >= 2 && body.has(lone) && rare(lone);
		return !named && [...query].some(word => unknown.has(word) && !FACETS.has(word));
	};
	const askedSubjects = [...query].filter(word => !FACETS.has(word) && !STATUS_WORDS.has(word) && !framing(word));
	const askedSubjectWeight = askedSubjects.reduce((sum, word) => sum + weights.get(word)!, 0);
	// The second pass admits dormant states only (see 'not-revived'), so it scores only those that share
	// a word with the question; the rest would score nothing. The weights above still count the whole
	// store, so a word is exactly as rare as it would be if every record were scored.
	const shares = (d: Document) => [...weights.keys()].some(word => d.body.has(word) || d.aliases.has(word) || d.mentions.has(word) || d.origin.has(word));
	const evaluated: RankedMemory[] = (options.revive ? added.filter(shares) : documents).map(({ memory, body, mentions, aliases, origin, length }) => {
		let score = 0, covered = 0, focusMatches = 0, evidenceMatches = 0, topicMatches = 0;
		const matches: string[] = [];
		for (const [word, weight] of weights) {
			const factor = body.has(word) ? 1 : aliases.has(word) ? 0.8 : mentions.has(word) ? 0.25 : origin.has(word) ? 0.2 : 0;
			if (factor) {
				score += weight * factor * (query.has(word) ? 1 : 0.35);
				if (query.has(word)) {
					covered += weight; focusMatches++;
					if (body.has(word) || aliases.has(word) || origin.has(word)) evidenceMatches++;
					// Something that names a topic, as opposed to a word that merely occurs in one:
					// an exact resource identity, or — when rare in the store — a curated concept
					// synonym or one of the aliases the model wrote for this very claim. See the
					// subject gate below, and `rare` above for why an everyday alias is not a name.
					if (word.startsWith('literal:') || ((word.startsWith('concept:') || aliases.has(word)) && rare(word))) topicMatches++;
				}
				matches.push(word);
			}
		}
		// Mild length normalization rewards focused evidence without erasing useful
		// long claims or letting brevity overcome a missing subject/constraint.
		score *= 0.8 + 0.2 * Math.min(1, 12 / Math.max(1, length));
		// A single Han character that is half of a Han pair this record matched is part of that word
		// (车险 asked as 车, 险, 车险), not a second subject the record failed to cover.
		const halves = new Set(matches.filter(word => /^\p{Script=Han}{2}$/u.test(word) && query.has(word)).flatMap(word => [...word]));
		const queryCoverage = (covered + [...halves].filter(char => query.has(char) && !matches.includes(char)).reduce((sum, char) => sum + weights.get(char)!, 0)) / total;
		// A dormant state is revived for what it is about, not for a generic facet word ("progress",
		// "status", 端口) that half the store shares: its share of the question's subject words decides.
		// The second look runs only for a question with a subject word (see canRevive), so the share is defined.
		const subjectCoverage = askedSubjects.length ? askedSubjects.filter(word => matches.includes(word)).reduce((sum, word) => sum + weights.get(word)!, 0) / askedSubjectWeight : 0;
		const coverage = revivable(memory) ? subjectCoverage : queryCoverage;
		const reason = literals.some(word => !matches.includes(word)) ? 'resource-mismatch'
			: !focusMatches ? 'no-focus-match'
			: !evidenceMatches ? 'question-only'
			: focusedDirect && (directNames.some(word => !body.has(word) && !aliases.has(word) && !origin.has(word))
				|| directFacets.some(word => !body.has(word) && !aliases.has(word))) ? 'subject-attribute-mismatch'
			: (namedSubjects.length ? namedSubjects.some(word => !matches.includes(word))
				: subjects.length && subjects.filter(word => matches.includes(word)).reduce((sum, word) => sum + weights.get(word)!, 0) / subjectWeight < 0.6) ? 'context-mismatch'
			// Either side may carry a record: the prompt is mostly about it (the query-side floor), or
			// the prompt NAMES its topic. Requiring the query side alone made injection fail precisely
			// as a user said more, which is the normal shape of a task prompt. Measuring the subject
			// side as a share of the record's own vocabulary — the store's candidate containment —
			// made it fail as the CLAIM said more instead: a claim may run to 800 characters and carry
			// eight bilingual aliases, so the same two matches that carried a one-line claim sank once
			// it explained itself, and the aliases written to widen a record's recall narrowed it. No
			// share of the record can be the floor here; what the prompt engages is. See limits.ts.
			// Bare prose words cannot carry a record on this side: on a long prompt two coincidental
			// everyday words ("server", "needs") are as many matches as the two words that are a
			// claim's actual topic, and score no lower. Measured on a 20-record store, an unrelated
			// badge-access note and an unrelated onboarding note were both injected next to the correct
			// preference on one ordinary task prompt. So require at least one match that NAMES a topic —
			// a curated concept synonym, an exact path/filename, or one of the model-written aliases for
			// this claim. The query side is unaffected: a prompt that really is about a record needs none.
			: coverage < MIN_FOCUS_COVERAGE && !topicMatches ? 'incidental-overlap'
			: thin(matches, focusMatches, body) ? 'thin-match'
			// A dormant state is offered only when it is most of what the question is about, not a word or two of it.
			: revivable(memory) && coverage < MIN_FOCUS_COVERAGE ? 'dormant'
			// The second pass only adds dormant states. A live record it would now admit was rejected by
			// the first pass; it only passes here because the dormant records changed the word statistics.
			: options.revive && !revivable(memory) ? 'not-revived'
			: undefined;
		const quality = qualities.get(memory.id)!;
		return { memory, score, rankScore: score * quality.factor, quality, coverage, matches, reason };
	});
	const best = evaluated.reduce((best, r) => !r.reason ? Math.max(best, r.score) : best, 0);
	// Quality only orders already-relevant evidence. It cannot rescue weak matches.
	for (const item of evaluated) if (!item.reason && item.score < best * 0.75) item.reason = 'relative-cutoff';
	evaluated.sort((a,b) => b.rankScore-a.rankScore || Number(b.memory.layer === "pinned")-Number(a.memory.layer === "pinned")
		|| Date.parse(b.memory.updatedAt)-Date.parse(a.memory.updatedAt) || a.memory.id.localeCompare(b.memory.id));
	const ranked = evaluated.filter(r => !r.reason);
	diagnostics.matched = ranked.length;
	diagnostics.candidates = evaluated.filter(r => r.score > 0).slice(0, 10).map(r => ({ id: clipBytes(redact(r.memory.id), 120),
		score: Number(r.score.toFixed(3)), rankScore: Number(r.rankScore.toFixed(3)), quality: r.quality,
		coverage: Number(r.coverage.toFixed(3)), matches: r.matches.slice(0, 16), reason: r.reason ?? 'eligible' }));
	// And only in place of nothing: the first pass is exactly the live store, and only when it answers
	// nothing is the question asked again with its dormant states in. A linked neighbour is unasked-for,
	// so a dormant record is never one.
	// A dormant state can only be revived for one of the question's subject words, so a question with
	// none ("any progress?") revives nothing, and a second pass that no dormant state shares a subject
	// word with is not run: on a large store it would re-weigh every
	// record for nothing on each question the store cannot answer.
	const dormant = ranked.length || options.revive || !askedDirectly || !askedSubjects.length ? []
		: read(memories.filter(m => m.kind === 'project_state' && qualities.get(m.id)!.dormant && !excludedState(m)));
	const canRevive = dormant.some(({ body, mentions, aliases, origin }) => askedSubjects.some(word => body.has(word) || aliases.has(word) || mentions.has(word) || origin.has(word)));
	return { ranked, diagnostics, documents: documents.filter(d => !revivable(d.memory)), dormant, query, unknown, evaluated, canRevive, shortened, frequency, qualities };
}
function evaluate(memories: readonly DurableMemory[], prompt: RecallInput, now: number, options: RecallOptions) {
	const plan = typeof prompt === 'string' ? resolveRecallQuery(prompt) : prompt;
	const first = evaluateOnce(memories, plan, now, options);
	// Leaving words out can also cost a record: "顺便帮我查一下数据库端口" without 查 is a short question with one
	// name in it, 顺便, which the record then has to state. So a question that finds nothing is judged once
	// more as it was typed, before any dormant state is offered instead.
	const typed = first.shortened && !first.ranked.length ? evaluateOnce(memories, plan, now, { ...options, asTyped: true }) : undefined;
	if (typed?.ranked.length) return { ...typed, revived: false };
	for (const live of typed ? [first, typed] : [first]) if (live.canRevive) {
		const second = evaluateOnce(memories, plan, now, { ...options, asTyped: live === typed, revive: true, base: { documents: live.documents, dormant: live.dormant, frequency: live.frequency, qualities: live.qualities } });
		// A revived answer is never linked: the second pass returns no documents for the records it revived.
		if (second.ranked.length) return { ...second, revived: true };
	}
	return { ...first, revived: false };
}
type Document = { memory: DurableMemory } & DocumentFeatures & {
	/** words left out of this record for the question at hand: pieces of another name, see readerFor */
	foreign?: ReadonlySet<string> };

/**
 * One hop through a shared name, for a question the selected records answer only in part.
 * "Hermes 的记忆库端口是多少" selects the record that Hermes keeps its memory in PostgreSQL; the port
 * is in a PostgreSQL record that never says Hermes, so no gate above can reach it. Both records state
 * the name PostgreSQL, and the second carries what the first leaves unanswered.
 *
 * Deliberately narrow, because every added record is unasked-for text in the system prompt:
 * - only when fewer than `limit` records were selected, and never from nothing;
 * - only through a key on at most `hubLimit` active records (a category is not a link);
 * - the neighbour must complete the question: carry every question word that some record in the
 *   store carries and no selected record does. Supplying one such word was not enough on a real
 *   store: records were added through a review label (`p0`) because they said `next`, and through
 *   `TOCTOU` because they said `treat`. A question the selection already answers gets nothing;
 * - it is one of the same active records evaluate() saw, so forgotten, conflicted, disputed and (for
 *   injection) dormant records stay out exactly as before;
 * - at most one, placed last, inside the same three-row, 2,048-byte digest.
 * Ties go to the better-ranked record, then to the lower id.
 */
function linkNeighbour(selected: readonly DurableMemory[], documents: readonly Document[], query: ReadonlySet<string>,
	unknown: ReadonlySet<string>, evaluated: readonly RankedMemory[]): { memory: DurableMemory; via: string; supplies: string[] } | undefined {
	const chosen = new Set(selected.map((m) => m.id));
	const own = documents.filter((d) => chosen.has(d.memory.id));
	const known = new Set<string>();
	for (const d of own) for (const set of [d.mentions, d.aliases, d.origin]) for (const word of set) known.add(word);
	const missing = [...query].filter((word) => !known.has(word) && !unknown.has(word));
	if (!own.length || !missing.length) return undefined;
	// Who states each name a selected record states: one pass over the store, for those names only.
	const names = new Set(own.flatMap((d) => [...d.entities]));
	const stating = new Map<EntityKey, Document[]>();
	for (const d of documents) for (const key of d.entities) if (names.has(key)) (stating.get(key) ?? stating.set(key, []).get(key)!).push(d);
	const limit = hubLimit(documents.length);
	const rank = new Map(evaluated.map((r) => [r.memory.id, r.rankScore]));
	const seen = new Set(selected.map((m) => fingerprint(JSON.stringify([m.scope, m.content]))));
	let best: { memory: DurableMemory; via: EntityKey; rank: number } | undefined;
	for (const [key, records] of stating) {
		if (records.length > limit) continue;
		for (const { memory, body, aliases } of records) {
			if (chosen.has(memory.id) || !missing.every((word) => body.has(word) || aliases.has(word))
				|| seen.has(fingerprint(JSON.stringify([memory.scope, memory.content])))) continue;
			const score = rank.get(memory.id) ?? 0;
			if (!best || score > best.rank || (score === best.rank && memory.id < best.memory.id)) best = { memory, via: key, rank: score };
		}
	}
	return best && { memory: best.memory, via: best.via, supplies: missing };
}

export function rankMemories(memories: readonly DurableMemory[], prompt: RecallInput, now = Date.now(), options: RecallOptions = {}) {
	return evaluate(memories, prompt, now, options).ranked;
}

function selectRanked(ranked: RankedMemory[], limit: number): DurableMemory[] {
	if (limit <= 0) return [];
	const selected: DurableMemory[] = [];
	const seen = new Set<string>();
	const covered = new Map<string, Set<string>>();
	for (const { memory, matches } of ranked) {
		const key = fingerprint(JSON.stringify([memory.scope, memory.content]));
		if (seen.has(key)) continue;
		// For specific multi-feature questions, don't spend another slot repeating the
		// same matched facets from the same origin. Different origins remain distinct.
		// A progress note mentioning a question must not hide a preference/fact that
		// answers it. Facet diversity is tracked separately for each evidence kind.
		const facetKey = JSON.stringify([memory.scope, memory.kind]);
		const previous = covered.get(facetKey) ?? new Set<string>();
		if (matches.length >= 2 && ranked[0].matches.length >= 3 && matches.every((term) => previous.has(term))) continue;
		seen.add(key); matches.forEach((term) => previous.add(term)); covered.set(facetKey, previous);
		selected.push(memory);
		if (selected.length >= limit) break;
	}
	return selected;
}

/** Two records of one origin and kind that match exactly the same words of the question are, to the question,
 * the same thing, and their scores differ only by evidence and age. The older one then led because it was
 * worth more as evidence: a port the user stated stayed first after a summary recorded that it had changed,
 * and a summary may not retire what the user said, so it stayed first for good. The newer record holds where
 * that thing stands now, so among such records the newest leads, in the places the scores gave them; both are
 * still selected, each with its own evidence and date, though the digest's byte limit can then cut a different
 * last one. A record with a human verdict (pinned, confirmed, a manual correction or marked accurate) is never
 * moved behind a newer one: its group keeps the score order. */
function newestFirstWithinSame(selected: DurableMemory[], ranked: readonly RankedMemory[]): void {
	const words = new Map(ranked.map((r) => [r.memory.id, [...new Set(r.matches)].sort()]));
	const groups = new Map<string, number[]>();
	selected.forEach((m, i) => {
		const key = JSON.stringify([m.scope, m.kind, words.get(m.id) ?? [m.id]]);
		groups.set(key, [...(groups.get(key) ?? []), i]);
	});
	const settled = (m: DurableMemory) => m.layer === "pinned" || m.status === "confirmed" || m.evidence?.basis === "manual_correction"
		|| m.feedback?.accuracy?.verdict === "accurate";
	for (const places of groups.values()) {
		const members = places.map((i) => selected[i]);
		if (members.length < 2 || members.some(settled)) continue;
		members.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
		places.forEach((place, j) => { selected[place] = members[j]; });
	}
}

/** A revived answer is week-old states of what the question names, and the newest of them is where that
 * thing stands. The redundancy rule in `selectRanked` keeps a state out when it repeats the question words
 * of a better-scored one, so on a specific question (three or more matched words) restatements of an older
 * state could hide the newest one. Whatever that rule would count as a repeat of the top record's words, from
 * the same origin and kind, is a state of the same thing, and the newest of those always gets a place: a free
 * one, or else the place of the lowest-ranked record other than the top one. A shorter question is left as it
 * is: two shared words do not make a newer record a state of the same thing (a ledger migration that only
 * mentions Stripe is not the Stripe migration), and the newest record leads a revived answer. */
function keepNewestState(selected: DurableMemory[], ranked: readonly RankedMemory[], limit: number): void {
	const top = ranked[0];
	if (!top || limit < 2 || top.matches.length < 3) return;
	const kin = JSON.stringify([top.memory.scope, top.memory.kind]);
	let newest = top;
	for (const r of ranked) if (r.matches.length >= 2 && r.matches.every((t) => top.matches.includes(t))
		&& JSON.stringify([r.memory.scope, r.memory.kind]) === kin && Date.parse(r.memory.updatedAt) > Date.parse(newest.memory.updatedAt)) newest = r;
	const key = fingerprint(JSON.stringify([newest.memory.scope, newest.memory.content]));
	if (selected.some((m) => m.id === newest.memory.id || fingerprint(JSON.stringify([m.scope, m.content])) === key)) return;
	if (selected.length < limit) selected.push(newest.memory); else selected[selected.length - 1] = newest.memory;
}

/** One evaluation for both injection and transient diagnostics; never persists queries. */
export function retrieveMemories(memories: readonly DurableMemory[], prompt: RecallInput, limit = 3, now = Date.now(), options: RecallOptions = {}) {
	const { ranked, diagnostics, documents, query, unknown, evaluated, revived } = evaluate(memories, prompt, now, options);
	const selected = selectRanked(ranked, limit);
	if (revived) keepNewestState(selected, ranked, limit);
	// Revived states are chosen by score like any others, so a newer state about something else never
	// takes the place of the one the question named; only the newest state of that same thing is sure of
	// a place (see keepNewestState). The ones chosen are week-old states that answer the same short
	// question at different times, so the newest leads. A project state is never reinforced, so its
	// `updatedAt` is when it was last confirmed. The sort is stable: two states with
	// the same time keep the order the scores gave them.
	if (revived) selected.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	else newestFirstWithinSame(selected, ranked);
	if (options.link !== false && selected.length < limit) {
		const linked = linkNeighbour(selected, documents, query, unknown, evaluated);
		if (linked) {
			selected.push(linked.memory);
			diagnostics.linked = { id: clipBytes(redact(linked.memory.id), 120), via: clipBytes(redact(linked.via), 120), supplies: linked.supplies.slice(0, 16) };
		}
	}
	diagnostics.selected = selected.map(m => clipBytes(redact(m.id), 120));
	for (const item of diagnostics.candidates) if (item.reason === 'eligible') {
		item.reason = diagnostics.selected.includes(item.id) ? 'selected' : 'selection-limit-or-redundancy';
	} else if (diagnostics.linked?.id === item.id) item.reason = 'linked';
	return { selected, diagnostics };
}

export function selectRelevantMemories(memories: readonly DurableMemory[], prompt: RecallInput, limit = 3, now = Date.now(), options: RecallOptions = {}): DurableMemory[] {
	return retrieveMemories(memories, prompt, limit, now, options).selected;
}

/** Use the matching sentence instead of blindly cutting off the beginning. */
export function excerpt(content: string, prompt: RecallInput, budget = 400): string {
	const clean = redact(content).trim();
	if (Buffer.byteLength(clean) <= budget) return clean;
	if (budget <= 3) return clipBytes(clean, Math.max(0, budget));
	const query = queryFeatures(withoutRequests(typeof prompt === 'string' ? prompt : prompt.query), 'both');
	const context = queryFeatures(withoutRequests(typeof prompt === 'string' ? '' : prompt.context ?? ''), 'both');
	const sentences = clean.split(/(?<=[。！？!?])\s*|(?<=\.)\s+|\n+/u).filter(Boolean);
	const order = sentences.map((_, i) => i).sort((a,b) => overlap(sentences[b], query)-overlap(sentences[a], query) || overlap(sentences[b], context)-overlap(sentences[a], context) || a-b);
	const top = order[0] ?? 0;
	const best = sentences[top] ?? clean;
	if (Buffer.byteLength(best) <= budget - 3) {
		// The best sentence often only NAMES the subject ("Hermes 的记忆库用 PostgreSQL") while the
		// attribute asked about sits next to it ("端口是 5433。"). Spend the rest of the budget on the
		// neighbours, one at a time, after before before, keeping room for both ellipses (3 bytes each).
		// Neighbours are cut from the original text, so the space after an English full stop survives
		// ("feature. As of", not "feature.As of"); any run of whitespace, line breaks included, reads as one space.
		const starts: number[] = [];
		for (let i = 0, from = 0; i < sentences.length; i++) { starts.push(clean.indexOf(sentences[i], from)); from = starts[i] + sentences[i].length; }
		const span = (a: number, b: number) => clean.slice(starts[a], starts[b] + sentences[b].length).replace(/\s+/gu, " ");
		let lo = top, hi = top, text = best;
		for (let grew = true; grew;) {
			grew = false;
			if (hi + 1 < sentences.length && Buffer.byteLength(span(lo, hi + 1)) + 6 <= budget) { text = span(lo, ++hi); grew = true; }
			if (lo > 0 && Buffer.byteLength(span(lo - 1, hi)) + 6 <= budget) { text = span(--lo, hi); grew = true; }
		}
		return (lo > 0 ? "…" : "") + text + (hi < sentences.length - 1 ? "…" : "");
	}
	const positions = [...query].map((word) => featureOffset(best, word)).filter((index) => index >= 0);
	const offset = positions.length ? Math.min(...positions) : 0;
	// Keep a little preceding context, cutting only at code-point boundaries.
	const reversed = [...best.slice(0, offset)].reverse().join("");
	const prefix = [...clipBytes(reversed, Math.floor((budget - 6) / 3))].reverse().join("");
	const start = offset - prefix.length;
	const lead = start > 0 && budget >= 6 ? "…" : "";
	return lead + clipBytes(best.slice(start), budget - Buffer.byteLength(lead) - 3) + "…";
}
