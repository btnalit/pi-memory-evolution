// Which settings a group of simulated people is drawn with: shared by the runner and its workers.
import { FIDELITY, HELDOUT_FIDELITY, type Fidelity } from "./model.ts";
import { GROUPS, GROUP_SEEDS, type GroupSpec } from "./population.ts";

export function groupSetup(name: string): { group: GroupSpec; fidelity: Fidelity; seed: number } {
	const group = GROUPS[name];
	if (!group) throw new Error(`unknown group ${name} (${Object.keys(GROUPS).join(", ")})`);
	// Held-out personas also see a worse model (more misjudged and wrongly merged, fewer replacements noticed);
	// held-out seeds differ from train in their seed only.
	const fidelity = name === "heldoutPersonas" || name === "stressHeldout" ? HELDOUT_FIDELITY : FIDELITY;
	return { group, fidelity, seed: GROUP_SEEDS[name]! };
}
