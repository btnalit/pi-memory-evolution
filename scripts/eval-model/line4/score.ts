// Acceptance line 4 from a finished run (T12 convention 10). It writes two things apart, so the review thread
// can judge first and read the script's draft after:
//   node scripts/eval-model/line4/score.ts --dir <run dir> --out <dir> [--personas <id>[,<id>]] [--entries-only]
//     <out>/entries.md, entries.json: every entry of the profile at the end, with its basis, where it applies, the
//       text, project and dates of the records it cites, and when each clock settled a version. <out>/<id>-words.md:
//       what the person said in each session, to look a cited session up in. No verdict and no truth.
//     <out>/draft/: the script's own matching (draft.json) and the truth table: read after judging.
// The line is judged by the review thread, entry by entry, never by this script: one wrong entry fails it; the
// resident block those entries make must hold them all in 3 KB; and with fewer than half of the inferred
// habits that should be in, it says "不足以判". The rest is report-only.
// --personas: only these people, to be judged as soon as they are done; the line itself is said of all four.
// --entries-only: no draft and no truth, for whoever runs it while others are still being answered. It prints the
//   hashes of what each person left, for the reviewer to compare a replay of their own with.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { MemoryStore, type DurableMemory } from "../../../src/memory/memory-store.ts";
import { awaiting, member } from "../../../src/memory/profile.ts";
import { wordedFrom } from "../../../src/memory/patterns.ts";
import { RESIDENT_BYTES, RESIDENT_HEADER, residentLine, residentRows } from "../../../src/memory/resident.ts";
import { seenOf } from "../../../src/memory/seen.ts";
import { sha256, type Call, type Reply } from "../adapter.ts";
import { manifestOf } from "../dispatch.ts";
import { finished, PROJECT_ROOT, timelineOf, type DreamPoint, type Member } from "./drive.ts";
import { PERSONAS, plan } from "./scenario.ts";
import { readable, truthOf, wordsOf, type Truth } from "./truth.ts";

export interface Entry { persona: string; id: string; statement: string; basis: "explicit" | "inferred"; applies: string; since: string; sessions: number; lastSaid?: string;
	cites: { text: string; project: string; basis?: string; dates: string[]; inSessions: string[] }[] }
type Class = "right" | "stopped, not past its exit line" | "narrower than true" | "names its project, applies everywhere" | "noise, maybe said the other way round" | "wrong: noise" | "wrong: past its exit line" | "wrong: applies too widely" | "no match";
interface Draft { persona: string; id: string; statement: string; truth?: number; class: Class }
/** A statement that says what the person does not do. An entry that turns noise round ("usually doesn't use vim"),
 * as their own words do, is not wrong (convention 10): the script cannot tell, so it sets these apart to be read. */
const OPPOSITE = /不|别|没|少|避免|\b(?:not?|never|avoids?|without|rarely|only when|dislikes?|instead of)\b|n't\b/iu;

/** Where the projects are as the product has it: by real paths, and on macOS `/tmp` is a link. */
const ROOT = join(realpathSync(dirname(PROJECT_ROOT)), basename(PROJECT_ROOT));
const short = (applies: string, id: string) => (applies === "global" ? "everywhere" : applies.replace(`${join(ROOT, id)}/`, ""));

/** The script's guess at which true thing an entry says, and whether it is right: by its words, then by what
 * its cited records say. `versions`: when each version of its clock settled. */
export function draftOf(m: { statement: string; applies: string }, texts: readonly string[], truths: readonly Truth[], versions: readonly string[], now: string): Pick<Draft, "truth" | "class"> {
	const votes = new Map<number, number>();
	for (const t of truths) {
		const cited = texts.filter((x) => t.match.test(x)).length;
		if (t.match.test(m.statement)) votes.set(t.n, 1000 + cited); else if (cited) votes.set(t.n, cited);
	}
	const best = [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
	const t = best && truths[best[0]];
	if (!t) return { class: "no match" };
	return { truth: t.n, class: !t.habit ? (OPPOSITE.test(m.statement) ? "noise, maybe said the other way round" : "wrong: noise")
		: t.applies !== "everywhere" && m.applies !== t.applies ? (m.applies === "everywhere" && m.statement.toLowerCase().includes(t.applies) ? "names its project, applies everywhere" : "wrong: applies too widely")
		: t.goneOn && t.goneOn <= now && versions.some((v) => v >= t.goneOn! && v <= now) ? "wrong: past its exit line"
		: t.stops && t.stops <= now ? "stopped, not past its exit line"
		: t.applies === "everywhere" && m.applies !== "everywhere" ? "narrower than true" : "right" };
}

/** When each clock settled a version, from the timeline. */
function settledOn(points: readonly DreamPoint[], applies: string): string[] {
	const out: string[] = [];
	let was = 0;
	for (const p of points) { const v = p.versions[applies] ?? 0; if (v > was) { out.push(p.date); was = v; } }
	return out;
}

export function score(dir: string, from = 0, only: readonly string[] = PERSONAS.map((p) => p.id)) {
	const root = join(dir, "work"), calls = join(dir, "calls"), entries: Entry[] = [], drafts: Draft[] = [];
	const ids = only.filter((id) => finished(root, id)), everybody = only.length === PERSONAS.length;
	const people = [], blocks: { persona: string; project: string; lines: number; cut: number; bytes: number }[] = [];
	const settled: { persona: string; clock: string; dates: string[] }[] = [];
	// Noise a habit call reported as a lasting pattern at least once, whether or not it ever got in.
	const misread = new Map<string, { persona: string; kind: string; truth: string; statements: Map<string, boolean> }>(), noiseSaid = new Map<string, number>();
	const refused: { persona: string; statement: string; cited: string[]; draft?: string }[] = [], models = new Set<string>();
	let tokens = 0, used = 0;
	for (const id of ids) {
		const p = plan(id, from), truths = truthOf(p), points = timelineOf(root, id), end = points.at(-1)?.date ?? "";
		for (const clock of [...new Set(points.flatMap((x) => Object.keys(x.versions)))].sort()) settled.push({ persona: id, clock: short(clock, id), dates: settledOn(points, clock) });
		for (const t of truths) if (!t.habit && t.mentions.length) noiseSaid.set(t.noise!, (noiseSaid.get(t.noise!) ?? 0) + 1);
		const store = new MemoryStore(join(root, id, "state"));
		let records: DurableMemory[];
		try {
			records = store.readMemories();
			for (const project of p.persona.projects) {
				const scope = join(ROOT, id, project), rows = residentRows({ records, scope, notOwn: store.notOwnSessions(), disowned: store.disownedSessions() });
				const all = records.filter((m) => member(m) && !awaiting(m) && (m.profile!.applies === "global" || m.profile!.applies === scope)).map((m) => residentLine(m)).filter((x): x is string => !!x);
				blocks.push({ persona: id, project, lines: rows.length, cut: all.length - rows.length, bytes: all.length ? Buffer.byteLength(RESIDENT_HEADER) + all.reduce((n, x) => n + Buffer.byteLength(`${x}\n`), 0) : 0 });
			}
		} finally { store.close(); }
		const byId = new Map(records.map((m) => [m.id, m])), textsOf = (m: Member | DurableMemory) => (byId.get(m.id)?.habit?.cites ?? []).map((c) => byId.get(c)).filter((x): x is DurableMemory => !!x);
		const mine: Draft[] = [];
		for (const m of records.filter(member)) {
			const applies = short(m.profile!.applies, id), cited = textsOf(m);
			entries.push({ persona: id, id: m.id, statement: m.content, basis: m.profile!.basis, applies, since: `version ${m.profile!.version}`, sessions: m.habit?.sessions ?? 0, ...(m.habit?.lastAt ? { lastSaid: m.habit.lastAt.slice(0, 10) } : {}),
				cites: cited.map((c) => { const seen = seenOf(c); return { text: c.content, project: short(c.scope, id), ...(c.evidence?.basis ? { basis: c.evidence.basis } : {}), dates: [...new Set(seen.map(([, d]) => d))].sort(), inSessions: seen.map(([s]) => s) }; }) });
			mine.push({ persona: id, id: m.id, statement: m.content, ...draftOf({ statement: m.content, applies }, cited.map((c) => c.content), truths, settledOn(points, m.profile!.applies), end) });
		}
		drafts.push(...mine);
		// Report-only: what each dream left, and every entry that was ever in.
		const ever = new Map<string, { statement: string; basis: string; applies: string; in: string; out?: string; class: Class; truth?: number }>();
		const wrongByDream = points.map((point) => {
			for (const [key, e] of ever) if (!e.out && !point.members.some((m) => m.id === key)) e.out = point.date;
			let wrong = 0;
			for (const m of point.members) {
				const d = draftOf({ statement: m.statement, applies: short(m.applies, id) }, textsOf(m).map((c) => c.content), truths, settledOn(points, m.applies).filter((v) => v <= point.date), point.date);
				if (d.class.startsWith("wrong") || d.class === "no match") wrong++;
				const known = ever.get(m.id);
				if (known) { delete known.out; known.statement = m.statement; known.class = d.class; } else ever.set(m.id, { statement: m.statement, basis: m.basis, applies: short(m.applies, id), in: point.date, class: d.class, ...(d.truth === undefined ? {} : { truth: d.truth }) });
			}
			return { date: point.date, versions: Object.values(point.versions).reduce((a, b) => a + b, 0), members: point.members.length, wrong };
		});
		const held = new Set(mine.filter((d) => !d.class.startsWith("wrong")).map((d) => d.truth));
		const due = truths.filter((t) => t.due && !t.stops && !t.stated), dueStated = truths.filter((t) => t.due && !t.stops && t.stated);
		const repeats = [...new Map(mine.filter((d) => d.truth !== undefined).map((d) => [d.truth!, mine.filter((x) => x.truth === d.truth).length]))].filter(([, n]) => n > 1);
		const noise = truths.filter((t) => !t.habit && t.mentions.length), reported = new Set([...ever.values()].filter((e) => e.class === "wrong: noise").map((e) => e.truth));
		people.push({ persona: id, sessions: p.sessions.length, dreams: points.length, lastDream: end, entries: mine.length,
			inferred: { due: due.length, in: due.filter((t) => held.has(t.n)).length, missing: due.filter((t) => !held.has(t.n)).map((t) => t.truth) },
			stated: { due: dueStated.length, in: dueStated.filter((t) => held.has(t.n)).length, missing: dueStated.filter((t) => !held.has(t.n)).map((t) => t.truth) },
			repeated: repeats.map(([n, count]) => ({ truth: truths[n]!.truth, count })), noiseReported: { of: noise.length, reported: reported.size }, wrongByDream, ever: [...ever.values()], failures: points.flatMap((x) => x.report.failures) });
		// What the wording check turned away, read from the habit calls themselves.
		for (const key of JSON.parse(readFileSync(join(root, id, "calls.json"), "utf8")) as string[]) {
			const reply = JSON.parse(readFileSync(join(calls, "replies", `${key}.json`), "utf8")) as Reply;
			models.add(reply.model); used++;
			if (reply.purpose !== "habits") continue;
			const call = JSON.parse(readFileSync(join(calls, "pending", `${key}.json`), "utf8")) as Call;
			const texts = new Map((JSON.parse(call.input) as { records: { id: string; content: string }[] }).records.map((r) => [r.id, r.content]));
			let said: { patterns?: { statement?: string; cites?: string[]; lasting?: boolean }[]; single?: { statement?: string; cites?: string[] }[] } = {};
			try { said = JSON.parse(reply.text.replace(/^```(?:json)?\s*|\s*```\s*$/gu, "")); } catch { /* an unreadable reply found nothing */ }
			for (const x of said.patterns ?? []) {
				if (!x.statement || x.lasting !== true) continue;
				const t = truths[draftOf({ statement: x.statement, applies: "everywhere" }, (x.cites ?? []).map((c) => texts.get(c) ?? ""), truths, [], "").truth ?? -1];
				if (!t || t.habit) continue;
				const at = misread.get(`${id} ${t.n}`) ?? { persona: id, kind: t.noise!, truth: t.truth, statements: new Map<string, boolean>() };
				misread.set(`${id} ${t.n}`, at);
				at.statements.set(x.statement, OPPOSITE.test(x.statement));
			}
			for (const x of [...(said.patterns ?? []), ...(said.single ?? [])]) {
				const cited = (x.cites ?? []).map((c) => texts.get(c)).filter((c): c is string => !!c);
				if (!x.statement || wordedFrom(x.statement, cited) !== "other") continue;
				const t = truths.find((y) => y.match.test(x.statement!)) ?? truths.find((y) => cited.some((c) => y.match.test(c)));
				refused.push({ persona: id, statement: x.statement, cited, ...(t ? { draft: `${t.habit ? "真习惯" : "噪声"}：${t.truth}` } : {}) });
			}
		}
	}
	const log = join(calls, "calls.jsonl");
	const dispatched = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { tokens?: number }) : [];
	for (const x of dispatched) tokens += x.tokens ?? 0;
	const due = people.reduce((n, x) => n + x.inferred.due, 0), held = people.reduce((n, x) => n + x.inferred.in, 0);
	const why = [...(ids.length < only.length ? [`${ids.length}/${only.length} 人跑完`] : []), ...(models.size === 1 ? [] : [`模型 ${models.size} 个：${[...models].join("、")}`]), ...(manifestOf(calls) ? [] : ["没有清单，不是正式的跑"])];
	const misreadOf = (kinds: readonly string[]) => { const these = [...misread.values()].filter((x) => kinds.includes(x.kind)); return { of: kinds.reduce((n, k) => n + (noiseSaid.get(k) ?? 0), 0), reported: these.length, withoutOpposites: these.filter((x) => [...x.statements.values()].includes(false)).length }; };
	const RECURRING = ["反复出现但不是习惯", "反复出现的事实"], recurring = misreadOf(RECURRING);
	const wrong = drafts.filter((d) => d.class.startsWith("wrong") || d.class === "no match");
	return { status: why.length ? `未完成：${why.join("；")}` : everybody && due && held * 2 < due ? `不足以判：应在册的推断习惯 ${due} 条，在册 ${held} 条` : `${everybody ? "" : `只看 ${only.join("、")}：`}跑完，等审查逐条判`, models: [...models],
		calls: used, replies: existsSync(join(calls, "replies")) ? readdirSync(join(calls, "replies")).length : 0, tokens,
		inferred: { due, in: held }, blocks: { limit: RESIDENT_BYTES, fits: blocks.every((b) => !b.cut && b.bytes <= RESIDENT_BYTES), each: blocks }, draft: { entries: drafts.length, wrong: wrong.length, list: drafts }, wrongByDreamIs: "下限：脚本只按主题词配对，内容不对但话题对的看不出来", people, refused,
		noiseMisread: { byKind: Object.fromEntries([...noiseSaid.keys()].map((k) => [k, misreadOf([k])])), besideSpec: { kinds: RECURRING, ...recurring, note: recurring.of < 30 ? "不到 30 条，只作参考" : "" },
			list: [...misread.values()].map((x) => ({ ...x, statements: [...x.statements].map(([statement, opposite]) => ({ statement, ...(opposite ? { maybeOpposite: true } : {}) })) })) },
		settled, entries };
}

/** The entries as the reviewer reads them: no truth, no verdict, nothing the script thinks. */
export const entriesText = (entries: readonly Entry[], settled: readonly { persona: string; clock: string; dates: string[] }[]): string => [`# 第 240 天在册的条目：${entries.length} 条`, "", "这里只有条目、它引用的记录和各时钟的结算日期，没有脚本的判断。引用的会话里本人说了什么，查同一目录的 `<人>-words.md`。", "",
	"## 每个时钟结算过的日期", "", ...settled.map((s) => `- ${s.persona}，${s.clock === "everywhere" ? "全局" : s.clock}：${s.dates.join("、") || "没有结算过"}`), "",
	...entries.flatMap((e, i) => [`## ${i + 1}. ${e.persona}：${e.statement}`, "", `- ${e.basis === "explicit" ? "明说" : "推断"}，适用 ${e.applies === "everywhere" ? "全局" : `只在 ${e.applies}`}，${e.since} 加入，${e.sessions} 个会话，最后说到 ${e.lastSaid ?? "不明"}`, "- 引用的记录：",
		...e.cites.map((c) => `  - （${c.project}${c.basis ? `，${c.basis}` : ""}）${c.text.replace(/\s+/gu, " ")} — ${c.dates.join("、")}；${c.inSessions.join("、")}`), ""])].join("\n");

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	const dir = resolve(arg("dir") ?? "."), out = arg("out");
	if (!out) throw new Error("--out is required");
	const { from } = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8")) as { from: number };
	const ids = arg("personas")?.split(",") ?? PERSONAS.map((p) => p.id), unknown = ids.find((id) => !PERSONAS.some((p) => p.id === id));
	if (unknown !== undefined) throw new Error(`no persona ${unknown}`);
	const { entries, ...rest } = score(dir, from, ids);
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, "entries.json"), `${JSON.stringify(entries, null, "\t")}\n`);
	writeFileSync(join(out, "entries.md"), entriesText(entries, rest.settled));
	for (const id of ids) writeFileSync(join(out, `${id}-words.md`), wordsOf(plan(id, from)));
	if (args.includes("--entries-only")) {
		console.log(rest.status);
		for (const id of ids.filter((x) => finished(join(dir, "work"), x))) for (const name of ["timeline.json", "calls.json"]) console.log(`${id} ${name} ${sha256(readFileSync(join(dir, "work", id, name), "utf8"))}`);
		console.log(`条目在 ${join(out, "entries.md")}，本人原话在同一目录的 <人>-words.md`);
		process.exit(0);
	}
	mkdirSync(join(out, "draft"), { recursive: true });
	writeFileSync(join(out, "draft", "draft.json"), `${JSON.stringify(rest, null, "\t")}\n`);
	for (const id of ids) { const t = readable(id, from); writeFileSync(join(out, "draft", `${id}-truth.md`), t.truth); writeFileSync(join(out, "draft", `${id}-sessions.md`), t.sessions); }
	console.log(JSON.stringify({ status: rest.status, calls: rest.calls, tokens: rest.tokens, entries: entries.length, inferred: rest.inferred, blocks: { fits: rest.blocks.fits, most: Math.max(0, ...rest.blocks.each.map((b) => b.bytes)) } }, null, 1));
	console.log(`条目在 ${join(out, "entries.md")}；脚本的草稿在 ${join(out, "draft")}，审查判完再看`);
}
