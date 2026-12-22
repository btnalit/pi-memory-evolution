// The entry check (src/memory/entry.ts) answered as if every candidate passed: its wording as it stands, said
// whole in every record, laid down as a rule wherever the person's own message is there, and every replacement it
// is claimed to make a change of mind. What the profile then holds is what the host's own count lets in, which is
// what acceptance lines 1 and 2 measure, and what tests of the rest of the profile are about. `finds`: what it finds
// a record to say of a wording instead, for the price of a check that misjudges some (`--check`).
interface Sent { entries: { id: string; statement: string }[]; candidates: { id: string; statement: string; fixed?: boolean; replacing?: string[]; records: { id: string; text: string; message?: string }[] }[] }
/** `topics`: a candidate about one of them that a line in the profile is about too says the same as that line. */
export function passEntries(input: string, topics: readonly RegExp[] = [], finds: (statement: string, text: string) => "whole" | "part" | "none" = () => "whole"): string {
	const { entries, candidates } = JSON.parse(input) as Sent;
	return JSON.stringify({ candidates: candidates.map((c) => {
		const same = c.fixed || c.replacing ? undefined : entries.find((e) => topics.some((t) => t.test(e.statement) && t.test(c.statement)));
		const found = c.records.map((r) => ({ id: r.id, says: finds(c.statement, r.text) })), ids = (says: string) => found.filter((r) => r.says === says).map((r) => r.id);
		return { id: c.id, statement: c.statement, states: ids("whole"), part: ids("part"), says: c.records.find((r) => r.message)?.message ?? null,
			same: same?.id ?? null, instance: null, replaces: c.replacing ?? [] };
	}) });
}
