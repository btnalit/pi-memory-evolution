// What a host written in TypeScript sees of the package it imports by name (`check-package.mjs`). The errors
// expected here are the point: a declaration that cannot be resolved turns into `any`, and accepts everything.
import { createMemoryEvolution, MemoryAdminError, openMemoryAdmin, type AdminMemory, type AdminStatus, type HostNotice } from 'pi-memory-evolution';

export default createMemoryEvolution({ stateDir: '/srv/members/1', filter: (memory, use) => use === 'recall' || memory.kind === 'preference',
	onNotice: (notice: HostNotice) => notice.kind !== 'dream', policy: { dream: { habits: true } } });
// @ts-expect-error a directory is a string
createMemoryEvolution({ stateDir: 1 });
// @ts-expect-error a filter knows two uses
createMemoryEvolution({ filter: (_memory, use) => use === 'learning' });

export function page(): { newest: string | undefined; waiting: number } {
	const admin = openMemoryAdmin({ stateDir: '/srv/members/1' });
	try {
		const status: AdminStatus = admin.status(), [first]: AdminMemory[] = admin.list();
		// @ts-expect-error a time is text
		const at: number = status.at;
		// @ts-expect-error a record has no such field
		void [at, first?.text];
		return { newest: first?.content, waiting: status.learning.waiting };
	} catch (error) { throw error instanceof MemoryAdminError ? new Error(error.message) : error; } finally { admin.close(); }
}
