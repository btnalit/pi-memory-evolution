// A stand-in that answers line 4's calls from the scenario itself, so the whole pipeline can be walked and its
// calls counted without a model (`run.ts --stub`). What it answers says nothing about any model: its replies
// carry the model name "stub", and score.ts gives such a run no result.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keyOf, Recorder, type Purpose, type Reply } from "../adapter.ts";
import { passEntries } from "../../eval-profile/passed.ts";
import type { Planned } from "./scenario.ts";

export class StubRecorder extends Recorder {
	readonly #p: Planned;
	constructor(dir: string, p: Planned) { super(dir); this.#p = p; }
	override ask(purpose: Purpose, system: string, input: string): Reply {
		const key = keyOf(system, input), path = join(this.dir, "replies", `${key}.json`);
		if (!existsSync(path)) writeFileSync(path, JSON.stringify({ key, purpose, model: "stub", text: this.#answer(purpose, input) } satisfies Reply));
		return super.ask(purpose, system, input);
	}
	#answer(purpose: Purpose, input: string): string {
		const { topics } = this.#p.persona, lines = topics.flatMap((t, n) => [t.first, ...t.say].filter((x): x is string => !!x).map((text) => ({ n, text })));
		if (purpose === "summary") return `## Goal\nThe task at hand.\n\n## Constraints & Preferences\n${lines.filter((l) => input.includes(l.text)).map((l) => `- ${l.text}`).join("\n") || "- (none)"}`;
		if (purpose === "learning") return '{"memories":[]}';
		if (purpose === "dream") return '{"operations":[]}';
		if (purpose === "entry") return passEntries(input);
		const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
		const patterns = topics.slice(0, 8).map((t) => ({ statement: t.truth, same: sent.habits?.find((h) => h.statement === t.truth)?.id ?? null,
			cites: sent.records.filter((r) => t.match.test(r.content)).map((r) => r.id), assistantSaid: [], replaces: null, lasting: true, category: "process" })).filter((x) => x.cites.length);
		return JSON.stringify({ patterns, single: [] });
	}
}
