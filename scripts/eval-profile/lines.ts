// Acceptance lines 1 and 2, as the spec sets them (docs/phase3-profile/phase3-profile-spec.md, section 6): the one
// place the thresholds are written down here, for both tables.
export type Line = [">=" | "<=", number];
type Bands = Record<string, number>;
const TRAIN_RECALL: Bands = { sparse: 0.85, normal: 0.87, heavy: 0.92 }, HELDOUT_RECALL: Bands = { sparse: 0.75, normal: 0.85, heavy: 0.9 };

/** Line 1, by the measure's name in `summary` (metrics.ts). */
export const LINE1: Record<string, (group: string, band: string) => Line | undefined> = {
	recall4v: (g, b) => g === "train" ? [">=", TRAIN_RECALL[b]!] : g === "heldoutPersonas" ? [">=", HELDOUT_RECALL[b]!] : undefined,
	lowFreqRecall6v: (g) => g === "train" ? [">=", 0.85] : undefined,
	stalePerUserVersion: (g) => g === "train" ? ["<=", 0.02] : undefined,
	breakLost: (g) => g === "train" ? ["<=", 0.02] : undefined,
	pausefadeStillInAfter4Versions: (g, b) => g === "stress" && b !== "sparse" ? ["<=", 0.15] : undefined,
	// Heavy ≥ .89: the settled rules' own number is .899 (victor, 2026-12-18; follow-up F7).
	undo1BatchOk: (g, b) => g === "train" ? [">=", b === "heavy" ? 0.89 : 0.9] : undefined,
};
/** Line 2, for every group and band. */
export const STILL_IN: Line = ["<=", 0.05], DAYS_OUT: Line = ["<=", 0.1];

export const holdsLine = (v: number, [way, at]: Line) => (way === ">=" ? v >= at - 1e-9 : v <= at + 1e-9);
/** Does an interval reach over to the wrong side of the line? */
export const crosses = ([low, high]: readonly [number, number], line: Line) => !(holdsLine(low, line) && holdsLine(high, line));
export const lineText = ([way, at]: Line) => `${way === ">=" ? "≥" : "≤"} ${at.toFixed(2).replace(/^0\./u, ".")}`;
