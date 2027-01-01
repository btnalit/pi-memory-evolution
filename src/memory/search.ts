import { redact } from "./privacy.ts";
import { MAX_SEARCH_TERMS, MAX_SEARCH_TERMS_BYTES, MAX_SEARCH_TERM_CHARS, MIN_SEARCH_TERM_CHARS } from './limits.ts';

// Small, explicit bilingual bootstrap for existing records, not a general translator.
// New model-derived searchTerms extend recall beyond this vocabulary without model calls
// on the recall path. Synonyms form ONE feature, not several independent votes.
const CONCEPTS: [string, RegExp][] = [
	["memory", /记忆|\bmemor(?:y|ies)\b/giu],
	["session", /会话|\bsessions?\b/giu],
	["project", /项目|\bprojects?\b/giu],
	["directory", /目录|文件夹|\b(?:director(?:y|ies)|folders?|cwd)\b/giu],
	["cross-context", /跨会话|跨项目|跨目录|限定|限制|不限于?|\b(?:across|regardless|restrict(?:ed|ion|ions)?|limit(?:ed|ation|ations)?|cross-session|cross-project|cross-directory)\b/giu],
	["recall", /召回|检索|\b(?:recall|retrieval|retrieve|search)\b/giu],
	["injection", /注入|\binject(?:ion|ed|ing)?\b/giu],
	["preference", /偏好|\bprefer(?:ence|ences|red)?\b/giu],
	["model", /模型|\bmodels?\b/giu],
	["auth", /认证|鉴权|\b(?:auth|authentication|authorization)\b/giu],
	["reuse", /复用|重用|\breus(?:e|ed|ing)\b/giu],
	["database", /数据库|\bdatabases?\b/giu],
	["port", /端口(?:号(?![码段池表]))?|\bports?\b/giu],
	["network", /网络|\bnetwork(?:s|ing)?\b/giu],
	["bluetooth", /蓝牙|\bbluetooth\b/giu],
	["audio", /音响|音频|\b(?:audio|speakers?)\b/giu],
	["review", /审查|审阅|\breview(?:ed|ing)?\b/giu],
	["commit", /提交|\bcommit(?:s|ted|ting)?\b/giu],
	["push", /推送|\bpush(?:ed|ing)?\b/giu],
	["progress", /进度|进展|\bprogress\b/giu],
	["pending", /尚未|仍在|待完成|未完成|\b(?:pending|not yet|in progress)\b/giu],
	["done", /已完成|完成了|\b(?:completed|finished|done)\b/giu],
	["test", /测试|\btests?(?:ing|ed)?\b/giu],
	["verification", /验证|校验|\b(?:verify|verified|verification|validation|validate)\b/giu],
	// General conversational attributes, including short CJK words ICU may split.
	["timeout", /超时|\btime[ -]?outs?\b/giu],
	["version", /版本|\bversions?\b/giu],
	["release", /发布|发版|\breleas(?:e|es|ed|ing)\b|\bpublish(?:es|ed|ing)?\b/giu],
	["price", /价格|价钱|\b(?:prices?|pricing|costs?)\b/giu],
	["status", /状态|\bstatus\b/giu],
	["path", /路径|\bpaths?\b/giu],
	["output", /输出|\boutputs?\b/giu],
	["input", /输入|\binputs?\b/giu],
	["installation", /安装|\binstall(?:ation|ed|ing)?\b/giu],
	["connection", /连接|\bconnect(?:ion|ions|ed|ing)?\b/giu],
	["performance", /性能|\bperformance\b/giu],
];
/** Words that cannot tell two subjects apart, left out of `features`. */
export const STOP = new Set(`的 了 是 在 有 没有 现在 目前 当前 这个 那个 这些 那些 什么 哪些 哪个 为什么 怎样 如何 怎么 是否 可以 需要 问题 看看 一下 我们 你们 然后 但是 以及 关于 帮我 谢谢 应该 还是 继续 之前 上次 修复 修改 检查 处理 记住
 the and for with continue resume previous this that these those it its they them their we our you your i me my a an of to in on at is are was were be been do does did has have had no not without now current currently what which who how why can could should would please help check look see any there here also just again about other anything something else one problem problems issue issues wrong broken use used using work home src tmp user users fix change changes need remember discuss show describe explain tell where`.split(/\s+/u));
const WORDS = new Intl.Segmenter("zh", { granularity: "word" });
// Paths and filenames are an exact-literal channel. Their components must not turn a
// repository named pi-memory-evolution into evidence about the meaning of "memory".
const CJK_SCRIPTS = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Bopomofo}";
/** A CJK character of a name. Brackets are part of one ("/资料/【终稿】合同.docx"), but no name begins with one that closes
 * (「/srv/a/」), and a mark between two of them ("/srv/a/、/srv/b/。") belongs to neither. */
const CJK_NAME = `(?![、。]|(?<=/)[〉》」』】〕])[${CJK_SCRIPTS}]`;
/** One step along a rooted path. */
const STEP = `[^\\s\`"'<>，。！？,;!?${CJK_SCRIPTS}]|(?<=/)(?:${CJK_NAME})+|(?:${CJK_NAME})+(?=/|\\.[A-Za-z])`;
/** Paths, file names and hyphenated identifiers. A CJK run is part of a path when it is a whole
 * segment or a "/" or an extension follows it; glued to the end of an ASCII name it is the prose
 * after the path ("~/.pi/config.json里，已更新"). A relative path may have CJK folders after an
 * ASCII first one ("docs/设计/readme.md"). Two stars right after a name close bold type and end the
 * path; right after a "/" they are a glob's, unless bold type opened right before the path. */
export const LITERALS = new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:~?\/|\.\.?\/)(?:(?<=(?<![/\x60])\*\*(?:~|\.\.?)?\/)(?:(?!(?<=[^/*])\*\*|\*\*(?!\/))(?:${STEP}))+|(?:(?!(?<=[^/*])\*\*)(?:${STEP}))+)|(?<![\w./-])(?:[\w.-]+\/(?:(?:[\w-]*[${CJK_SCRIPTS}]+[\w.-]*|[\w.-]+)\/)*)?[\w-]+\.(?:[cm]?[jt]sx?|json|md|sqlite|toml|ya?ml|sh|py|go|rs)\b|(?<![a-z0-9-])[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}`, "giu");
/** A `file:line:col` or `file:line` reference, as compilers, linters and stack frames print paths,
 * with the frame's closing parenthesis. Not part of the resource's identity. */
export const LINE_REFERENCE = /(?::\d+){1,2}\)?$/u;
/** A name written in mixed case, to its end: `WireGuard`, `iPhone`, `PostgreSQL16`. */
export const MIXED_CASE = /(?<![A-Za-z0-9_])[A-Za-z0-9_]*[a-z][A-Z][A-Za-z0-9_]*/gu;
const KEBAB = /^[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)+$/u;
/** A path without what only stands behind it: sentence marks, a closing bracket or quote it does not open itself, and the
 * "/" of a directory. Inside a name they stay: "合同（初稿）.docx" and "合同（终稿）.docx" are two files. */
export function withoutTail(path: string): string {
	const round = path.indexOf("（"), quote = path.indexOf("“");
	let end = path.length;
	const opened = (at: number) => at >= 0 && at < end;
	const behind = (mark: string) => ".:)/：；（“".includes(mark) || (mark === "）" && !opened(round)) || (mark === "”" && !opened(quote));
	while (end > 0 && behind(path[end - 1]!)) end--;
	const name = path.slice(0, end);
	return /[^/.~]/u.test(name) ? name : path.replace(/[.:)]+$/u, "");
}
/** The features one raw literal match contributes: the exact resource and, separately, its
 * basename. One definition, so the query side can tell which features a given match produced. */
export function literalFeatures(literal: string): [string, string] {
	// Literal resource identity is case-sensitive, unlike prose. A line reference is what surrounds
	// a path, never part of it.
	let clean = withoutTail(literal.replace(LINE_REFERENCE, ''));
	// A hyphenated name (`pi-claude-supervisor`, `Hermes-Memory-OS`) is one identity in any case, as
	// people type it; a path or filename keeps its case, since filesystems may not fold it.
	if (KEBAB.test(clean)) clean = clean.toLowerCase();
	return [`literal:${clean}`, `literal:${clean.split("/").at(-1)}`];
}

/** Query-language cleanup must never rewrite literal paths/filenames. */
export function transformProse(text: string, transform: (prose: string) => string): string {
	let result = "", start = 0;
	for (const match of text.matchAll(LITERALS)) {
		result += transform(text.slice(start, match.index)) + match[0];
		start = match.index + match[0].length;
	}
	return result + transform(text.slice(start));
}

/** English plural folding for recall: `invoices` and `invoice`, `backups` and `backup`, `policies` and
 * `policy` meet on one key. Plurals only: folding tenses too (`decided` and `decide`) let the verbs a
 * question is framed with ("what did we decide on …") match unrelated decisions, and on a real store it
 * more than doubled the records injected for nothing. Words under four letters and -ss/-us/-is are kept. */
// Plural-looking words whose singular is a different everyday word: folding `news` into `new` matched
// "news?" to every record that mentions something new.
const UNFOLDED = new Set(['news', 'means', 'goods']);
export function foldPlural(word: string): string {
	if (!/^[a-z]{4,}$/u.test(word) || /(?:ss|us|is)$/u.test(word) || UNFOLDED.has(word)) return word;
	if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
	return word.endsWith('s') ? word.slice(0, -1) : word;
}

/** `recall` is a recall-only option (retriever.ts and its query side), with two effects. The word
 * segmenter often falls back to single characters for Chinese it has no dictionary entry for (人名,
 * product names, 黑话), and a lone character is too weak to match on, so the record and the prompt that
 * names it share no feature at all: adjacent pairs inside such a run of single Han characters restore
 * the match. English plurals are folded (foldPlural), so "what are the invoice terms" meets a record that
 * says "Invoices go out …". It is off by default because every other caller (containment, versions,
 * dream contracts, progress targets) compares feature SETS by size, and extra pairs would move their
 * thresholds.
 *
 * A name in mixed case (`WireGuard`, `getUserName`) is split where the case changes, so it shares no
 * word with `wireguard`, while MySQL and PostgreSQL come out as the same `sql`. The retriever asks for
 * the name itself: `whole` gives it instead of its pieces, `both` gives it beside them, and without the
 * number at its end too (`PostgreSQL16`). */
export function features(text: string, includeSingle = false, recall: boolean | 'whole' | 'both' = false): Set<string> {
	const { result, prose } = subjects(text);
	const rest = recall === 'whole' || recall === 'both' ? prose.replace(MIXED_CASE, (name) => {
		for (const word of wholeNames(name, recall === 'both')) result.add(word);
		return recall === 'whole' ? " " : name;
	}) : prose;
	eachWord(takenApart(rest).toLowerCase(), includeSingle, !!recall, (word) => result.add(word));
	return result;
}
/** What records say, taken apart: while one summary is filed and learned from, each record is held against it several times. */
const taken = new Map<string, ReadonlySet<string>>(), MAX_TAKEN = 4_096;
/** `features` of what a record says, kept for the next time. Not for a text that comes by once. */
export function featuresOf(text: string): ReadonlySet<string> {
	const known = taken.get(text);
	if (known) return known;
	if (taken.size >= MAX_TAKEN) taken.clear();
	const words = features(text);
	taken.set(text, words);
	return words;
}
/** What was erased does not stay behind in memory either. */
export const forgetFeatures = (): void => taken.clear();

/** What recall reads in a stored record, from one pass over its text. Cutting the words is most of the first
 * question after a start, and a record that states a name in mixed case needs three answers of `features`:
 * - `words`, as with `both`;
 * - `outside`, as with `whole`: a word that is not in it is only a piece of a name;
 * - `said`, how many there are with `true`: a name does not count again beside its pieces. */
export function recordFeatures(text: string): { words: ReadonlySet<string>; outside: ReadonlySet<string>; said: number } {
	const { result: words, prose } = subjects(text);
	const outside = new Set(words), said = new Set(words), names: [number, number][] = [];
	let apart = "", start = 0;
	for (const { 0: name, index } of prose.matchAll(MIXED_CASE)) {
		apart += prose.slice(start, index);
		const from = apart.length;
		apart += takenApart(name);
		names.push([from, apart.length]);
		start = index + name.length;
		for (const word of wholeNames(name, true)) words.add(word);
		for (const word of wholeNames(name, false)) outside.add(word);
	}
	const lower = (apart + prose.slice(start)).toLowerCase();
	if (!names.length) {
		eachWord(lower, false, true, (word) => words.add(word));
		return { words, outside: words, said: words.size };
	}
	// A word that runs over the edge of a name ("iPhone's") would be another one without it: read again then.
	let at = 0, over = lower.length !== apart.length + prose.length - start;
	eachWord(lower, false, true, (word, from, to) => {
		words.add(word);
		said.add(word);
		while (at < names.length && names[at]![1] <= from) at++;
		const name = names[at];
		if (!name || to <= name[0]) outside.add(word);
		else if (from < name[0] || to > name[1]) over = true;
	});
	return { words, outside: over ? features(text, false, 'whole') : outside, said: said.size };
}

/** The literals and concepts a text states, as features, and the prose without them. */
function subjects(text: string): { result: Set<string>; prose: string } {
	const result = new Set<string>();
	const prose = redact(text).replace(/\[REDACTED[^\]\n]*\]/gu, " ").replace(LITERALS, (literal) => {
		for (const feature of literalFeatures(literal)) result.add(feature);
		return " ";
	});
	// Detect all concepts on the original prose so overlapping phrases such as
	// 跨会话 contribute session + cross-context, but not duplicated English synonyms.
	const masked = prose.split("");
	for (const [name, pattern] of CONCEPTS) {
		pattern.lastIndex = 0;
		for (const match of prose.matchAll(pattern)) {
			result.add(`concept:${name}`);
			for (let i = match.index; i < match.index + match[0].length; i++) masked[i] = " ";
		}
	}
	return { result, prose: masked.join("") };
}

/** A name in mixed case as one word, and without the number at its end. */
function wholeNames(name: string, unnumbered: boolean): string[] {
	const whole = name.toLowerCase();
	return (unnumbered ? [whole, whole.replace(/(?<!\d)\d+$/u, "")] : [whole]).filter((word) => !STOP.has(word)).map(foldPlural);
}
const takenApart = (prose: string): string => prose.replace(/([a-z])([A-Z])/gu, "$1 $2");

/** The words of lower-case prose that count as features, each with where it stands. */
function eachWord(prose: string, includeSingle: boolean, recall: boolean, found: (word: string, from: number, to: number) => void): void {
	// A run of single Han characters, broken by anything else, including a single-character stop
	// word such as 的 or 是, so a pair never spans a particle.
	let run: Intl.SegmentData[] = [];
	const flush = () => {
		if (recall) for (let i = 0; i + 1 < run.length; i++) {
			const one = run[i]!, next = run[i + 1]!, pair = one.segment + next.segment;
			if (!STOP.has(pair)) found(pair, one.index, next.index + next.segment.length);
		}
		run = [];
	};
	for (const word of WORDS.segment(prose)) {
		if (word.isWordLike && /^\p{Script=Han}$/u.test(word.segment) && !STOP.has(word.segment)) run.push(word); else flush();
		if (!word.isWordLike || (!includeSingle && word.segment.length < 2) || STOP.has(word.segment)) continue;
		// A plural whose singular is a stop word stays as written: `checks` (CI checks) is a subject,
		// `check` is how a request starts, and folding one into the other made it neither.
		const folded = recall ? foldPlural(word.segment) : word.segment;
		found(STOP.has(folded) ? word.segment : folded, word.index, word.index + word.segment.length);
	}
	flush();
}

/** Share of `memory`'s vocabulary that `source` mentions. Asymmetric on purpose: the question is
 * "does this source talk about that record", never "are these two texts the same size". */
export function containment(source: ReadonlySet<string>, memory: ReadonlySet<string>): number {
	if (!memory.size) return 0;
	let shared = 0;
	for (const feature of memory) if (source.has(feature)) shared++;
	return shared / memory.size;
}

/** How much a source talks about one record, counting the aliases stored to widen its recall.
 * Content and aliases are scored separately and the better one wins, rather than unioned: a
 * union would enlarge the denominator and let a record with many aliases fall below the bar it
 * used to clear. Aliases may only bring a record into consideration, never push one out.
 *
 * A source that names a record by two of its aliases, each one whole, talks about it, whatever
 * share of the rest it covers. Aliases are written in English AND Chinese, so a source in one
 * language can cover at most about half of the joined set: on a real store, a Chinese correction
 * that named an English record by its aliases still fell short of the bar. One alias alone is
 * not enough; an everyday alias would then carry unrelated records into the candidates. Nor is a
 * pair that says one thing twice: `database` and `数据库` are one concept feature, so an alias
 * counts only when it adds a feature the aliases named before it did not cover.
 *
 * `wordsOf`: a `features` that keeps what it read, where many sources are held against the same records. */
export function mentions(source: ReadonlySet<string>, content: string, searchTerms?: readonly string[], wordsOf: (text: string) => ReadonlySet<string> = features): number {
	if (searchTerms && namedBy(source, searchTerms, wordsOf) >= 2) return 1;
	return Math.max(containment(source, wordsOf(content)),
		searchTerms?.length ? containment(source, wordsOf(searchTerms.join(" "))) : 0);
}
/** How many aliases appear in the source whole (every feature of the alias, not a share of them),
 * each adding a feature the ones before it did not cover. Counting stops at the two that matter. */
export function namedBy(source: ReadonlySet<string>, searchTerms: readonly string[], wordsOf: (text: string) => ReadonlySet<string> = features): number {
	const covered = new Set<string>();
	let named = 0;
	for (const term of searchTerms) {
		const words = [...wordsOf(term)];
		if (!specific(words) || !words.every((word) => source.has(word))) continue;
		const adds = words.some((word) => !covered.has(word));
		for (const word of words) covered.add(word);
		if (adds && ++named === 2) break;
	}
	return named;
}

/** Whether an alias says enough to name one record. Two words do, and so does one word that is
 * an identifier, a concept, holds a digit or is long enough to be particular: four Latin letters, or
 * two Han characters, which carry about as much. One short Latin word does not: on a real store, `PR`
 * with `合并` (merged) named two different pull requests' records at once. Asking three Han characters
 * of a lone Chinese word lost two real targets and three records stating the same stale fact to spare
 * two unrelated ones, and treating a lone concept as everyday lost a target per language, so neither does. */
export function specific(words: readonly string[]): boolean {
	if (words.length !== 1) return words.length > 1;
	const [word] = words;
	if (word.startsWith("literal:") || word.startsWith("concept:") || /\p{N}/u.test(word)) return true;
	return /\p{Script=Han}/u.test(word) ? [...word].length >= 2 : word.length >= 4;
}

export function featureOffset(text: string, feature: string): number {
	// Preserve offsets while applying the same literal/prose boundary as indexing.
	const prose = feature.startsWith("literal:") ? text : text.replace(LITERALS, (literal) => " ".repeat(literal.length));
	if (feature.startsWith("concept:")) {
		const pattern = CONCEPTS.find(([name]) => `concept:${name}` === feature)?.[1];
		if (!pattern) return -1;
		pattern.lastIndex = 0;
		return pattern.exec(prose)?.index ?? -1;
	}
	return feature.startsWith('literal:') ? text.indexOf(feature.slice(8)) : prose.toLowerCase().indexOf(feature);
}

export function validSearchTerms(value: unknown): value is string[] | undefined {
	return value === undefined || (Array.isArray(value) && value.length <= MAX_SEARCH_TERMS && value.every((term) =>
		typeof term === "string" && term.trim() === term && term.length >= MIN_SEARCH_TERM_CHARS && term.length <= MAX_SEARCH_TERM_CHARS
		&& !term.includes("[REDACTED") && redact(term) === term && !/[\r\n]/u.test(term))
		&& Buffer.byteLength(JSON.stringify(value)) <= MAX_SEARCH_TERMS_BYTES);
}
