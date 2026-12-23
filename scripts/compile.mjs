// Compiles src/ to lib/: the JavaScript and the declarations a host gets when it imports the package by name. Pi
// itself loads src/index.ts. What packs or imports the package runs this first: a release runs no lifecycle script.
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
rmSync(`${root}/lib`, { recursive: true, force: true }); // no file of a source that is gone
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.lib.json'], { cwd: root, stdio: 'inherit', timeout: 120_000 });
