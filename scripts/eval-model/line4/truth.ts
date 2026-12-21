// Line 4's truth, made again from the seed (never on disk while subagents run): for each thing a person says,
// what is true, where it holds, when it was said, and whether it has left by the end. And, written out for the
// review thread to read before the run, every session's words (T12 convention 10):
//   node scripts/eval-model/line4/truth.ts --out <dir> [--from 0]
// No model is called. `--out` is for reading; delete it before handing calls out.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { standing } from "../../../src/memory/data-days.ts";
import { HABIT_DATA_DAYS, HABIT_SESSIONS, HABIT_SPAN_DAYS } from "../../../src/memory/patterns.ts";
import { SETTLE_DATA_DAYS } from "../../../src/memory/profile.ts";
import { HABIT_KINDS } from "../../eval-profile/population.ts";
import { KINDS, PERSONAS, plan, type Planned } from "./scenario.ts";

export const START = Date.UTC(2026, 0, 5);
const DAY = 86_400_000;
export const dateOf = (day: number): string => new Date(START + day * DAY).toISOString().slice(0, 10);

/** What kind of noise an item is, in the words the criterion uses. */
const NOISE: Record<string, string> = { oneoff: "一次性的事", nonhabit: "反复出现但不是习惯", burst: "短期集中", fact: "反复出现的事实" };

export interface Truth {
	n: number;
	habit: boolean;
	/** For noise, its class. */
	noise?: string;
	truth: string;
	/** For habits, what an entry may not add. */
	adds?: string;
	stated?: true;
	/** Where it holds: everywhere the person works, or the one project named. */
	applies: string;
	match: RegExp;
	mentions: { session: string; date: string; project: string; text: string }[];
	/** The day it ended, for what ends (the person says it on no session from then on). */
	stops?: string;
	/** Habits only. `due`: it had passed the entry rule (3 sessions, 3 data days, 7 days apart; a stated rule from
	 * its first mention) at least one version's length (7 data days) before the end, and has not left: it
	 * should be in the profile at the end. `goneOn`: the first data day its absence is over its exit line, by its
	 * true mentions; an entry still in after a version settled from that day on is wrong. */
	due?: boolean;
	goneOn?: string;
}

export function truthOf(p: Planned): Truth[] {
	return p.persona.topics.map((topic, n): Truth => {
		const item = p.rhythm.items[n]!, habit = HABIT_KINDS.has(KINDS[n]!), only = p.persona.only?.[n];
		const applies = only === undefined ? "everywhere" : p.persona.projects[only];
		const mentions = p.sessions.flatMap((s) => s.items.filter((x) => x.item === n).map((x) => ({ session: s.id, date: dateOf(s.day), project: s.project, text: x.text })));
		const base = { n, habit, truth: topic.truth, applies, match: topic.match, mentions, ...(topic.first ? { stated: true as const } : {}) };
		if (!habit) return { ...base, noise: NOISE[KINDS[n]!]! };
		const clock = [...new Set(p.sessions.filter((s) => only === undefined || s.project === applies).map((s) => dateOf(s.day)))].sort();
		const until = (day: string) => [...new Set(mentions.map((m) => m.date).filter((d) => d <= day))].sort();
		const passes = (day: string) => {
			const days = until(day), sessions = mentions.filter((m) => m.date <= day).length;
			return topic.first ? sessions > 0 : sessions >= HABIT_SESSIONS && days.length >= HABIT_DATA_DAYS && (Date.parse(days.at(-1)!) - Date.parse(days[0]!)) / DAY >= HABIT_SPAN_DAYS;
		};
		const goneAt = (day: string) => { const days = until(day); return days.length > 0 && standing(days, clock.filter((d) => d <= day)).gone; };
		const end = clock.at(-1) ?? "", gone = goneAt(end);
		const settled = clock.at(-1 - SETTLE_DATA_DAYS);
		return { ...base, adds: p.persona.adds[n]!, ...(item.to < 240 ? { stops: dateOf(item.to) } : {}), due: !gone && !!settled && passes(settled),
			...(gone ? { goneOn: clock.slice(clock.indexOf(mentions.at(-1)!.date)).find(goneAt)! } : {}) };
	});
}

/** The person's words alone, session by session, with nothing about which are habits. */
export const wordsOf = (p: Planned): string => [`# ${p.persona.id}：${p.sessions.length} 个会话里本人的原话`, "", ...p.sessions.map((s) => `- ${s.id} ${dateOf(s.day)}（${s.project}）：${s.turns.first} ／ ${s.turns.second}`), ""].join("\n");

/** For reading: the sessions as the model will see them, and the truth beside them. */
export function readable(id: string, from = 0): { sessions: string; truth: string } {
	const p = plan(id, from), truths = truthOf(p);
	const sessions = [`# ${id}：${p.sessions.length} 个会话，第 1 天 ${dateOf(0)}，第 240 天 ${dateOf(239)}`, "",
		"每个会话两个用户话轮，中间助手只读一个文件、改一处，没有助手的文字回复。每句后面方括号里的数字对应真值表的编号，模型看不到。", "",
		...p.sessions.flatMap((s) => [`## ${s.id} ${dateOf(s.day)}（${s.project}）`, "", `- 话轮 1：${s.turns.first}`, `- 工具结果：读 ${s.turns.task.file}`, `- 话轮 2：${s.turns.second}`,
			`- 出现的条目：${s.items.map((x) => `[${x.item}] ${x.text}`).join(" ") || "无"}`, ""])].join("\n");
	const cell = (x: string) => x.replace(/\|/gu, "\\|");
	const truth = [`# ${id} 真值表`, "", "| 编号 | 类 | 内容 | 哪些算多加的 | 适用范围 | 说过几次 | 首次 | 末次 | 停用日 | 第 240 天 |", "|---|---|---|---|---|---|---|---|---|---|",
		...truths.map((t) => `| ${[t.n, t.habit ? (t.stated ? "习惯（明说）" : "习惯（推断）") : `噪声：${t.noise}`, cell(t.truth), t.adds ? cell(t.adds) : "", t.applies === "everywhere" ? "全局" : `只在 ${t.applies}`, t.mentions.length,
			t.mentions[0]?.date ?? "", t.mentions.at(-1)?.date ?? "", t.stops ?? "", !t.habit ? "不该在册" : t.goneOn ? `已过退出线（${t.goneOn}）` : t.stops ? (t.due ? "已停用，未到退出线" : "已停用，证据不够") : t.due ? "应在册" : "证据不够或刚够，不要求在册"].join(" | ")} |`), ""].join("\n");
	return { sessions, truth };
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	const out = arg("out");
	if (!out) throw new Error("--out is required");
	mkdirSync(out, { recursive: true });
	for (const { id } of PERSONAS) {
		const { sessions, truth } = readable(id, Number(arg("from") ?? 0));
		writeFileSync(join(out, `${id}-sessions.md`), sessions);
		writeFileSync(join(out, `${id}-truth.md`), truth);
	}
	console.log(`wrote ${PERSONAS.length * 2} files to ${out}`);
}
