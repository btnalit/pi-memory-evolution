// A person-level bootstrap 95% interval of a ratio of sums (design doc rev 92): whole people are drawn again,
// because one person's habits, versions and undos go together. From a fixed seed, so a rerun prints the same.
import { rng } from "./population.ts";

export const round = (x: number) => Math.round(x * 1000) / 1000;
export function interval<P>(people: readonly P[], top: (p: P) => number, bottom: (p: P) => number, draws = 1000): [number, number] | null {
	if (!people.length) return null;
	const r = rng(20261218), values: number[] = [];
	// Read once a person: a draw only adds numbers.
	const tops = people.map(top), bottoms = people.map(bottom);
	for (let d = 0; d < draws; d++) {
		let a = 0, b = 0;
		for (let i = 0; i < people.length; i++) { const p = Math.floor(r() * people.length); a += tops[p]!; b += bottoms[p]!; }
		if (b) values.push(a / b);
	}
	values.sort((x, y) => x - y);
	return values.length ? [round(values[Math.floor(values.length * 0.025)]!), round(values[Math.min(values.length - 1, Math.floor(values.length * 0.975))]!)] : null;
}
