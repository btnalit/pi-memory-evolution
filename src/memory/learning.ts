import { isRecallQuestion } from './query.ts';

const EXPLICIT = /记住|偏好|更正|纠正|应该改成|以后(?!再)|\b(?:remember|prefer|correction)\b/iu;
/** 不对 / 改为 / 不要 are what a user says to steer THIS step ("不对，第 3 行写反了", "把超时改为 30 秒",
 * "这次先不要跑测试"), so on their own they are not a cue: each one used to spend a learning call and,
 * worse, could store the correction as a standing rule. They are a cue only next to a word that says
 * the rule outlives the step - a scope (今后, 每次, 一律, 所有, 默认) or a named standing context
 * (这个项目 / 仓库 / 规范 / 要求 / 约定), so "这个仓库不要提交 dist 目录" is still learned. 以后再 is
 * "later", not "from now on". The trade: a bare style preference with no scope word ("不要给我加
 * emoji") is no longer learned until the user says 以后 / 记住 / 每次. */
const STEERING = /不对|改为|不要/u;
const OUTLIVES_STEP = /今后|从现在起|每次|总是|默认|一律|统一|所有|全部|永远|项目|仓库|规范|要求|约定/u;
/** The English counterparts, under the same rule. `instead` ("Use map instead of forEach here") and an
 * imperative don't inside a sentence ("This project uses pnpm, don't use npm") steer the step unless
 * a scope or a standing context says the rule outlives it. Only an imperative don't counts: one after
 * a clause break and not followed by a pronoun, so "I don't know why the project fails" is not a
 * cue. A sentence-initial "Don't …" is the DIRECTIVE cue below, with its own one-off markers. */
const STEERING_EN = /\binstead\b|(?:[,;:，；]\s*|\b(?:and|but|so|please)\s+)(?:don['’]?t|do not)\s+(?!(?:you|we|i|they|he|she|it)\b)/iu;
const SCOPE_EN = /\b(?:every ?time|everywhere|by default|project|repo|repository|codebase|convention|policy|rule|standard|requirement)\b/iu;
const OUTLIVES_STEP_EN = new RegExp(`${SCOPE_EN.source}|\\b(?:always|from now on|going forward|in (?:the )?future)\\b`, 'iu');
/** A reproach that invokes an earlier arrangement says a standing expectation was just broken:
 * "你不是用 subagent 做独立审查？", "我不是说过不要用 sed 吗", "不是说好先备份再升级吗". That is exactly
 * when a rule is worth storing, although it is phrased as a question, so it passes the question gates.
 * Only forms that name a practice or an earlier agreement count: "你不是已经修好了吗" asks about a
 * status, "你不是说能跑通吗" about a claim, and "你为什么不用 pnpm" may be a real question. */
const REPROACH = /你不是(?:一直|每次|总是|应该|该|用|按|走|通过)|我(?:不是|早就|之前不是)说过|说过多少次|不是说好/gu;
/** "你不是用 npm 装的吗？" asks how something was done, like "你不是说能跑通吗" asks about a claim. */
const HOW_DONE = /了|过|的(?=[吗呢啊吧]?\s*$)/u;
/** The same reproach in English: "Aren't you supposed to use a subagent for independent review?",
 * "Didn't I tell you not to use sed?", "I've already told you …", "How many times do I have to say
 * it …". As in Chinese, a question about a status, a claim or a fact is not one: "Didn't you already
 * fix this?", "Didn't you say it works?", "How many times did I run this?", "Don't you usually need
 * to restart?", "Aren't you done yet?". */
const REPROACH_EN = /\b(?:didn['’]?t|did not) (?:I|we) (?:tell|ask|say|agree|decide)\b|\bI(?:['’]ve| have)? already (?:told|asked) you\b|\bI(?:['’]ve| have) (?:told|asked) you\b|\bhow many times (?:do I (?:have to|need to|must) |must I |have I )(?:say|tell|ask|repeat|remind|said|told|asked|repeated|reminded)\b|\b(?:aren['’]?t|weren['’]?t) you supposed to\b|\b(?:are|were) you not supposed to\b|\bwe (?:agreed|decided) (?:to|that|on)\b/giu;
/** A reproach about an earlier step of the same task is not a standing rule: "Didn't I ask you to fix
 * line 3?", "Didn't we agree to back up first?", "我不是说过这次先别提交吗". */
const STEP_ZH = /这次|这里|刚才|第\s*\d+\s*行/u;
const STEP_EN = /\b(?:first|this time|for now|yet|here|right now|line \d+|this (?:file|function|line|step|PR|commit|branch))\b/iu;
function reproached(text: string): boolean {
 const clause = (at: number) => { const rest = text.slice(at); const end = rest.search(/[.!?。！？\n]/u); return end < 0 ? rest : rest.slice(0, end); };
 for (const m of text.matchAll(REPROACH)) {
  const rest = clause(m.index + m[0].length);
  if ((/^你不是(?:用|按|走|通过)$/u.test(m[0]) && HOW_DONE.test(rest)) || STEP_ZH.test(rest)) continue;
  return true;
 }
 for (const m of text.matchAll(REPROACH_EN)) if (!STEP_EN.test(clause(m.index + m[0].length))) return true;
 return false;
}
const IMPERATIVE = /(?:^|[.!?。！？]\s*)(?:please\s+)?remember\b|记住|更正|纠正|以后|不要/iu;
/** The English counterparts of the 以后 / 不要 cues above, which had none: a user writing
 * "From now on use conventional commits." or "Never commit generated files." was stating exactly
 * what 以后 / 不要 state, and nothing was captured.
 *
 * EVERY alternative is anchored to a sentence start, because position is the only thing separating
 * a standing rule from a question about one, and an unanchored phrase is a question in disguise:
 * "Do you think this API will work in the future?" and "We'll deal with it in future releases."
 * state no rule, and matching them would spend a paid call AND override the recall-question gate.
 * "in (the) future" stays, behind the same anchor: as a sentence opener it is the plain-English
 * 以后 ("In the future, always run the tests before committing."), and mid-sentence it is ordinary
 * prose ("in future versions"), so the anchor is what decides, not the phrase. A trailing
 * "…from now on" is therefore missed rather than guessed at; that is the same direction the rest
 * of this recognizer errs in.
 *
 * The bare imperatives additionally refuse a following pronoun: "Don't use sed." is a rule,
 * "Don't you think we should refactor?" and "Don't we need a changelog?" are questions that merely
 * start with the same word. Both apostrophes are accepted, because a phone or editor autocorrects
 * "don't" to "don’t" and dropping that would silently lose exactly what this cue exists to catch.
 *
 * This widens which sentences are recognized, not what is stored: every capture still goes through
 * the same extraction, quality and privacy path. */
const DIRECTIVE = /(?:^|[.!?。！？\n]\s*)(?:please\s+)?(?:(?:always|never(?!\s+mind\b)|don['’]?t|do not)(?!\s*[,，]?\s*(?:you|we|i|they|he|she|it)\b)\b|(?:from now on|going forward|in (?:the )?future)\b)/iu;
const DIRECTIVES = new RegExp(DIRECTIVE.source, `${DIRECTIVE.flags}g`);
/** The bare imperatives above are also how ordinary one-off instructions begin. A cue sentence
 * that limits itself to the step at hand — "Don't worry about the tests for now, just make it
 * compile.", "Do not run the migration, I just want to see the plan.", "Don't commit yet." — states
 * an instruction, not a rule, and storing it as a standing preference is exactly the false memory
 * a weaker model will then act on. These are looked for after the cue, inside its own sentence.
 * An opener that says in its own words that it is durable ("from now on", "going forward", "in the
 * future") is not cancelled by them: there "just" means "only", not "this once". */
const ONE_OFF = /\b(?:for now|for this|this time|just|yet)\b/iu;
/** `here`, `right now` and `like this` point at the step at hand ("Don't use sed here", "Do not push to
 * main right now", "Don't write it like this"). `like this:` introduces the rule's own example ("Always
 * format dates like this: YYYY-MM-DD"), and a scope word says what `here` means ("Never commit dist
 * here in this repo"), so neither is cancelled. */
const AT_HAND = /\b(?:here|right now|like (?:this|that)(?!\s*[:：]))\b/iu;
const DURABLE_OPENER = /\b(?:from now on|going forward|in (?:the )?future)\b/iu;
/** Whether the text states a standing rule by a DIRECTIVE cue. Position separates a rule from a
 * question about one, but it does not make a question a rule: a text that ends in a question mark
 * is a question whatever word it opened with ("Never seen this error before, what is it?",
 * "Always the same stack trace when I run it. Why?"), so no cue may override the question gates. */
function directive(text: string): boolean {
 if (/[?？]\s*$/u.test(text)) return false;
 for (const match of text.matchAll(DIRECTIVES)) {
  if (DURABLE_OPENER.test(match[0])) return true;
  const rest = text.slice(match.index + match[0].length);
  const end = rest.search(/[.!?。！？\n]/u);
  const own = end < 0 ? rest : rest.slice(0, end);
  if (!ONE_OFF.test(own) && (!AT_HAND.test(own) || SCOPE_EN.test(own))) return true;
 }
 return false;
}

/** A bounded intent recognizer, not a general semantic classifier. A stated preference
 * or project requirement may precede a question asking for feedback. Mere questions,
 * examples and one-off execution requests are not new durable requirements. */
export function learningIntent(text: string): { learn: boolean; reason: string } {
 const clean = text.trim();
 if (!clean || /^(?:[>`"“「]|(?:例如|举例|假设|如果我说|example\b|suppose\b|if I say\b))/iu.test(clean)) return { learn: false, reason: 'quoted-or-example' };
 const directed = directive(clean), reproach = reproached(clean);
 if (isRecallQuestion(clean) && !IMPERATIVE.test(clean) && !directed && !reproach) return { learn: false, reason: 'recall-question' };
 const declaration = /(?:^|[。.!?\n]\s*)(?:(?:我|我们)(?:比较|最|更|主要|特别)?(?:在意|看重|喜欢|不喜欢|偏好|倾向于|决定采用|决定使用)|(?:(?:我的|我们的)?(?:本|这个)?项目的?|我的|我们的)(?:核心)?(?:需求|要求|目标|优先级)\s*(?:是|为|[:：])|(?:I|we)\s+(?:care about|value|like|dislike|want to prioritize|decided to use|decided to adopt)\s+|(?:my|our)\s+(?:priorities|requirements|preferences|goals)\s+(?:are|include)\s+|(?:our|this)\s+(?:project|system)\s+(?:must|needs to|should)\s+)([^\n]+)/iu.exec(clean);
 if (declaration && declaration[1].trim().length >= 1 && !/^(?:什么|哪些|哪种|是否|怎么|如何|what\b|which\b|whether\b)/iu.test(declaration[1].trim())
  && !/^(?:这个|那个|这些|那些|它|this|that|it)[。.!?？]*$/iu.test(declaration[1].trim())) return { learn: true, reason: 'stated-requirement' };
 const durable = /(?:^|[。.!?\n]\s*)(?:我|我们)(?:希望|要求|需要|想要)([^。.!?\n]+)/u.exec(clean);
 if (durable && /项目|系统|长期|以后|默认|每次|总是|功能|需求|优先|自动/u.test(durable[1])
  && !/^(?:什么|哪些|是否|怎么|如何)/u.test(durable[1].trim())) return { learn: true, reason: 'stated-requirement' };
 if (!IMPERATIVE.test(clean) && !directed && !reproach && /[?？]\s*$/u.test(clean)
  && /^(?:你|请问|如何|怎么|为什么|是否|什么|当前|我是否|我应该|what\b|how\b|why\b|should\b|can\b|do\b)/iu.test(clean)) return { learn: false, reason: 'question' };
 if (EXPLICIT.test(clean) || directed || reproach || (STEERING.test(clean) && OUTLIVES_STEP.test(clean))
  || (STEERING_EN.test(clean) && OUTLIVES_STEP_EN.test(clean))) return { learn: true, reason: 'explicit-cue' };
 if (STEERING.test(clean) || STEERING_EN.test(clean)) return { learn: false, reason: 'one-off-instruction' };
 return { learn: false, reason: 'no-learning-intent' };
}
export function learningCue(text: string): boolean { return learningIntent(text).learn; }

/** A message without the blocks and quotes pasted into it: there the words belong to something else. */
export const withoutPasted = (text: string): string => text.replace(/```[\s\S]*?(?:```|(?![\s\S]))|^[^\S\n]*~~~[\s\S]*?(?:^[^\S\n]*~~~|(?![\s\S]))/gmu, '\n').replace(/^\s*>.*$/gmu, '');
/** Words by which a person says that something is now otherwise than before: a choice changed, changed back or dropped. */
const CHANGED = new RegExp([
	String.raw`[改换切][用回到成走为]|[，,\s]改\s*(?:周|每|[\da-z])|用回|[回转]到|改主意|主意[改变]|还是(?:用|走|按|回|要|得|跑|放|\s*[\da-z])|还是(?:更|比较)?(?:习惯|喜欢|偏好|想用)|还是[^，。,.]{1,24}(?:吧|好(?![看用像奇不]))|[不别](?:要)?再?(?:用|走|按|跑|放)[^，。,.]{0,24}了|(?:别|不要|不)再|不用再|统一(?:用|走|按|成)|(?:优先|只)用|(?:现在|目前|如今)(?:统一|[^，。,.]{0,12}?(?:改|用|走))|从(?:今|现在|明|本周|这周|下周|下个?月)[^，。,.]{0,3}(?:起|开始)|今后|往后|就(?:用|按|走)[^，。,.]{1,24}(?:吧|了)|决定(?:用|走|按|改|换|是|了)?|定(?:了|为|在|成)|以[^，。,.]{1,24}为准|取消|作废|搬到|迁到|挪到|升到|降到`,
	String.raw`\b(?:switch(?:ed|ing)?|mov(?:e|ed|ing)|migrat(?:e|ed|ing)|chang(?:e|ed|ing)|go(?:ing)?|went|revert(?:ed|ing)?|back)\s(?:\S+\s){0,6}?(?:to|over)\b|\b(?:we|i)(?:['’](?:re|m)|\s(?:are|am))\sback\son\b|\bchanged\s(?:my|our)\sminds?\b|\b(?:use|using|run|runs|stick\swith|stay\swith|keep)\b[^.!?\n]{1,60}\b(?:again|instead|now|from\snow\son|going\sforward|after\sall)\b|\b(?:no\s(?:longer|more)|any\s?more|not\sany\slonger|stop(?:ped)?\s\w+ing|drop(?:ped)?|(?:i|we)(?:['’]ve|\shave)?\s(?:decided|settled|agreed)|now\s(?:on|use|uses)|now,?\snot|from\s(?:(?:now|here|today|this\spoint)\son|today)|going\sforward|after\sall|let['’]?s\s(?:use|go|stick|stay|keep)|(?:we|i)\s(?:now\s)?use)\b`,
	String.raw`\b(?:we['’]re|we\sare\son|we\sgo)\b[^.!?\n]{1,40}\bnow\b`,
].join('|'), 'iu');
/** What limits it to the step at hand, or only tries it out. */
const THIS_ONCE = /这次|这一次|这回|这一?步|这里|这段|这行|这个(?:文件|函数|脚本|分支|提交|测试|命令|例子)|刚才|临时|暂时|(?<![优首原预事])先(?!前|后)|试(?:试|一下|一试|下|着|用|跑)|一下|(?:第\s*\d+\s*行)|(?<!从)今天(?!起|开始)|\b(?:for now|for this|this (?:time|once|one|file|function|script|branch|commit|test|step|line|command)|temporar(?:y|ily)|just(?!\s(?:switched|moved|migrated|changed|decided|dropped|agreed))|yet|(?<!\b(?:we|our)\b[^,.]*)here(?!\son\b)|right now|try(?:ing)?|first|(?<!from\s)today|quick(?:ly)?|until|while)\b/iu;
/** What limits the whole sentence, wherever it stands. */
const A_WHILE = /这次|这一次|这回|刚才|临时|暂时|先这[样么]|试(?:试|一下|一试|下|着|用|跑)|\b(?:for now|for this|this (?:time|once)|temporar(?:y|ily)|try(?:ing)?|until|while)\b/iu;
/** An order to change something ("把端口改成 7444", "change the port to 7444"). Most are an edit in the work at hand; one that names
 * something the person laid down may change that (`asksToChange`). */
const ORDER = /把[^，。,.]{1,40}[改换设调挪移][成为到回]|^\s*(?:please\s+)?(?:change|move|rename|set|turn|convert)\b/iu;
/** What may be a change ("发版改周四了", "we release on Thursdays now") and as often tells how the work goes ("现在报错了"): it is asked
 * about only if it names something the person laid down. */
const HINT = new RegExp([
	String.raw`[改换](?!了?\s*[。！!]?$)(?![好完掉个一动])|变(?:成|为|到)|[升降搬迁挪提延推调][^，。,.\s]?[到去成]|[装做写]成|用(?![完户例法途过]|不了|一下)|统一|一律|全都|都上|走\s*[a-z\d]|为主|已经是|(?:现在|目前|如今)(?![^，。,.]*吧\s*$)|新的?[^，。,.]{1,8}[是为]|可以[^，。,.]{1,8}了|别[^，。,.]{1,8}了|不再?[用走跑放写]`,
	String.raw`^\W*(?:we|our|i|the|[a-z]+s)\b[^.!?\n]*\b(?:now|nowadays|these\sdays)\b|\b(?:is|are|go(?:es)?|lives?|happens?|runs?\son|listens\son)\b[^.!?\n]{1,40}\bnow\b|\b(?:now,?\s(?:we|our|i|the)|now\s(?:is|are|runs?)|(?:is|are)\snow|no\s(?:longer|need)|new\s(?:\S+\s){1,2}(?:is|are)|(?:is|are)\sfine|can\sbe\b[^.!?\n]*\bnow|(?:ditch|replac|swap|upgrad|push|chang|rebuil|mov)(?:ed|ped|t))\b`,
].join('|'), 'iu');
/** What is done and over with the step, whatever it names: a place in the code or on the page, a command to run. */
const EDIT = /^\s*(?:please\s+)?(?:go\sto|run)\b|第.{1,6}[行段节页]|[里中内]的|变量|函数|方法|参数|按钮|颜色|标题|图[片标]?|表格|这|那|文件|注释|字[体号]|类型|\b(?:lines?|functions?|variables?|methods?|arguments?|params?|buttons?|colou?rs?|headings?|comments?|loops?|files?|in\sthe|in\sthis|in\sthat|this|that|it)\b/iu;
/** What leaves it open, or says that somebody else said or did it. */
const NOT_THEIRS = /如果|假如|要是|万一|要不要|是不是|能不能|可不可以|是否|或许|也许|可能|考虑|建议|听说|据说|哪[个些种里]|多少|为什么|(?:成|是|用)什么|怎么[写改做用办]|(?:他|她|他们|同事|老板|客户|文档|官方|网上|有人|对方)[^，。,.]{0,8}(?:说|写|讲|提|要求|让|推荐)|(?:报错|日志)(?:信息)?[里中上]?(?:说|写着|写的|提示|要求|让|推荐)|(?:他|她|他们|同事|客户|有人|对方|上游)[^，。,.]{0,8}[改换迁]|\b(?:if|whether|maybe|perhaps|might|could|should (?:we|i)|can (?:we|i|you)|what about|how about|consider|suggest(?:s|ed|ion)?|recommend(?:s|ed)?|according to|(?:he|she|they|colleagues?|client|boss|someone)\s(?:\w+\s)?(?:says?|said|wants?|uses?|writes?|wrote|told|tells|switched|moved|went)|(?:docs?|documentation|readme|article|log|error)\s(?:\w+\s)?(?:says?|said|wants?|writes?|wrote|told|tells))\b/iu;
/** A command to run, not a choice ("go to the next test"). */
const RUN = /^\s*(?:please\s+)?(?:go\sto|run)\b/iu;
/** Where a change holds, when that is said ahead of it ("这个脚本里，改用 npm"). */
const AHEAD = /这一?步|这里|这段|这行|这个(?:文件|函数|脚本|分支|提交|测试|命令|例子)|(?<!从)今天(?!起|开始)|\b(?:(?:in|on|at) this|here(?!\son\b)|right now|(?<!from\s)today)\b/iu;
/** A sentence, or a clause of one, that asks. */
export const QUESTION = /[?？]\s*$|[吗呢么]\s*[。.]?\s*$/u;
/** A clause that asks about the change just named ("改用 pnpm，是不是更快"), unlike an errand after it ("看看能不能跑通"). */
const ASKS_OF_IT = /^[，,]\s*(?:(?:这样|那样?|你觉得|你看|你说|or|and)\s*)?(?:是不是|能不能|可不可以|会不会|行不行|好不好|对不对|要不要|是否|有没有必要|怎么样|如何|你觉得|你怎么看|(?:or\s)?(?:should|would|could|can|is|does|do)\s(?:we|i|you|it|that|this)|what do you|how about|or not)/iu;
/** What a sentence changes for good: the sentence as a whole, and each clause of it, for an errand often goes with a change
 * ("改回 npm，然后跑一下测试"). What stands ahead of a clause may limit it: a place, or a change for this once ("先改成 7444，再改回来"). */
const changesIn = (s: string): { clause: string; soFar: string }[] => {
	const parts = s.split(/(?=[，,])/u), once = (c: string) => THIS_ONCE.test(c) && (CHANGED.test(c) || ORDER.test(c));
	return [...parts.slice(1).some((c) => ASKS_OF_IT.test(c)) ? [] : [{ clause: s, soFar: s }], ...parts.length < 2 ? [] : parts.map((clause, i) => ({ clause, soFar: parts.slice(0, i + 1).join('') }))
		.filter((_, i) => !parts.slice(0, i).some((c) => AHEAD.test(c) || once(c)) && !ASKS_OF_IT.test(parts[i + 1] ?? ''))]
		.filter(({ clause, soFar }) => !THIS_ONCE.test(clause) && !QUESTION.test(clause) && !NOT_THEIRS.test(soFar));
};
/** Whether the person says in a sentence of their own that something is otherwise from now on, though no cue marks it as lasting
 * (`learningIntent`). Whether it lasts is for the model to judge: this only keeps out what plainly does not, so that a passing
 * remark costs no call. A pasted block, a quote and a long message are not read: there the words belong to something else.
 * `order`: they only tell the agent to change it. `hint`: it may as well tell how the work goes ("the build is red now"). Either says so of a
 * record only if it names what that one is about; and a hint by itself, with no model to judge it, says nothing (`refused.ts`). */
export function changeOfMind(text: string): "said" | "order" | "hint" | undefined {
	const own = withoutPasted(text.trim());
	if (own.length > MAX_CHANGE_CHARS || learningIntent(own).reason === 'quoted-or-example') return undefined;
	const open = own.split(/(?<=[。！？!?;；\n])|(?<=\.)\s/u).filter((s) => !QUESTION.test(s) && !A_WHILE.test(s)).flatMap(changesIn);
	if (open.some(({ clause }) => CHANGED.test(clause) && !ORDER.test(clause) && !RUN.test(clause))) return "said";
	const named = open.filter(({ soFar }) => !EDIT.test(soFar));
	if (named.some(({ clause }) => ORDER.test(clause))) return "order";
	return named.some(({ clause }) => HINT.test(clause)) ? "hint" : undefined;
}
/** The sentences of a message that may say of something how it is from now on: not a question, nor what is for this once, a command to run or what others say. Whether one does is for
 * a model to judge, when something else says that the thing has changed (`MemoryStore.hear`). */
export const statedIn = (text: string): string[] => text.split(/(?<=[。！？!?;；\n])|(?<=\.)\s/u).filter((s) => s.trim() && !QUESTION.test(s) && !NOT_THEIRS.test(s) && !RUN.test(s) && !A_WHILE.test(s.replace(/刚才/gu, '')));
/** A message longer than this, without what is pasted into it, holds more than what the person says. */
export const MAX_CHANGE_CHARS = 400;
