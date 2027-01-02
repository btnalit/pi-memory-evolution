import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { draftsOf, saidAgain, saidOnlyOf, saysNothing, settledOn, withoutRefused, type Typed } from './refused.ts';

// F34, invariant I18: what the person forgot, corrected or undid is not learned again from a summary of the conversation
// that still holds it, nor of a new one in which they did not say it again (F46). First the text alone, then what the store does with it; src/forgotten-summary.test.ts has the
// same through the whole extension.

const record = (r: string | { content: string; searchTerms: string[] }) => (typeof r === 'string' ? { content: r } : r) as DurableMemory;
type Records = Parameters<typeof record>[0][];
/** `text` without what says again one of `refused`, all turned down at 10. */
const left = (refused: Records, text: string, { records = [], inUse = [], learned = [], said = [], itself, settled }: { records?: Records; inUse?: Records; learned?: Records; said?: Typed[]; itself?: boolean; settled?: (word: string) => boolean } = {}) =>
	withoutRefused(refused.map((r) => ({ was: record(r), at: 10, ...(itself ? { itself } : {}), ...(settled ? { settled } : {}) })), () => ({ records: records.map(record), inUse: inUse.map(record), said, learned: learned.map((r) => ({ was: record(r), at: 11 })) }))(text);

// K12: two rules in one message, one of them turned down before the other is in the profile.
test('of a message that holds something turned down only what it says of one other thing is taken, with the word that makes it last', () => {
	const ENGLISH = '提交信息用英文', NPM = '装依赖用 npm', MAIL = 'Sign mail with Sam', TABS = 'Indent with tabs';
	for (const [message, of, gone, taken, known] of [
		['以后回复用中文，代码注释用英文。', '回复用中文', '代码注释用英文', '以后回复用中文'],
		['以后提交信息用英文，代码注释用英文。', ENGLISH, '代码注释用英文', '以后提交信息用英文'],
		['From now on use tabs for indenting, and sign mail with Sam.', MAIL, TABS, 'From now on … and sign mail with Sam.'],
		['以后装依赖用 npm，提交信息用英文。', '用户希望提交信息使用英文书写', NPM, '以后 … 提交信息用英文。'],
		['From now on indent with tabs, and sign mail with Sam.', MAIL, TABS, 'From now on … and sign mail with Sam.'],
		['装依赖用 npm，提交信息用英文。', ENGLISH, NPM, '提交信息用英文。'],
		['以后回复和提交信息都用英文，装依赖用 npm。', ENGLISH, NPM, '以后回复和提交信息都用英文', ['回复用英文']],
		['From now on write commit messages in English and keep the vault envelope in the blue drawer.', 'Write commit messages in English', TABS, 'From now on write commit messages in English and keep the vault envelope in the blue drawer.', ['Keep the vault envelope in the blue drawer']],
		// A list takes it from what introduces it. Each line of it is known, or it may be anything.
		['记住三条：\n1. 装依赖用 npm\n2. 提交信息用英文\n3. 周五不发版', ENGLISH, NPM, '记住 … 提交信息用英文', ['周五不发版']],
		['记住三条：\n1. 装依赖用 npm\n2. 提交信息用英文\n3. 周五不发版', ENGLISH, NPM, undefined],
		['Please remember these rules:\n\n- indent with tabs\n- sign mail with Sam', MAIL, TABS, 'remember … sign mail with Sam'],
		// It is said of the list right below, and of the sentence it stands at the head of: nothing else is made to last by it.
		['记住两条：\n- 装依赖用 npm\n- 周五不发版\n\n把提交信息改成英文。', '提交信息改成英文', NPM, undefined, ['周五不发版']],
		['现在提交信息用英文，以后装依赖用 npm。', ENGLISH, NPM, undefined],
		['提交信息用英文，以后装依赖用 npm。', ENGLISH, NPM, undefined],
		['以后装依赖用 npm，今天提交信息用英文。', ENGLISH, NPM, undefined],
		// What limits it, or may be the other thing in other words, stands beside it.
		['以后装依赖用 npm，提交信息用英文，客户的仓库除外。', ENGLISH, NPM, undefined],
		['以后装依赖用 npm，提交信息用英文。客户的仓库除外。', ENGLISH, NPM, undefined],
		['Atlas 仓库：\n- 以后装依赖用 npm\n- 以后提交信息用英文', ENGLISH, NPM, undefined],
		['# Atlas\n- 以后装依赖用 npm\n- 以后提交信息用英文', ENGLISH, NPM, undefined],
		['From now on, in Atlas only:\n- indent with tabs\n- sign mail with Sam', MAIL, TABS, undefined],
		['以后：\n- 提交信息用英文\n- 装依赖用 npm\n客户的仓库都不算。', ENGLISH, NPM, undefined],
		['以后提交信息用英文。装依赖用 npm。客户的仓库除外。', ENGLISH, NPM, undefined],
		// A limit that stands in what is left out, before what stays.
		['这周装依赖用 npm，提交信息用英文。', ENGLISH, NPM, undefined],
		['在测试里装依赖用 npm，提交信息用英文。', ENGLISH, NPM, undefined],
		['开源仓库装依赖用 npm，提交信息用英文。', ENGLISH, NPM, undefined],
		['Atlas 装依赖用 npm，提交信息用英文。', ENGLISH, NPM, undefined],
		['客户的仓库用 GitLab：\n- 提交信息用英文\n- 装依赖用 npm', ENGLISH, NPM, undefined, ['客户的仓库用 GitLab']],
		['以后提交信息用英文，周五不发版但要通知客户，装依赖用 npm。', ENGLISH, NPM, undefined, ['周五不发版']],
		['以后这个项目里：\n- 装依赖用 npm\n- 提交信息用英文', ENGLISH, NPM, undefined],
		['以后装依赖用 npm。提交信息用英文。只限这周。', ENGLISH, NPM, undefined],
		['以后装依赖用 npm，提交信息用英文，就这周。', ENGLISH, NPM, undefined],
		['At work indent with tabs, sign mail with Sam.', MAIL, TABS, undefined],
		['At work keep answers short, sign mail with Sam, indent with tabs.', MAIL, TABS, undefined, ['Keep answers short']],
		// Not even where the record of it has that place too, or has the letters of that limit in another word.
		['Atlas 仓库里装依赖用 npm，提交信息以后用英文。', ENGLISH, 'Atlas 仓库里装依赖用 npm', undefined],
		['以后测试环境里端口用 8080，装依赖用 npm，提交信息用英文。', ENGLISH, NPM, undefined, ['测试环境里端口用 8080']],
		['At work indent with tabs for formatting, sign mail with Sam.', MAIL, 'Indent with tabs for formatting', undefined],
		['Now indent with tabs, sign mail with Sam.', MAIL, 'Indent snow reports with tabs', undefined],
		['Now indent with tabs, sign mail with Sam.', MAIL, 'Indent nowcast reports with tabs', undefined],
		['以后回复的时候用中文，提交信息用英文。', ENGLISH, '回复的时候用中文', '以后 … 提交信息用英文。'],
		['好的，以后装依赖只用 npm，提交信息用英文，谢谢。', ENGLISH, NPM, '以后 … 提交信息用英文'],
		['以后装依赖用 npm。以后提交信息用英文吗？', ENGLISH, NPM, undefined],
		['以后装依赖用 npm。同事说提交信息用英文。', ENGLISH, NPM, undefined],
		['先跑一下测试。\n以后装依赖用 npm。\n以后提交信息用英文。', ENGLISH, NPM, undefined],
		['Always indent with tabs. Always sign mail with Sam, unless it goes to the bank.', MAIL, TABS, undefined],
		['以后提交信息用英文。下载东西走镜像。', ENGLISH, NPM, undefined],
		['下载东西走镜像。以后提交信息用英文。', ENGLISH, NPM, undefined],
		// A clause has more in it than is on record: that may be the other thing, in words its record has not.
		['From now on write commit messages in English and keep the vault envelope in the blue drawer.', 'Write commit messages in English', '机密信封放在蓝色抽屉里', undefined],
		['以后提交信息用英文并且下载东西走镜像。', ENGLISH, '包从国内源装', undefined],
		['From now on sign mail with Sam on 8443.', MAIL, 'The server runs on port 8443', undefined],
		['以后给王强的提交信息用英文。', ENGLISH, '客户叫王强', undefined, ['给王强的回复用英文']],
		['From now on sign mail with Sam at Norvik.', MAIL, 'The bank is called Norvik', undefined],
		['From now on sign mail with Sam at Norvik.', MAIL, '银行叫诺维克', undefined],
		['From now on sign mail with Sam.\n银行叫诺维克。', MAIL, '银行叫诺维克', 'From now on sign mail with Sam.'],
		['以后提交信息用英文和 npm。', ENGLISH, { content: '依赖管理用官方工具', searchTerms: ['npm', '包管理'] }, undefined],
		['以后装依赖一律用 npm，提交信息一律用英文。', ENGLISH, '装依赖一律用 npm', '以后 … 提交信息一律用英文。'],
		['以后装依赖一律用 npm，提交信息用英文。', ENGLISH, NPM, '以后 … 提交信息用英文。'],
		['以后提交信息用英文署名小李。', ENGLISH, '落款写小李', undefined],
		['以后装依赖用 npm，提交信息不要用英文。', ENGLISH, NPM, undefined],
		// It refers to the other, or one clause speaks of both.
		['以后装依赖用 npm，提交信息也一样用英文。', ENGLISH, NPM, undefined],
		['以后回复和提交信息都用英文。', ENGLISH, '回复用英文', undefined],
		['以后回复用英文，提交信息也是。', ENGLISH, '回复用英文', undefined],
		['以后回复用英文，提交信息同理。', ENGLISH, '回复用英文', undefined],
		['From now on replies are in English, commit messages ditto.', 'Commit messages are in English', 'Replies are in English', undefined],
		['From now on replies are in English, and so are commit messages.', 'Commit messages are in English', 'Replies are in English', undefined],
		// By the word that is gone alone it would last.
		['I prefer tabs for indenting, sign mail with Sam.', MAIL, TABS, undefined],
		// What is pasted is not theirs.
		['以后装依赖用 npm。\n```\n以后提交信息用英文\n```', ENGLISH, NPM, undefined],
		['以后装依赖用 npm。', ENGLISH, NPM, undefined],
		// What shares some words with it is not it.
		['From now on indent with tabs, and write release notes in English.', 'Write commit messages in English', TABS, undefined],
		['以后装依赖用 npm，回复用英文。', ENGLISH, NPM, undefined],
		['Remember:\n- install packages with npm\n- keep logs in the cold bucket', 'Packages are installed with yarn', 'Keep logs in the cold bucket', undefined],
		['记一下，以后装依赖用 npm，提交信息用英文。', ENGLISH, NPM, '以后 … 提交信息用英文。'],
		['Always indent with tabs, and always sign mail with Sam.', MAIL, TABS, 'and always sign mail with Sam.'],
		['From now on keep logs in the cold bucket, and write commit messages in English.', 'Commit messages are written in English', 'Keep logs in the cold bucket', 'From now on … and write commit messages in English.'],
		// In another language its search terms tell it.
		['以后装依赖用 npm，提交信息用英文。', { content: 'Commit messages are in English', searchTerms: ['提交信息', '英文'] }, NPM, '以后 … 提交信息用英文。'],
	] as [string, Records[number], Records[number], string | undefined, string[]?][]) assert.equal(saidOnlyOf(message, record(of), [record(gone)], (known ?? []).map(record)), taken, message);
});

test('a line that says again what was turned down goes: reworded, in another language, or by its number alone', () => {
	const PORT = 'Database port is 7444.', MYSQL = 'The project database is MySQL.', POSTGRES = 'The project database is Postgres.', NPM = 'Use npm to install dependencies.';
	for (const [refused, line, goes, records] of [
		[PORT, 'The database of this service listens on port 7444', true],
		[PORT, '数据库端口是 7444', true],
		[PORT, 'Restarted on 7444.', true],
		['用 pnpm 装依赖。', 'Install packages through pnpm', true],
		[MYSQL, 'MySQL is the database of this project', true, [POSTGRES]],
		// What the person put in its place stays, and so does the news of the change.
		[MYSQL, 'The project database is Postgres', false, [POSTGRES]],
		[MYSQL, 'Database moved from MySQL to Postgres', false, [POSTGRES]],
		[NPM, 'Dependencies are installed with pnpm', false, ['Always use pnpm to install dependencies.']],
		// But not where the line still holds the number that was turned down.
		[PORT, 'Database port is 7444, not 8555', true, ['Database port is 8555.']],
		[PORT, 'Database port is 7444, it was 8555 before', true, ['Database port is 8555.']],
		// Another value of the same thing is another fact. A path or a hyphenated name is no value.
		[PORT, 'Database port is 8555', false],
		['Keep docs/embedding.md in sync with the options.', 'The options and docs/embedding.md are kept in sync for release-v2', true],
		['Retry webhooks 3 times.', 'Three reviewers, 3 days', false],
		['The security audit of the billing service began on 2026-05-04.', 'Lunch with Ana moved to 2026-05-04', false],
		// Work once open, and the news that it is done.
		['[pending] Move the Atlas database to Oslo.', '[done] Moved the Atlas database to Oslo', false],
		['[pending] Move the Atlas database to Oslo.', '[x] Move the Atlas database to Oslo', false],
		['[pending] Move the Atlas database to Oslo.', '[ ] Move the Atlas database to Oslo', true],
		['The staging host is lyra.', 'Log output goes to journald', false],
		// Two of its five words, or one of five.
		['Nightly backups land in the Oslo vault.', 'The vault for backups needs a second key', true],
		['Nightly backups land in the Oslo vault.', 'The vault needs a second key', false],
		// A short line with hardly a word of its own says a part of it.
		['The staging server in Oslo runs Debian and keeps nightly backups in the archive bucket Ana set up.', 'Oslo runs Debian', true],
	] as [string, string, boolean, string[]?][]) {
		assert.equal(left([refused], `## Context\n- ${line}\n- Ana reviews on Fridays`, { records: records ?? [] }), `## Context\n${goes ? '' : `- ${line}\n`}- Ana reviews on Fridays`, `${refused} / ${line}`);
	}
});

test('a very short record takes no line along that only touches the same everyday word, or names the user', () => {
	for (const [refused, line, goes] of [
		['Use the test database.', 'The test suite passes on the main branch', false],
		['Use the test database.', 'The test database is used for everything', true],
		['检查通过后再提交', '已提交解析器的改动', false],
		['用户现在用闪卡背单词', '用户要求标题用蓝色', false],
		['用户现在用闪卡背单词', '每天用闪卡背单词', true],
	] as const) assert.equal(left([refused], `- ${line}`), goes ? '' : `- ${line}`, `${refused} / ${line}`);
});

test('aliases find a line in another language, and do not hide that what stands since says it better', () => {
	const mysql = { content: 'The project database is MySQL.', searchTerms: ['database engine', '项目数据库'] };
	const text = '- Database engine of the project is Postgres (项目数据库)\n- Database engine of the project is MySQL (项目数据库)';
	assert.equal(left([mysql], text), '');
	assert.equal(left([mysql], text, { records: ['The project database is Postgres.'] }), text.split('\n')[0]);
	assert.equal(left([{ content: 'Toner is ordered from Lumen.', searchTerms: ['碳粉供应商', 'printer supplies'] }], '- 碳粉供应商还是那家老店'), '', 'no word of the record itself');
});

test('a line of several sentences loses only the one; headings and code stay, whoever speaks', () => {
	assert.equal(left(['The database port is 7444.'], [
		'## Port 7444', '- Moved the config to disk. The database listens on 7444 now. The staging host is lyra.', '1. 数据库端口是 7444。日志写到 journald。',
		'U: Restart it. The database port is 7444.', 'A: Restarted on 7444.', '```', 'port 7444', '```', '  - port 7444 here'].join('\n')),
	['## Port 7444', '- Moved the config to disk. The staging host is lyra.', '1. 日志写到 journald。', 'U: Restart it.', '```', 'port 7444', '```'].join('\n'));
});

test('what is indented under a line that goes, goes with it; under one that only loses a sentence it stays', () => {
	const OSLO = 'The staging servers are in Oslo.';
	const production = '- Production servers:\n  - run Debian 12';
	assert.equal(left([OSLO], `${production}\n- Staging servers (Oslo):\n  - are wiped every Sunday night\n\n    at two\n- Ana reviews on Fridays`), `${production}\n\n- Ana reviews on Fridays`);
	assert.equal(left([OSLO], `- Servers:\n  - Staging servers are in Oslo\n    wiped on Sundays\n  - Production runs Debian 12`), '- Servers:\n  - Production runs Debian 12');
	assert.equal(left([OSLO], `- Staging servers are in Oslo. Ana set them up.\n  - She has the keys`), '- Ana set them up.\n  - She has the keys');
	// A block of code under it too, however it is indented; what follows is read as ever.
	for (const [open, close] of [['  ```', '  ```'], ['  ```', '```']])
		assert.equal(left([OSLO], `- Staging servers are in Oslo\n${open}\nssh stage\n${close}\n- Staging servers in Oslo run Debian\n- Ana reviews on Fridays`), '- Ana reviews on Fridays');
	assert.equal(left([OSLO], `Staging servers are in Oslo\n\`\`\`\nssh stage\n\`\`\``), '```\nssh stage\n```', 'not one beside it');
});

test('a heading says whether the work under it is open', () => {
	const MOVE = 'Move the Atlas database to Oslo';
	assert.equal(left([`[pending] ${MOVE}.`], `### Done\n- ${MOVE}\n### Next Steps\n- ${MOVE}\n- [x] ${MOVE}\n### Notes\n- ${MOVE}`),
		`### Done\n- ${MOVE}\n### Next Steps\n- [x] ${MOVE}\n### Notes`);
});

test('what the person said again themselves stays, from then on and as far as they said it', () => {
	const NPM = 'Use npm to install dependencies.', text = '- Install dependencies with npm\n- The staging host is lyra';
	const again = 'Fine. From now on use npm to install all dependencies.';
	assert.equal(left([NPM], text, { said: [{ text: again, at: 11 }] }), text);
	assert.equal(left([NPM], text, { said: [{ text: again, at: 9 }] }), '- The staging host is lyra', 'said before they turned it down');
	assert.equal(left([NPM], text, { said: [{ text: 'Order toner for the printer.', at: 11 }] }), '- The staging host is lyra', 'something else');
	assert.equal(left(['The database port is 7444.'], '- Database port is 7444', { said: [{ text: 'The database port moved.', at: 11 }] }), '', 'without the number');
});

test('from a conversation that began after, only what says the thing itself goes, unless they said it there, something in use is closer, or it was learned again since', () => {
	const PORT = 'The staging database listens on port 7444.', NPM = 'Use npm to install the packages of Atlas.', itself = true;
	for (const [refused, line, goes] of [[PORT, 'The staging database on port 7444 was restarted', true], [PORT, 'The staging database runs Postgres', false], [PORT, 'The staging database listens on port 7445', false], [PORT, 'Port 7444 is taken', false],
		[NPM, 'Atlas installs its packages with npm', true], [NPM, 'Atlas installs are slow', false], [NPM, 'Never use npm to install the packages of Atlas', true]] as const)
		assert.equal(left([refused], `- ${line}`, { itself }), goes ? '' : `- ${line}`, line);
	const line = '- Packages of Atlas are installed with npm';
	assert.equal(left([NPM], line, { itself, said: [{ text: "Let's go back to npm for the packages.", at: 11 }] }), line);
	assert.equal(left([NPM], line, { itself, said: [{ text: "Let's go back to npm for the packages.", at: 9 }] }), '');
	const LAPTOPS = 'Use npm to install the packages of Atlas on laptops and servers.', nightly = '- Packages of Atlas are installed with npm in the nightly build';
	assert.equal(left([LAPTOPS], nightly, { itself }), '');
	assert.equal(left([LAPTOPS], nightly, { itself, inUse: ['The nightly build installs the packages of Atlas with npm.'] }), nightly);
	assert.equal(left([LAPTOPS], nightly, { itself, inUse: ['Use yarn to install the packages of Atlas on laptops and servers.'] }), '', 'in use all along, and no closer');
	// Where only a name tells two values apart, a record learned since is that one only with every word of it.
	assert.equal(left([NPM], line, { itself, learned: ['Use npm to install all the packages of the Atlas repository.'] }), line);
	assert.equal(left([NPM], line, { itself, learned: ['Use pnpm to install the packages of Atlas.'] }), '');
	assert.equal(left([PORT], '- Staging database port: 7444', { itself, learned: ['On port 7444 the staging database accepts connections.'] }), '- Staging database port: 7444');
});

test('a line is theirs when they settled on it, in however few words; not by a remark with its subject in it, a question, or a step at hand', () => {
	const HOST = 'The staging database runs on host alpha', SHORT = 'Install packages with npm', NPM = 'Install packages with npm in the Atlas repository', npm = '- Packages of the Atlas repository are installed with npm', pnpm = '- Install packages with pnpm in the Atlas repository';
	const PORT = 'The staging database listens on port 7443', port = '- Port 7443 is where the staging database listens', ZH = '提交信息用中文写';
	for (const [refused, line, text, stays] of [
		[NPM, npm, '还是用 npm 吧', true], [NPM, npm, "let's go back to npm", true], [NPM, npm, 'We install packages with npm in this repository', true],
		[NPM, npm, 'npm install 报错了', false], [NPM, npm, '看看 Atlas repository 的日志', false], [NPM, npm, 'Atlas repository 的测试改到 CI 里跑', false], [NPM, npm, '现在 Atlas repository 用什么装 packages？', false], [NPM, npm, '这次先用 npm 装一下', false], [NPM, npm, '改用 pnpm', false],
		// How the work goes now, which is no word on it (K60).
		[NPM, npm, '现在 npm 报错了', false], [NPM, npm, 'the npm packages need an upgrade now', false], [HOST, '- The staging database runs on host alpha behind the VPN', '现在 alpha 重启了', false], [NPM, npm, 'we are on npm now', true], [PORT, port, '把端口改成 7443', true],
		// It names all of the thing, to tell something else of it (K76).
		[NPM, npm, 'npm install in the Atlas repository failed yesterday', false], [NPM, npm, 'Atlas 仓库里 npm install 昨天报过错', false], [NPM, npm, 'Atlas 仓库里用 npm 装 packages 卡住了', false],
		[NPM, npm, 'in the Atlas repository we always install packages with npm', true], [NPM, npm, 'from now on a failed npm install in the Atlas repository stops the build', true],
		// But the record may be of that itself, or the line: then it says what that says.
		['The login test fails on Windows', '- The login test fails on Windows', 'the login test still fails on Windows', true], ['登录测试在 Windows 上会失败', '- 登录测试在 Windows 上会失败', '登录测试在 Windows 上还是会失败', true],
		[NPM, '- Installing packages with npm in the Atlas repository fails behind the proxy', 'installing packages with npm in the Atlas repository fails behind the proxy', true],
		// With an errand in the same sentence, which says nothing of what was settled on.
		[NPM, npm, '改回 npm，然后跑一下测试，看看日志', true], [NPM, pnpm, '改用 pnpm，把锁文件改成新的', true], [NPM, pnpm, '改回 npm，然后跑一下测试', false],
		[NPM, pnpm, '改用 pnpm', true], [NPM, pnpm, "we're on pnpm now, in CI too", true], [NPM, pnpm, '看看 Atlas repository 的日志', false],
		[PORT, port, '端口还是 7443', true], [PORT, port, '7443 端口被占了', false], [PORT, port, 'staging database 连不上', false],
		[HOST, '- The staging database runs on host alpha behind the VPN', '以后都走 VPN', false], [HOST, '- The staging database runs on host alpha behind the VPN', 'we moved back to alpha', true],
		[NPM, '- Packages of Atlas are installed with npm, the logs are kept', '以后 logs 都放到 /var/log', false],
		// The line itself, word for word, however little it has of the record.
		['The staging server of the shop runs on branch release', "- The shop's staging server has branch main", "The shop's staging server has branch main.", true],
		// What the line says beyond the record (the repository here) is not the choice, and another file or number is another thing.
		[SHORT, npm, '以后 Atlas 的日志放到 /var/log', false], [SHORT, npm, "let's move the Atlas repository to GitLab", false], [SHORT, npm, 'Atlas 还是用 npm', true], [SHORT, '- In the Atlas repository packages are installed with pnpm', 'switch Atlas to pnpm', true],
		// Few words: all but one are no more than its subject.
		[ZH, '- 写提交信息用中文', '改回中文', true], [ZH, '- 写提交信息用中文', '提交信息写短一点', false],
	] as const) for (const itself of [true, false]) assert.equal(left([refused], line, { itself, said: [{ text, at: 11 }] }), stays ? line : '', `${refused} / ${line} / ${text}`);
});

test('a word they settled on lets a line through that is close to what they turned down, unless it says all of that, or its number', () => {
	const settled = (word: string) => word === 'replica' || word === 'pnpm', kept = (refused: string, line: string) => left([refused], line, { itself: true, settled }) === line;
	assert.equal(kept('Install packages with npm in the Atlas repository', 'Install packages with pnpm in the Atlas repository'), true);
	assert.equal(kept('Install packages with npm in the Atlas repository', 'Install packages with yarn in the Atlas repository'), false);
	assert.equal(kept('Install packages with npm', 'Install packages with npm, not pnpm'), false);
	assert.equal(kept('The staging database listens on port 7443', 'The replica of the staging database has port 7443'), false);
});

test('the words they settled on are looked for in what was written down of it, and not where that lacks the file or number they named', () => {
	const on = (text: string, written: string) => settledOn([{ was: record('Install packages with npm in the Atlas repository'), at: 10 }], [{ text, at: 11 }], written);
	assert.deepEqual([on('改用 pnpm', '- Atlas 仓库改用 pnpm 装包'), on('改用 pnpm', '- 看了日志'), on('看看 pnpm', '- pnpm 的日志')], [['pnpm'], [], []]);
	assert.deepEqual(on('以后 Nimbus 的日志放到 /var/log', '- Nimbus 用 npm 装包'), []);
	assert.ok(on('以后 Nimbus 的日志放到 /var/log', '- Nimbus 的日志放到 /var/log').includes('nimbus'));
});

test('a message learned from by itself keeps no line with another value than it names', () => {
	const WALRUS = 'The Lisbon rack is called walrus.', NPM = 'Install packages with npm in the Atlas repository.';
	for (const itself of [true, false]) for (const [refused, line, text, keeps] of [
		[WALRUS, WALRUS, 'The Lisbon rack is called narwhal.', false],
		[WALRUS, WALRUS, 'Remember: The Lisbon rack is called narwhal.', false],
		[WALRUS, WALRUS, 'Remember: the rack in Lisbon is called walrus after all.', true],
		[NPM, NPM, 'Remember: the Atlas repository installs its packages with npm.', true],
		[NPM, NPM, 'Remember: the Atlas repository installs its packages with pnpm.', false],
		[NPM, 'Packages of Atlas are installed with pnpm.', 'From now on use pnpm.', true],
	] as const) assert.equal(left([refused], line, { itself, said: [{ text, at: 11, kept: true }] }), keeps ? line : '', `${itself} ${text}`);
});

test('the draft of a line is known from the claim made of it: in other words the closest one, in another language by its aliases or the names both have', () => {
	const of = (claim: Parameters<typeof record>[0], ...drafts: string[]) => draftsOf(record(claim), drafts.map(record)).map((m) => m.content);
	const NPM = 'The Atlas repository gets its packages with npm', TESTS = 'Run the tests of the Atlas repository before each commit', ZH = 'Atlas 仓库用 npm 装包', ZH_TESTS = '提交前先跑测试';
	assert.deepEqual(of(NPM, TESTS, 'Install packages with npm in the Atlas repository'), ['Install packages with npm in the Atlas repository']);
	assert.deepEqual(of(NPM, TESTS, 'Install packages with pnpm in the Atlas repository', NPM), [NPM]);
	assert.deepEqual(of(NPM, TESTS), []);
	// The heading made one line two drafts once, a fact and a preference: both say all of it.
	assert.deepEqual(of('Packages come with npm', 'Packages come with npm', 'Packages come with npm, always'), ['Packages come with npm', 'Packages come with npm, always']);
	// The draft has a part of it: the claim took in what stands around the line.
	for (const short of ['Atlas packages: npm', 'Use npm', '用 npm']) assert.deepEqual(of('Since the move to the new rack the Atlas repository gets its packages with npm and keeps a lockfile', TESTS, short), [short]);
	assert.deepEqual(of('The staging database listens on port 7443', 'The staging database listens on port 7444'), []);
	assert.deepEqual(of('[done] Move the Atlas repository to npm', '[In Progress] Move the Atlas repository to npm'), []);
	assert.deepEqual(of('Use npm in the Atlas repository', 'Do not use npm in the Atlas repository'), []);
	assert.deepEqual(of({ content: NPM, searchTerms: ['npm', '包管理器', 'Atlas 仓库', '装包工具'] }, ZH_TESTS, ZH), [ZH]);
	assert.deepEqual(of(NPM, ZH_TESTS, ZH), [ZH]);
	const LONG = '包管理器不换，锁文件跟着依赖一起提交，发布流程还没定，周五再看日志';
	assert.deepEqual(of({ content: NPM, searchTerms: ['包管理器', '发布流程'] }, LONG), [LONG]);
	assert.deepEqual(of({ content: NPM, searchTerms: ['lockfile policy', 'release notes'] }, 'The lockfile policy and the release notes'), [], 'in the same language its words tell');
	for (const other of ['Atlas 的 npm 缓存放在 /data 下面', 'Atlas 的日志放在 /var/log 下面']) assert.deepEqual(of(NPM, other), [], other);
});

test('a line about another file is not about the one that was turned down', () => {
	const EDIT = 'The user asked to change the retry limit in src/net/client.ts';
	assert.equal(left([EDIT], '- The user asked to change the retry limit in src/net/server.ts\n- The user asked to change the retry limit in client.ts'), '- The user asked to change the retry limit in src/net/server.ts');
	assert.equal(left([EDIT], '- The user asked to change the retry limit in net/client.ts'), '', 'the same file, named from nearer by');
});

test('whether the person said it again: later than they turned it down, by its number if it has one, and rather than what stands in its place', () => {
	const again = (was: string, text: string, { at = 11, now }: { at?: number; now?: string } = {}) => saidAgain([{ was: record(was), at: 10, ...(now ? { now: record(now) } : {}) }], [{ text: `Hello. ${text}`, at }]).length === 1;
	const NPM = 'Use npm to install the packages of Atlas.', PNPM = 'Use pnpm to install the packages of Atlas.', PORT = 'The staging database listens on port 7444.';
	assert.equal(again(NPM, 'Install the packages of Atlas with npm again.'), true);
	assert.equal(again(NPM, 'Install the packages of Atlas with npm again.', { at: 10 }), false);
	assert.equal(again(NPM, 'Never use npm to install the packages of Atlas.'), false);
	assert.equal(again(PORT, 'The staging database moved to port 7445.'), false);
	assert.equal(again(PORT, 'Restart the staging database.'), false);
	assert.equal(again(PORT, 'The staging database is back on port 7444.'), true);
	assert.equal(again(NPM, 'Install the packages of Atlas with npm again.', { now: PNPM }), true);
	assert.equal(again(NPM, 'Install the packages of Atlas with pnpm.', { now: PNPM }), false, 'it says what stands');
	assert.equal(again(NPM, "Let's go back to npm."), true, 'in passing');
	assert.equal(again(NPM, "Let's go back to npm.", { now: PNPM }), true);
	assert.equal(again(NPM, "Let's go back to pnpm.", { now: PNPM }), false);
	assert.equal(again(NPM, 'npm install fails.'), false);
	// What they paste is not what they say, marked as pasted or not (K63).
	const SAID = 'Install the packages of Atlas with npm again.', BACK = 'Go back to npm for the packages of Atlas.', log = 'GET /items 200\n'.repeat(200), readme = `# Atlas\n\n${SAID}\n\n${'It keeps the orders of the shop.\n'.repeat(60)}`;
	for (const fence of ['```', '~~~']) assert.deepEqual([`The README has:\n${fence}\n${SAID}\n${fence}\nWhy?`, `\n${fence}\n${log}${fence}\n${SAID}`].map((text) => again(NPM, text)), [false, true], fence);
	assert.deepEqual([`They wrote:\n> ${SAID}`, `The README has:\n\n    ${SAID}\n\nWhy?`, `I want this:\n\n    - ${SAID}`].map((text) => again(NPM, text)), [false, false, true]);
	// Of a long message only what settles something counts, at its start and its end: the rest may be a document.
	assert.deepEqual([`${log}${BACK}`, `${BACK}\n${log}`, `${log}${BACK}\n${log}`, `${log}${SAID}`, `${readme}\nWhat does it do`, `${readme}\n${BACK}`].map((text) => again(NPM, text)), [true, true, false, false, false, true]);
	// Unless they make all of it theirs.
	assert.deepEqual([`Remember all of this:\n\n${readme}`, `记住下面这些：\n\n${readme}`, `${readme}\n\nRead it and tell me what it does.`].map((text) => again(NPM, text)), [true, true, false]);
	// A line written down of it may name more than the record does, and they too.
	const SHORT = 'Install packages with npm', line = 'Packages of the Atlas repository are installed with npm', told = (text: string, lines = line) => saidAgain([{ was: record(SHORT), at: 10 }], [{ text, at: 11 }], lines).length === 1;
	// A line there that says how a run went is not the record said again, though it has all its words (K76).
	const FAILS = 'Installing packages with npm in the Atlas repository fails behind the proxy';
	assert.equal(told(FAILS, `- ${FAILS}`), false);
	assert.deepEqual([told('Atlas 还是用 npm'), told('Atlas 还是用 npm', ''), told('以后 Atlas 的日志放到 /var/log'), told('Atlas 改用 pnpm', 'In the Atlas repository packages are installed with pnpm')], [true, false, false, false]);
});

test('saying no to it keeps no line that asks for it, and the other way round', () => {
	for (const [refused, since, old, now] of [
		['Always install packages with yarn.', 'From now on never use yarn to install packages.', 'Packages are installed with yarn', 'Never use yarn to install packages'],
		['用 yarn 装依赖', '以后不要再用 yarn 装依赖了', '用户习惯用 yarn 装依赖', '不要用 yarn 装依赖'],
		['晚上不能直接推送到主分支', '晚上可以直接推送到主分支', '晚上不能直接推送到主分支', '晚上可以直接推送到主分支'],
	] as const) for (const stands of [{ records: [since] }, { said: [{ text: since, at: 11 }] }])
		assert.equal(left([refused], `- ${old}\n- ${now}`, stands), `- ${now}`, `${refused} / ${since}`);
});

test('what was said since is asked for only when a line would go', () => {
	const cut = withoutRefused([{ was: record('The database port is 7444.'), at: 10 }], () => assert.fail('asked'));
	assert.equal(cut('## Goal\n- Ship the parser'), '## Goal\n- Ship the parser');
});

test('a summary of headings and "none" says nothing', () => {
	assert.equal(saysNothing('## Goal\n- (none)\n\n## Next Steps\n1. None'), true);
	assert.equal(saysNothing('## Goal\n- Ship it'), false);
});

// In the store. Every source and act is an hour after the one before; the conversation began before all of them.
const HOUR = 3_600_000;
interface Hand {
	s: MemoryStore;
	/** A message of the person's; `learned` is what the model answers, nothing said means it waits. */
	say: (id: string, content: string, learned?: string[]) => void;
	/** A summary of the conversation, as it is stored. */
	sum: (id: string, content: string, options?: { began?: number; ancestors?: string[]; turns?: string[]; scope?: string; said?: string }) => { content: string; turns?: string[]; state: string };
	/** What goes to the learning model for a source, if anything does. */
	sent: (id: string) => { content: string; turns?: string[] } | undefined;
	act: (match: RegExp, type: 'forget' | 'correct', value?: string) => string;
	undo: (event: string) => string;
	of: (match: RegExp) => DurableMemory;
	live: (match: RegExp) => number;
	dream: (...changes: DurableMemory[]) => string;
}
const using = (fn: (h: Hand) => void) => (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-refused-')), start = Date.parse('2026-06-01T08:00:00Z');
	let clock = start;
	t.mock.timers.enable({ apis: ['Date'], now: clock });
	const s = new MemoryStore(dir);
	const later = <T>(write: () => T): T => { t.mock.timers.setTime(clock += HOUR); return write(); };
	const live = (match: RegExp) => s.readMemories().filter((m) => ['provisional', 'confirmed'].includes(m.status) && match.test(m.content));
	const h: Hand = { s,
		say: (id, content, learned) => {
			assert.ok(later(() => s.capture({ id, scope: '/p', kind: 'user', content, createdAt: new Date().toISOString() })));
			if (learned) s.finishEvolution(s.beginEvolution(id)!, learned.map((text) => ({ kind: 'fact' as const, content: text })), 'model');
		},
		sum: (id, content, { began = start, ancestors, turns, scope = '/p', said } = {}) => {
			assert.ok(later(() => s.capture({ id, scope, kind: 'summary', content, createdAt: new Date().toISOString() }, { earliest: () => began, ...(said ? { said: () => [{ text: said, at: Date.now() }] } : {}), ...(ancestors ? { ancestors } : {}), ...(turns ? { turns } : {}) })));
			const row = (s as unknown as { db: { prepare(q: string): { get(id: string): Record<string, unknown> } } }).db.prepare('SELECT data,state FROM sources WHERE id=?').get(id);
			return { ...JSON.parse(String(row.data)), state: row.state };
		},
		sent: (id) => { const run = s.beginEvolution(id, true); if (run) s.finishEvolution(run, [], 'model'); return run?.source; },
		act: (match, type, value) => later(() => s.act(h.of(match).id, type, value)),
		undo: (event) => later(() => s.undo(event)),
		of: (match) => { const found = live(match); assert.equal(found.length, 1, `fixture: ${match}`); return found[0]!; },
		live: (match) => live(match).length,
		dream: (...changes) => later(() => {
			const event = s.applyDream(changes, new Map(changes.map((m) => [m.id, m.revision - 1])), 'model', 'Dream 0a1b2c3d model: merged=1');
			assert.ok(event, 'fixture');
			return event;
		}) };
	try { fn(h); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const RACK = 'The Lisbon rack is called walrus.', AGAIN = '## Critical Context\n- The rack in Lisbon is named walrus', KEPT = '- Deploys go out on Tuesdays';
const TEXT = `${AGAIN}\n${KEPT}`, REST = `## Critical Context\n${KEPT}`;

test('a summary is filed without it once the person forgot or corrected it, one of a conversation that began after that too, unless they say it there', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	h.undo(h.act(/is called walrus/u, 'forget'));
	h.act(/is called walrus/u, 'forget');
	assert.equal(h.sum('compact:s2:1', TEXT, { began: Date.now() }).content, REST, 'a new conversation in which they did not say it');
	// Nor does what they do to the same words in another project bring it back (K85).
	assert.ok(h.s.capture({ id: 'user:q:m', scope: '/q', kind: 'user', content: 'The rack is otter.', createdAt: new Date().toISOString() }));
	h.s.finishEvolution(h.s.beginEvolution('user:q:m')!, [{ kind: 'fact', content: 'The Lisbon rack is called otter.' }], 'model');
	h.act(/otter/u, 'correct', RACK);
	assert.equal(h.sum('compact:s1:1', TEXT).content, REST);
	assert.equal(h.sum('compact:s3:1', TEXT, { began: Date.now() }).content, REST);
	assert.equal(h.sum('compact:s2:2', TEXT, { began: Date.now(), said: 'Our Lisbon rack is called walrus, I think.' }).content, TEXT, 'who says it in a new conversation says it anew');
	assert.equal(h.live(/named walrus/u), 1, 'and it is drafted from there');
}));

test('of the conversation that had it before they forgot it, the summary is filed without it', using((h) => {
	assert.equal(h.sum('compact:s0:1', TEXT).content, TEXT, 'nothing turned down');
	h.say('user:s1:m', RACK, [RACK]);
	h.undo(h.act(/is called walrus/u, 'forget'));
	assert.equal(h.sum('compact:s1:1', TEXT).content, TEXT, 'the forget was taken back');
	h.act(/is called walrus/u, 'forget');
	assert.equal(h.sum('compact:s1:2', TEXT).content, REST);
	assert.equal(h.sum('compact:s3:1', TEXT, { scope: '/q' }).content, TEXT, 'no more than a block, it does not reach another directory');
}));

test('a correction: the old value goes, the new one stays, and the old one again once it is undone', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	const both = '## Critical Context\n- The rack in Lisbon is named walrus\n- The rack in Lisbon is named otter';
	const corrected = h.act(/walrus/u, 'correct', 'The Lisbon rack is called otter.');
	assert.equal(h.sum('compact:s1:1', both).content, '## Critical Context\n- The rack in Lisbon is named otter');
	h.undo(corrected);
	assert.equal(h.sum('compact:s1:2', both).content, '## Critical Context\n- The rack in Lisbon is named walrus');
}));

test('a summary already waiting goes to the model without it; the store keeps it whole, for when the forget is taken back', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	h.sum('compact:s1:1', TEXT);
	h.sum('compact:s1:2', TEXT);
	const forgotten = h.act(/is called walrus/u, 'forget');
	assert.equal(h.sent('compact:s1:1')!.content, REST);
	assert.equal(h.s.sourceContent('compact:s1:1')!.content, TEXT);
	h.undo(forgotten);
	assert.equal(h.sent('compact:s1:2')!.content, TEXT);
}));

test("the person's own messages are not cut of what they turned down before, and what they said since keeps its line, learned from or not", using((h) => {
	h.say('user:s1:m1', RACK, [RACK]);
	h.act(/is called walrus/u, 'forget');
	const message = 'Hold on, keep that one. Our rack in Lisbon is called walrus. And order toner.';
	h.say('user:s1:m2', message);
	assert.equal(h.sum('compact:s1:1', TEXT).content, TEXT);
	assert.equal(h.sent('user:s1:m2')!.content, message);
}));

test('what the person stated since, in another language, keeps the line the record of it says', using((h) => {
	const line = '## Critical Context\n- Dependencies are installed with pnpm';
	h.say('user:s1:m', 'Use npm to install dependencies.', ['Use npm to install dependencies.']);
	h.act(/npm/u, 'forget');
	assert.equal(h.sum('compact:s1:1', line).content, '## Critical Context', 'fixture');
	h.say('user:s1:n', '以后装依赖都用 pnpm。', ['Always use pnpm to install dependencies.']);
	assert.equal(h.sum('compact:s1:2', line).content, line);
}));

test('with nothing left it is filed as done: no request, nothing waits, and the stretch counts as filed', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	h.sum('compact:s1:1', AGAIN);
	h.act(/is called walrus/u, 'forget');
	assert.deepEqual([h.sent('compact:s1:1'), h.s.pending(undefined, true)], [undefined, undefined], 'one that waited');
	const filed = h.sum('compact:s1:2', AGAIN);
	assert.deepEqual([filed.content, filed.state], ['## Critical Context', 'done']);
	assert.equal(h.sent('compact:s1:2'), undefined);
}));

test("the person's turns kept with a summary go the same way, when it is filed and when it waited", using((h) => {
	h.s.traceResident('s1', [{ habit: 'h', pattern: 'p' }] as never);
	const turns = [`Remember: ${RACK}`, 'Label it before lunch. The rack in Lisbon is named walrus.', 'Fix the footer.'], rest = ['Label it before lunch.', 'Fix the footer.'];
	h.say('user:s1:m', RACK, [RACK]);
	assert.deepEqual(h.sum('compact:s1:1', TEXT, { turns }).turns, turns);
	h.act(/is called walrus/u, 'forget');
	assert.deepEqual(h.sum('compact:s1:2', REST, { turns }).turns, rest, 'though the summary itself does not say it');
	assert.equal(h.sum('compact:s1:3', REST, { turns: turns.slice(0, 1) }).turns, undefined);
	assert.deepEqual(h.sent('compact:s1:1')!.turns, rest);
}));

test('the first line of a session tail is ours and stays, whatever it shares with a record', using((h) => {
	const header = 'Last turns of a session, the user and the assistant:', tail = `${header}\nU: Restart the rack.\nA: The rack in Lisbon is named walrus.`;
	h.say('user:s1:m', 'The last turns of a session are kept.', ['The last turns of a session are kept.']);
	h.say('user:s1:n', RACK, [RACK]);
	h.act(/last turns/u, 'forget'); h.act(/walrus/u, 'forget');
	assert.equal(h.sum('tail:s1:1', tail).content, `${header}\nU: Restart the rack.`);
}));

test('undoing a merge or a rewrite of dreaming turns nothing down: the lines of both records stay', using((h) => {
	const SLOTS = 'The Lisbon rack walrus has 42 slots.', ROOM = 'The Lisbon rack walrus sits in the cellar.', text = `## Critical Context\n- The rack walrus in Lisbon has 42 slots\n- The rack walrus in Lisbon sits in the cellar`;
	h.say('user:s1:m', SLOTS, [SLOTS]); h.say('user:s1:n', ROOM, [ROOM]);
	const next = (m: DurableMemory, change: Partial<DurableMemory>) => ({ ...m, revision: m.revision + 1, updatedAt: new Date().toISOString(), ...change });
	const [slots, room] = [h.of(/42/u), h.of(/cellar/u)], now = () => h.s.memory(room.id)!;
	const merged = h.dream(next(slots, { status: 'forgotten', supersededBy: room.id }), next(room, { content: 'The Lisbon rack walrus has 42 slots and sits in the cellar.' }));
	h.undo(merged);
	assert.equal(h.sum('compact:s1:1', text).content, text);
	h.undo(h.dream(next(now(), { content: 'The Lisbon rack walrus stands in the cellar.' })));
	assert.equal(h.sum('compact:s1:2', text).content, text);
	// Nor does taking such an undo back, which merges them again.
	const again = h.dream(next(h.s.memory(slots.id)!, { status: 'forgotten', supersededBy: room.id }), next(now(), { content: 'The Lisbon rack in the cellar has 42 slots.' }));
	h.undo(h.undo(again));
	assert.equal(h.s.memory(slots.id)!.status, 'forgotten', 'fixture');
	assert.equal(h.sum('compact:s1:3', text).content, text);
	h.s.act(room.id, 'forget');
	assert.doesNotMatch(h.sum('compact:s1:4', text).content, /cellar/u, 'while a forget does');
}));

test('forgetting a record something newer replaced counts too, until it is undone', using((h) => {
	h.say('user:s1:m', RACK, [RACK]);
	const old = h.of(/walrus/u);
	h.say('user:s1:n', 'The Lisbon rack is labelled otter now, not walrus.');
	h.s.finishEvolution(h.s.beginEvolution('user:s1:n')!, [{ kind: 'fact', content: 'The Lisbon rack is labelled otter.', replaces: old.id }], 'model');
	assert.ok(h.s.memory(old.id)!.supersededBy, 'fixture');
	assert.equal(h.sum('compact:s1:1', TEXT).content, TEXT, 'what learning replaced was not turned down');
	const forgotten = h.s.act(old.id, 'forget');
	assert.equal(h.s.quotable()('user:s1:m'), false, 'nor is its source quoted from');
	assert.equal(h.sum('compact:s1:2', TEXT).content, REST);
	h.undo(forgotten);
	assert.equal(h.s.quotable()('user:s1:m'), true);
	assert.equal(h.sum('compact:s1:3', TEXT).content, TEXT);
}));

test('an open item a cut line still lists is not dropped from memory; one that is gone from the list is', using((h) => {
	const list = (...items: string[]) => `## Progress\n### In Progress\n${items.map((i) => `- [ ] ${i}`).join('\n')}\n## Critical Context\n${KEPT}`;
	const [EXPORT, IMPORT, LOG] = ['Move the billing export job to the Lisbon runner', 'Move the billing import job to the Lisbon runner', 'Write the changelog for the shop release'];
	h.sum('compact:s1:1', list(EXPORT, IMPORT, LOG));
	h.act(/import job/u, 'forget');
	assert.doesNotMatch(h.sum('compact:s1:2', list(EXPORT, IMPORT), { ancestors: ['compact:s1:1'] }).content, /export|import/u, 'fixture: the neighbour goes with it');
	assert.deepEqual([h.live(/export job/u), h.live(/import job/u), h.live(/changelog/u)], [1, 0, 0]);
}));

test('a cut line that says an open item is done does not keep the item open', using((h) => {
	const list = (box: string) => `## Progress\n- [${box}] Move the billing export job to the Lisbon runner\n## Critical Context\n${KEPT}`;
	h.sum('compact:s1:1', list(' '));
	h.say('user:s1:m', 'The billing import job runs on the Lisbon runner.', ['The billing import job runs on the Lisbon runner.']);
	h.act(/import job/u, 'forget');
	assert.equal(h.live(/export job/u), 1, 'fixture');
	assert.doesNotMatch(h.sum('compact:s1:2', list('x'), { ancestors: ['compact:s1:1'] }).content, /export/u, 'fixture');
	assert.equal(h.live(/export job/u), 0);
}));

// F38: a forget or a correction takes one record. What else still says it is shown to the person, and left alone.
const MAPLE = '演示项目 maple 的备份目录是 /srv/maple-backup。', OTHERS = ['演示项目 orchid 的端口是 47821。', '演示项目 cedar 用 PostgreSQL 16。', '演示项目 birch 的备份目录是 /srv/birch-backup。'];
const maple = (h: Hand): string[] => {
	h.say('user:s1:m', '记住这些。', [MAPLE, ...OTHERS]);
	h.sum('compact:s1:1', '## Progress\n### Done\n- [x] 已确认演示项目 maple 的备份目录是 **/srv/maple-backup**，并向用户确认已记住。\n\n## Critical Context\n- maple：演示项目，备份目录为 /srv/maple-backup');
	const found = h.s.readMemories().filter((m) => /maple/u.test(m.content) && m.content !== MAPLE).map((m) => m.content);
	assert.equal(found.length, 2, 'fixture');
	return found;
};
const listed = (h: Hand, ...events: string[]) => h.s.stillSaid(...events).map((m) => m.content);

test('what else says a forgotten record is listed, neighbours of the same shape are not, and nothing happens to them', using((h) => {
	const others = maple(h), before = h.s.readMemories();
	const forgotten = h.act(/^演示项目 maple/u, 'forget');
	const here = listed(h, forgotten);
	assert.ok(here.length && here.every((line) => others.includes(line)));
	// The other of the two is that record in the very same words, and went with it.
	const went = new Set([MAPLE, ...others.filter((line) => !here.includes(line))]);
	assert.deepEqual(h.s.readMemories().filter((m) => went.has(m.content)).map((m) => m.status), [...went].map(() => 'forgotten'));
	assert.deepEqual(h.s.readMemories().filter((m) => !went.has(m.content)), before.filter((m) => !went.has(m.content)));
	assert.deepEqual(listed(h, h.act(/orchid/u, 'forget')), [], 'nothing else says it');
	h.undo(forgotten);
	h.act(/^maple/u, 'forget');
	assert.equal(h.s.readMemories().find((m) => m.content === MAPLE)!.status, 'forgotten', 'the person\'s own record too, when it was not the one they named');
}));

test('after a correction: who still has the old value, not who has the new one', using((h) => {
	const others = maple(h);
	h.say('user:s2:m', '改了。', ['maple 演示项目的备份目录改成 /data/maple 了']);
	const here = listed(h, h.act(/^演示项目 maple/u, 'correct', '演示项目 maple 的备份目录是 /data/maple。')), went = others.filter((line) => !here.includes(line));
	assert.ok(here.length && here.every((line) => others.includes(line)));
	assert.deepEqual(h.s.readMemories().filter((m) => went.includes(m.content)).map((m) => m.status), went.map(() => 'forgotten'), 'in the very same words: corrected with it');
}));

for (const [what, old, now, other, expected] of [
	['the old port', 'The willow gateway listens on port 7443.', 'The willow gateway listens on port 7555.', 'willow gateway: port 7443, TLS on', true],
	['the new port', 'The willow gateway listens on port 7443.', 'The willow gateway listens on port 7555.', 'willow gateway port is now 7555', false],
	['the news of the change', 'Postgres port is 5432.', 'Postgres port is 5433.', 'Postgres port changed from 5432 to 5433', false],
	['the rule that was turned round', '部署 willow 之前必须先跑完整测试。', '部署 willow 之前不要跑完整测试。', 'willow 部署前必须跑完整测试', true],
	['the rule, turned round by one word', 'Use yarn for installs.', 'Never use yarn for installs.', 'yarn is used for installs', true],
	['less than the correction, but nothing wrong', 'willow uses PostgreSQL for storage.', 'willow uses PostgreSQL for storage, version 16.', 'willow storage: PostgreSQL', false],
	// Forgotten: the same in other words. The opposite too: `opposes` finds one in many long records that only add a "not" somewhere.
	['the same rule', 'Never use yarn for installs.', undefined, 'Installs never go through yarn', true],
	['the opposite', 'Never use yarn for installs.', undefined, 'Use yarn for installs.', true],
	['另一种说法', '部署前不要跑完整测试。', undefined, '部署前别跑完整测试了', true],
	['反过来的规则', '部署前不要跑完整测试。', undefined, '部署前必须跑完整测试', true],
	['the same subject only', 'Answer in Chinese.', undefined, 'Commit messages are in Chinese', false],
] as const) test(`still said after a ${now ? 'correction' : 'forget'}? ${what}: ${expected ? 'listed' : 'not listed'}`, using((h) => {
	h.say('user:s1:m', old, [old]); h.say('user:s2:m', other, [other]);
	const id = h.s.readMemories().find((m) => m.content === old)!.id;
	assert.deepEqual(listed(h, h.s.act(id, now ? 'correct' : 'forget', now)), expected ? [other] : []);
}));

const FROM_FAR = ['Lumen brings toner for the Lisbon printer soon', 'Toner for the Lisbon printer comes late', 'The toner for the printer in Lisbon comes from Lumen by post'];
test('the list goes by the record\'s own words, not its aliases, and has the closest first', using((h) => {
	h.say('user:s1:m', 'Remember.');
	h.s.finishEvolution(h.s.beginEvolution('user:s1:m')!, [
		{ kind: 'fact', content: 'Toner for the Lisbon printer comes from Lumen.', searchTerms: ['printer supplies', 'office orders'] },
		{ kind: 'fact', content: 'Office orders and printer supplies are paid by card.' },
		...FROM_FAR.map((content) => ({ kind: 'fact' as const, content }))], 'model');
	assert.deepEqual(listed(h, h.act(/^Toner for the Lisbon printer comes from Lumen/u, 'forget')), [...FROM_FAR].reverse());
}));

test('the list holds records in use of the same origin only: none forgotten, replaced, of another directory, nor a habit', using((h) => {
	h.say('user:s1:m', RACK, [RACK, 'The rack in Lisbon is named walrus']);
	const other = h.of(/named walrus/u);
	assert.ok(h.s.capture({ id: 'user:q:m', scope: '/q', kind: 'user', content: RACK, createdAt: new Date().toISOString() }));
	h.s.finishEvolution(h.s.beginEvolution('user:q:m')!, [{ kind: 'fact', content: 'In Lisbon the rack is called walrus' }], 'model');
	const forgotten = h.s.act(h.s.readMemories('/p').find((m) => m.content === RACK)!.id, 'forget');
	assert.deepEqual(listed(h, forgotten), [other.content]);
	const gone = h.s.act(other.id, 'forget');
	assert.deepEqual([listed(h, forgotten), listed(h, gone), listed(h, forgotten, gone)], [[], [], []], 'both are gone now');
	h.undo(gone);
	assert.deepEqual(listed(h, h.s.act(h.s.readMemories('/p').find((m) => m.content === RACK)!.id, 'forget')), [other.content], 'forgotten once more');
}));

test('a conflict that ends with a forget lists what says the forgotten one, not the partner it leaves', using((h) => {
	h.say('user:s1:m', RACK, [RACK, 'The Lisbon rack is called otter.', 'The rack in Lisbon is named walrus', 'The rack in Lisbon is named otter']);
	const [walrus, otter] = [h.of(/is called walrus/u), h.of(/called otter/u)];
	h.s.act(walrus.id, 'conflict', otter.id);
	assert.equal(h.s.memory(walrus.id)!.status, 'conflicted', 'fixture');
	assert.deepEqual(listed(h, h.s.act(walrus.id, 'forget')), ['The rack in Lisbon is named walrus']);
}));

test('several records are forgotten together or not at all; each has an event of its own', using((h) => {
	h.say('user:s1:m', RACK, [RACK, 'Deploys go out on Tuesdays.', 'The rack in Lisbon is named walrus', 'The parser is written in Rust.']);
	const [rack, deploys, named, rust] = [h.of(/is called walrus/u), h.of(/Tuesdays/u), h.of(/named walrus/u), h.of(/Rust/u)], all = () => JSON.stringify([h.s.readMemories(), h.s.history()]), before = all();
	assert.throws(() => h.s.forgetEach([rack.id, 'nosuch', deploys.id, 'nor-this']), /^Error: Nothing changed\. Unknown memory id: nosuch, nor-this$/u);
	assert.equal(all(), before);
	// Nor when one fails halfway: no undo of the first would be shown.
	const db = (h.s as unknown as { db: { exec(q: string): void } }).db;
	db.exec(`CREATE TRIGGER fails BEFORE UPDATE ON memories WHEN NEW.id='${deploys.id}' BEGIN SELECT RAISE(ABORT,'disk'); END`);
	assert.throws(() => h.s.forgetEach([rack.id, deploys.id]), /disk/u);
	db.exec('DROP TRIGGER fails');
	assert.equal(all(), before);
	const { events, forgotten, already } = h.s.forgetEach([rack.id, deploys.id, rack.id]);
	assert.deepEqual([events.length, forgotten, already], [2, 2, []]);
	assert.deepEqual(listed(h, ...events), [named.content]);
	h.undo(events[1]!);
	assert.deepEqual([h.s.memory(rack.id)!.status, h.s.memory(deploys.id)!.status], ['forgotten', 'provisional'], 'one alone is taken back');
	assert.deepEqual(h.s.forgetEach([rack.id]), { events: [], forgotten: 0, already: [rack.id] });
	// Of two origins: each is looked for in its own.
	h.s.capture({ id: 'user:q:m', scope: '/q', kind: 'user', content: 'Noted.', createdAt: new Date().toISOString() });
	h.s.finishEvolution(h.s.beginEvolution('user:q:m')!, ['Cats sleep a lot.', 'The rack in Lisbon is named walrus', 'Deploys go out on Tuesdays at noon'].map((content) => ({ kind: 'fact' as const, content })), 'model');
	const cats = h.s.readMemories('/q').find((m) => /Cats/u.test(m.content))!;
	h.undo(events[0]!);
	assert.deepEqual(h.s.stillSaid(...h.s.forgetEach([cats.id, rack.id]).events).map((m) => m.id), [named.id]);
	// The same words twice: the second goes with the first, in its event.
	h.s.act(rust.id, 'correct', deploys.content);
	const both = h.s.forgetEach([deploys.id, rack.id, rust.id]);
	assert.deepEqual([both.events.length, both.forgotten, both.already], [1, 2, [rack.id]]);
	h.undo(both.events[0]!);
	assert.deepEqual([h.s.memory(deploys.id)!.status, h.s.memory(rust.id)!.status], ['provisional', 'confirmed']);
}));
