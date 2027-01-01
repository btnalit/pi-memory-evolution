// Repository policy assertions complement actionlint's workflow/schema validation.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from 'yaml';

const read = path => readFileSync(path, 'utf8');
const pkg = JSON.parse(read('package.json'));
assert.equal(JSON.parse(read('.release-please-manifest.json'))['.'], pkg.version, 'Release manifest/version drift');
const lock = JSON.parse(read('package-lock.json'));
assert.equal(lock.packages[''].version, pkg.version);
assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies, 'Lockfile dev dependency drift');
const config = JSON.parse(read('release-please-config.json'));
assert.equal(config.packages['.']['release-type'], 'node');
assert.equal(config['include-component-in-tag'], false);
for (const file of readdirSync('.github/workflows')) {
	const workflow = parse(read(`.github/workflows/${file}`));
	assert.ok(!workflow.on.pull_request_target, 'Never run untrusted PR code with a privileged trigger');
	assert.deepEqual(workflow.permissions, { contents: 'read' }, 'Default workflow token must be read-only');
	for (const [name, job] of Object.entries(workflow.jobs)) {
		assert.ok(job['timeout-minutes'] || job.uses?.startsWith('./'), `${file}/${name} needs a time limit`);
		assert.notEqual(job.secrets, 'inherit', 'Reusable verification must not inherit publishing secrets');
		for (const [permission, value] of Object.entries(job.permissions ?? {})) {
			if (value === 'write') assert.ok(file === 'release.yml' && ['plan', 'publish'].includes(name), `Unexpected writable ${permission} in ${file}/${name}`);
		}
		for (const step of job.steps ?? []) {
			if (step.uses) assert.match(step.uses, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/, 'External actions must use immutable commit pins');
			if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
			if (step.run) assert.ok(!step.run.includes('${{'), 'Pass dynamic data through environment variables, not shell interpolation');
		}
	}
}
const ci = parse(read('.github/workflows/ci.yml'));
for (const event of ['pull_request', 'push', 'workflow_dispatch', 'workflow_call']) assert.ok(event in ci.on);
assert.equal(ci.jobs.gate.name, 'Quality gate');
assert.equal(ci.jobs.gate.if, 'always()');
assert.deepEqual([...ci.jobs.gate.needs].sort(), ['build', 'checks', 'checks_npm_latest', 'integration', 'integration_min_host', 'orders', 'policy']);
// macOS only tells. As a job of CI it marked a run on main as failed whenever GitHub had no machine for it.
assert.ok(Object.values(ci.jobs).every(job => !/macos/u.test(String(job['runs-on']))), 'CI must not wait for a macOS machine');
const macos = parse(read('.github/workflows/macos.yml'));
assert.deepEqual(Object.keys(macos.on).sort(), ['schedule', 'workflow_dispatch'], 'The macOS checks must not hold up a push, a merge or a release');
for (const command of ['npm run check', 'npm run test:pi']) assert.ok(macos.jobs.checks.steps.some(step => step.run === command), `The macOS checks must run ${command}`);
// The documented minimum host must actually be the one exercised, not whatever npm run puts on PATH.
const minHost = ci.jobs.integration_min_host;
assert.match(String(minHost.env?.MIN_PI_HOST), /^\d+\.\d+\.\d+$/u, 'Minimum Pi host must be an exact version');
const minHostRuns = minHost.steps.map(step => step.run ?? '').join('\n');
for (const fragment of ['@earendil-works/pi-coding-agent@$MIN_PI_HOST', '--version)" = "$MIN_PI_HOST"', 'export PI_TEST_BINARY=', 'npm run test:install', 'npm run test:pi'])
	assert.ok(minHostRuns.includes(fragment), `Minimum-host lane must run ${fragment}`);
assert.ok(ci.jobs.integration.steps.some(step => step.run === 'npm run test:downgrade'), 'The integration lane must check that the last release can read and edit a store this one wrote');
assert.ok(ci.jobs.integration.steps.some(step => step.run === 'npm run test:upgrade'), 'The integration lane must check that a store an older release dreamed over goes on counting here');
assert.ok(ci.jobs.orders.steps.some(step => step.run === 'npm run test:orders'), 'A lane must check that every order of what a person says, changes, forgets and undoes ends in the right memory');
assert.deepEqual(ci.jobs.checks_npm_latest.strategy.matrix.npm, ['10', '12']);
for (const command of ['npm run check', 'npm run test:install', 'npm run build']) {
	assert.ok(ci.jobs.checks_npm_latest.steps.some(step => step.run === command), `Explicit npm lanes must run ${command}`);
}
assert.ok(ci.jobs.checks_npm_latest.steps.some(step => step.run?.includes('npm install --global --ignore-scripts "npm@$NPM_VERSION"')), 'npm major selection must actually run, not use an unsupported action input');
assert.ok(!ci.on.pull_request.paths && !ci.on.pull_request['paths-ignore'], 'Required checks cannot be skipped by path filters');
const release = parse(read('.github/workflows/release.yml'));
assert.equal(release.jobs.publish.environment, 'npm');
assert.deepEqual(release.jobs.publish.needs, ['plan', 'verify']);
assert.equal(release.jobs.verify.uses, './.github/workflows/ci.yml');
assert.ok(release.jobs.plan.steps.some(step => step.with?.script?.includes('createWorkflowDispatch')), 'Bot PRs need explicit CI dispatch when using GITHUB_TOKEN');
// GitHub drops a form it cannot read without a word.
assert.ok(parse(read('.github/ISSUE_TEMPLATE/habit.yml')).body.length, 'the habit issue form');

const dependabot = parse(read('.github/dependabot.yml'));
assert.deepEqual(dependabot.updates.map(update => update['package-ecosystem']).sort(), ['github-actions', 'npm']);
assert.deepEqual(dependabot.updates.find(update => update['package-ecosystem'] === 'npm').groups['pi-host']?.patterns, ['@earendil-works/*'], 'Pi host updates must arrive as their own group');
console.log('PASS: release metadata, read-only CI, pinned actions, protected publication graph and dependency update configuration.');
