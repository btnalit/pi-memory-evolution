import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { aliasRequests, MemoryStore } from './memory-store.ts';
import { evolve, parseClaims } from './evolution.ts';
import { MAX_CLAIM_CHARS, MIN_CLAIM_CHARS } from './extractor.ts';
import { ALIAS_ENTRY_TOKENS, MAX_ALIAS_RECORDS, MAX_CANDIDATES, MAX_OUTPUT_BYTES, MAX_OUTPUT_TOKENS, MAX_SEARCH_TERMS, RELATED_CONTAINMENT, estimateTokens } from './limits.ts';
import { estimatedCost, type CallOptions } from './processing-state.ts';
import { features, mentions, specific } from './search.ts';
import { memoryQuality } from './quality.ts';
import { retrieveMemories } from './retriever.ts';
import { openWork, statusTag } from './versions.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

test('valid JSON claims; rejects extra actions, excessive output and unsupported kinds',()=>{
	assert.deepEqual(parseClaims('```json\n{"memories":[]}\n```'),[]);
	for(const value of ['{"memories":[{"kind":"shell","content":"rm -rf"}]}','{"memories":[{"kind":"fact","content":"valid fact","command":"bash"}]}','{"memories":null}','not json',JSON.stringify({memories:Array.from({length:17},()=>({kind:'fact',content:'valid fact'}))})])assert.throws(()=>parseClaims(value));
});
/** A host with a selected model: evolve() declines to claim a source without one (review F4). */
const host={model:{provider:'fake',id:'model'}} as unknown as ExtensionContext;
async function using(fn:(store:MemoryStore)=>Promise<void>){const dir=mkdtempSync(join(tmpdir(),'pme-evolve-'));const store=new MemoryStore(dir);try{store.capture({id:'s1',scope:'/project',kind:'summary',content:'## Critical Context\n- Database uses SQLite.',createdAt:new Date().toISOString()});await fn(store);}finally{store.close();rmSync(dir,{recursive:true,force:true});}}
test('automatically applies valid model output, no approval and one call per source',()=>using(async(store)=>{
	let calls=0;
	const complete:CompleteMemory=async(_ctx,system,input)=>{calls++;assert.match(system,/historical DATA/);assert.match(input,/SQLite/);
		// The claim bounds are interpolated: a plain string literal would ship '${...}' to the model.
		assert.match(system,new RegExp(`each ${MIN_CLAIM_CHARS}-${MAX_CLAIM_CHARS} characters`));assert.ok(!system.includes('${'));return {model:'active/model',text:'{"memories":[{"kind":"fact","content":"Database has local storage."}]}'};};
	assert.equal(await evolve(store,'s1',host,AbortSignal.timeout(1000),complete),true);
	assert.equal(await evolve(store,'s1',host,AbortSignal.timeout(1000),complete),false);
	assert.equal(calls,1);assert.equal(store.readMemories().length,2);assert.match(store.history()[0].reason,/active\/model/);
}));
// Dreaming merges or rewrites a state only when it starts with a status tag (dream-contract filedAs),
// and on one real store the model in use left it off 29 of 30 states. The prompt now names it, and
// every example it gives is a tag dreaming reads, the three open ones as open work.
test('the learning prompt asks every state for the status tag dreaming reads',()=>using(async(store)=>{
	let system='';
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async(_ctx,s)=>{system=s;return {model:'test',text:'{"memories":[]}'};});
	const named=/A project_state starts with its status in square brackets, such as ([^;]+);/u.exec(system)?.[1];
	assert.ok(named,'the prompt names the leading status');
	const examples=[...named!.matchAll(/\[[^\]]+\]/gu)].map((m)=>`${m[0]} Atlas release notes`);
	assert.deepEqual(examples.map((e)=>statusTag(e)),['done','in_progress','pending','blocked']);
	assert.deepEqual(examples.map((e)=>openWork(e)),[false,true,true,true]);
	assert.match(system,/No other kind starts with one\./u);
}));
test('large valid bilingual output fits the new byte budget while oversized output is rejected',()=>{
	const text=JSON.stringify({memories:Array.from({length:16},()=>({kind:'fact',content:'中'.repeat(480),searchTerms:Array.from({length:8},(_,i)=>`关键词${i}`+'中'.repeat(20))}))});
	assert.ok(Buffer.byteLength(text)>24000);assert.equal(parseClaims(text).length,16);
	// Record aliases have their own room beside the claims, so a reply that fills both still fits.
	const terms=Array.from({length:MAX_SEARCH_TERMS},(_,i)=>`别名${i}`+'中'.repeat(30));
	const both=JSON.stringify({...JSON.parse(text),aliases:Object.fromEntries(Array.from({length:MAX_ALIAS_RECORDS},(_,i)=>[`m${String(i).padStart(23,'0')}`,terms]))});
	assert.ok(Buffer.byteLength(both)>Buffer.byteLength(text)+MAX_ALIAS_RECORDS*700);assert.equal(parseClaims(both).length,16);
	assert.throws(()=>parseClaims(' '.repeat(MAX_OUTPUT_BYTES+1)),(e:any)=>e.code==='invalid_output'&&e.diagnostic.reason==='output_too_large');
});
test('provider, parse and transaction failures have distinct persisted categories',()=>using(async(store)=>{
	// A pinned record is withheld from the model altogether, so a reply that names one can only be
	// naming an id it was never shown: the model's own mistake, correctable as unknown_replaces. The
	// store's own refusals — here, output that still redacts to a placeholder — stay write_rejected.
	const pinned=store.readMemories()[0];store.act(pinned.id,'pin');
	const replacePinned=async(_ctx:unknown,_system:unknown,input:string)=>{assert.deepEqual(JSON.parse(input).existing,[],'a pinned record is never offered');return {model:'test',
		text:JSON.stringify({memories:[{kind:'fact',content:'Database uses PostgreSQL.',replaces:JSON.parse(input).existing[0]?.id??'unknown'}]})};};
	for(const [complete,code,reason] of [
		[async()=>{throw new Error('private-secret');},'provider',undefined],
		[async()=>({model:'test',text:'bad JSON'}),'invalid_output','json_syntax'],
		[replacePinned,'invalid_output','unknown_replaces'],
		[async()=>({model:'test',text:'{"memories":[{"kind":"fact","content":"Database password: hunter2 is in the vault."}]}'}),'write_rejected',undefined],
	] as const){
		await assert.rejects(evolve(store,'s1',host,AbortSignal.timeout(1000),complete,true),(error:any)=>error.code===code&&(reason===undefined||error.diagnostic.reason===reason));
		assert.match(store.status(),new RegExp(code));assert.ok(!store.status().includes('private-secret'));assert.ok(!store.status().includes('hunter2'));
	}
}));
test('invalid completion never partially applies changes; local fallback remains',()=>using(async(store)=>{
	await assert.rejects(evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>({model:'test',text:'not JSON'})));
	assert.equal(store.readMemories().length,1);assert.match(store.status(),/failed=1/);
}));
test('abort bounds providers that ignore AbortSignal and prevents late writes',()=>using(async(store)=>{
	let finish: ((result:{model:string;text:string})=>void) | undefined;
	const controller=new AbortController();
	const pending=evolve(store,'s1',host,controller.signal,()=>new Promise((resolve)=>{finish=resolve;}));
	controller.abort();await assert.rejects(pending);
	finish!({model:'late',text:'{"memories":[{"kind":"fact","content":"Late invented fact."}]}'});
	await new Promise((resolve)=>setImmediate(resolve));assert.equal(store.readMemories().length,1);
}));

test('the output correction note follows the actual previous failure, not a cumulative counter',()=>using(async(store)=>{
	const prompts:string[]=[];
	const ok:CompleteMemory=async(_ctx,system)=>{prompts.push(system);return {model:'test',text:'{"memories":[]}'};};
	const bad=(text:string):CompleteMemory=>async(_ctx,system)=>{prompts.push(system);return {model:'test',text};};
	const ctx=host, signal=()=>AbortSignal.timeout(1000);
	// A protocol failure earns one correction note carrying the fixed rule that failed, never the failed output.
	await assert.rejects(evolve(store,'s1',ctx,signal(),bad('{"memories":[{"kind":"fact"}]}'),true));
	await assert.rejects(evolve(store,'s1',ctx,signal(),bad('still not JSON'),true));
	assert.match(prompts.at(-1)!,/OUTPUT CORRECTION/);
	assert.match(prompts.at(-1)!,/content_type|memories\[0\]/);
	assert.ok(!prompts.at(-1)!.includes('{"memories":[{"kind":"fact"}]}'),'the failed output is never echoed back');
	// A later transport failure must not keep asserting that the previous attempt failed validation.
	await assert.rejects(evolve(store,'s1',ctx,signal(),async()=>{throw new Error('offline');},true));
	await evolve(store,'s1',ctx,signal(),ok,true);
	assert.ok(!prompts.at(-1)!.includes('OUTPUT CORRECTION'),'a provider error is not an output-validation failure');
}));

// Replayed in 0.6.0: a progress update appending to a long state came back at 1,232 characters, was
// told only "content_length", and the correction came back at 1,262. The note now says which way.
test('a length correction says how long the claim was and which way to fix it, never what it said',()=>using(async(store)=>{
	const prompts:string[]=[];
	const long='Atlas '+'x'.repeat(MAX_CLAIM_CHARS+30);
	await assert.rejects(evolve(store,'s1',host,AbortSignal.timeout(1000),async(_ctx,system)=>{prompts.push(system);
		return {model:'test',text:JSON.stringify({memories:[{kind:'fact',content:long}]})};}),
		(error:any)=>error.diagnostic.reason==='content_length'&&error.diagnostic.actual===long.length);
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async(_ctx,system)=>{prompts.push(system);return {model:'test',text:'{"memories":[]}'};},true);
	assert.match(prompts[1]!,new RegExp(`it was ${long.length} characters; each claim must be ${MIN_CLAIM_CHARS}-${MAX_CLAIM_CHARS}, so condense it`));
	assert.ok(!prompts[1]!.includes('x'.repeat(50)),'the rejected text is never echoed back');
	assert.match(prompts[0]!,/does not append to the old text/);
}));

// The reviewer defect this pins: reserving less than the request permits lets a payload be packed
// that leaves no room for the reply the provider was asked to allow, so the provider rejects the whole
// call and cools the route for an hour; and it admits a call under `dailyEstimatedUsd` as cheaper than
// it may actually bill. Whatever ceiling the adapter sends, the caller must reserve the same number.
test('the reply budget reserved locally is exactly the ceiling the request will carry',()=>using(async(store)=>{
	const seen:(undefined|{outputTokens?:number})[]=[];
	const begin=store.beginEvolution.bind(store);
	(store as unknown as {beginEvolution:unknown}).beginEvolution=(...args:Parameters<typeof begin>)=>{seen.push(args[5]);return begin(...args);};
	const complete:CompleteMemory=async()=>({model:'active/model',text:'{"memories":[]}'});
	const cost={input:1,output:2,cacheRead:1,cacheWrite:1};
	const ctx=(maxTokens?:number,contextWindow=400000)=>({model:{provider:'p',id:'m',cost,contextWindow,...(maxTokens===undefined?{}:{maxTokens})}}) as unknown as ExtensionContext;

	await evolve(store,'s1',ctx(64000),AbortSignal.timeout(1000),complete);
	assert.equal(seen.at(-1)?.outputTokens,64000,'a declared ceiling must be reserved in full, not clamped');

	store.capture({id:'s2',scope:'/project',kind:'summary',content:'## Critical Context\n- Cache uses Redis.',createdAt:new Date().toISOString()});
	await evolve(store,'s2',ctx(undefined),AbortSignal.timeout(1000),complete);
	assert.equal(seen.at(-1)?.outputTokens,MAX_OUTPUT_TOKENS,'a model declaring no ceiling falls back to the contract worst case');

	// The same number must bound the payload: a ceiling that cannot fit beside the input is refused
	// here, before a paid call, instead of by the provider afterwards.
	store.capture({id:'s3',scope:'/project',kind:'summary',content:'## Critical Context\n- Queue uses NATS.',createdAt:new Date().toISOString()});
	await assert.rejects(evolve(store,'s3',ctx(19000,20000),AbortSignal.timeout(1000),complete),
		(error:{code?:string})=>error.code==='context_limit');
}));

// 182 of the 1,354 entries in Pi 0.85.1's model catalog declare maxTokens === contextWindow — every
// first-party Mistral, Moonshot and xAI model among them. That is the catalog's convention for "may
// use the whole window", not a usable ceiling: reserved in full it left no room for any input, so
// every attempt on those models failed locally as context_limit, cooled the model for an hour and
// spent one of the source's four calls, without a request ever having been sent.
test('a model declaring its whole window as its ceiling is treated as declaring none, and is actually called',()=>using(async(store)=>{
	const seen:(undefined|{outputTokens?:number})[]=[];
	const begin=store.beginEvolution.bind(store);
	(store as unknown as {beginEvolution:unknown}).beginEvolution=(...args:Parameters<typeof begin>)=>{seen.push(args[5]);return begin(...args);};
	let calls=0;
	const complete:CompleteMemory=async()=>{calls++;return {model:'mistral/devstral-latest',text:'{"memories":[]}'};};
	const whole={model:{provider:'mistral',id:'devstral-latest',contextWindow:262144,maxTokens:262144}} as unknown as ExtensionContext;
	assert.equal(await evolve(store,'s1',whole,AbortSignal.timeout(1000),complete),true);
	assert.equal(calls,1,'the provider must actually be asked');
	assert.equal(seen.at(-1)?.outputTokens,MAX_OUTPUT_TOKENS,'nothing is sent as a ceiling, so the contract worst case is what is reserved');
	assert.match(store.status(),/done=1/);
	assert.ok(!store.status().includes('context_limit'));
}));

// MAX_OUTPUT_TOKENS is every claim at its character cap. A reply asked to give aliases may add an id
// and a full term set for each record asked, which a model sent no ceiling may well write: counted
// nowhere, a tight window could be packed with no room for them, and the spend estimate understated
// the reply. Each test starts from what a roomy window sent, then sets a window exactly at the
// boundary the reserve should draw. Every call but the last fails, so the source can be retried.
const SLACK=400;
const tight=(contextWindow:number,maxTokens?:number,cost?:object)=>({model:{provider:'p',id:'m',contextWindow,...(maxTokens===undefined?{}:{maxTokens}),...(cost?{cost}:{})}}) as unknown as ExtensionContext;
/** What the model is sent for `id` on `ctx`; the call then fails, unless `reply` answers it. */
async function sent(store:MemoryStore,id:string,ctx:ExtensionContext,reply?:(payload:any)=>object){
	let system='',payload:any;
	const done=evolve(store,id,ctx,AbortSignal.timeout(1000),async(_ctx,s,input)=>{system=s;payload=JSON.parse(input);
		if(!reply)throw new Error('provider down');return {model:'p/m',text:JSON.stringify(reply(payload))};},true);
	if(reply)await done;else await assert.rejects(done,(e:{code?:string})=>e.code==='provider');
	return {payload,prompt:estimateTokens(system)};
}
/** Tokens the payload costs with the first `aliases` records asked and the first `shown` candidates. */
const payloadTokens=(payload:any,aliases:number,shown=payload.existing.length)=>estimateTokens(JSON.stringify({...payload,
	existing:payload.existing.slice(0,shown),aliasesFor:aliases?payload.aliasesFor.slice(0,aliases):undefined}));
/** A summary that files MAX_ALIAS_RECORDS drafts, shown beside one older draft: the full count is asked. */
async function aliasScenario(fn:(store:MemoryStore,dir:string)=>Promise<void>){
	const dir=mkdtempSync(join(tmpdir(),'pme-reserve-'));const store=new MemoryStore(dir);
	try{
		store.capture({id:'old',scope:'/project',kind:'summary',content:'## Critical Context\n- Database uses SQLite for every table.',createdAt:new Date(Date.now()-60_000).toISOString()});
		store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:new Date().toISOString(),
			content:'## Critical Context\n'+Array.from({length:MAX_ALIAS_RECORDS},(_,i)=>`- Database uses SQLite for table t${i}.`).join('\n')});
		await fn(store,dir);
	}finally{store.close();rmSync(dir,{recursive:true,force:true});}
}

test('a model sent no ceiling reserves room for each record its reply is asked to alias, and gives up aliases before any record shown',()=>aliasScenario(async(store)=>{
	const {payload:roomy,prompt}=await sent(store,'s2',tight(400000));
	const asked=roomy.aliasesFor as string[];
	assert.equal(asked.length,MAX_ALIAS_RECORDS,'fixture: the full count is asked');
	assert.ok(roomy.existing.length>MAX_ALIAS_RECORDS,'fixture: an older draft is shown beside this source\'s own');
	// Exactly enough room for the claims and half the aliases: the other half is not asked, and every
	// candidate the roomy call showed is still shown.
	const half=MAX_ALIAS_RECORDS/2;
	const {payload}=await sent(store,'s2',tight(payloadTokens(roomy,half)+MAX_OUTPUT_TOKENS+half*ALIAS_ENTRY_TOKENS+prompt+SLACK),
		()=>({memories:[],aliases:{[asked[0]]:['SQLite','数据库'],[asked[half]]:['SQLite','数据库']}}));
	assert.deepEqual(payload.aliasesFor,asked.slice(0,half),'the last asked go first, so this source\'s own drafts keep theirs longest');
	assert.equal(payload.existing.length,roomy.existing.length,'no candidate is cut while an alias request can go instead');
	// What is asked and what is taken cannot drift apart: a record past the cut takes nothing.
	const after=new Map(store.readMemories().map(m=>[m.id,m]));
	assert.deepEqual(after.get(asked[0])!.searchTerms,['SQLite','数据库']);
	assert.ok(!after.get(asked[half])!.searchTerms?.length,'a record the reply was no longer asked about takes no aliases');
}));

test('a tight window drops every alias request before cutting a candidate, and still refuses what cannot fit',()=>aliasScenario(async(store)=>{
	const {payload:roomy,prompt}=await sent(store,'s2',tight(400000));
	const shown=roomy.existing.length;
	// No alias asked and one candidate fewer: the payload this call had before aliases existed.
	const {payload}=await sent(store,'s2',tight(payloadTokens(roomy,0,shown-1)+MAX_OUTPUT_TOKENS+prompt+SLACK));
	assert.equal(payload.aliasesFor,undefined,'no alias is asked while a candidate has to go');
	assert.equal(payload.existing.length,shown-1);
	// One token short of the source alone: refused before a paid call, as it always was.
	await assert.rejects(evolve(store,'s2',tight(payloadTokens(roomy,0,0)+MAX_OUTPUT_TOKENS+prompt+SLACK-1),AbortSignal.timeout(1000),
		async()=>({model:'p/m',text:'{"memories":[]}'}),true),(error:{code?:string})=>error.code==='context_limit');
}));

test('a declared ceiling is the whole reserve, however many records the reply is asked to alias',()=>aliasScenario(async(store)=>{
	const maxTokens=8192;
	const {payload:roomy,prompt}=await sent(store,'s2',tight(400000,maxTokens));
	// Room for the full payload beside the declared ceiling and not a token more: every alias is still asked.
	const {payload}=await sent(store,'s2',tight(payloadTokens(roomy,MAX_ALIAS_RECORDS)+maxTokens+prompt+SLACK,maxTokens));
	assert.equal(payload.aliasesFor.length,MAX_ALIAS_RECORDS);
	assert.equal(payload.existing.length,roomy.existing.length);
	// One candidate short of that: a request costs only its id here, so the oldest candidate goes and
	// every alias stays, exactly as before this reserve existed.
	const shown=roomy.existing.length;
	const cut=await sent(store,'s2',tight(payloadTokens(roomy,MAX_ALIAS_RECORDS,shown-1)+maxTokens+prompt+SLACK,maxTokens));
	assert.equal(cut.payload.existing.length,shown-1);
	assert.equal(cut.payload.aliasesFor.length,MAX_ALIAS_RECORDS);
}));

test('a call that asks no record for aliases reserves exactly the claims, as before aliases existed',()=>using(async(store)=>{
	const draft=store.readMemories()[0];
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>({model:'p/m',text:JSON.stringify({memories:[],aliases:{[draft.id]:['SQLite','数据库']}})}));
	store.capture({id:'u',scope:'/project',kind:'user',createdAt:new Date(Date.now()+1000).toISOString(),content:'The database uses SQLite and I want it kept that way.'});
	const {payload:roomy,prompt}=await sent(store,'u',tight(400000));
	assert.equal(roomy.aliasesFor,undefined,'fixture: the only shown record already has aliases');
	assert.equal(roomy.existing.length,1,'fixture: it is shown');
	const exact=payloadTokens(roomy,0)+MAX_OUTPUT_TOKENS+prompt+SLACK;
	assert.equal((await sent(store,'u',tight(exact))).payload.existing.length,1,'the claims reserve alone, not a token more');
	assert.equal((await sent(store,'u',tight(exact-1))).payload.existing.length,0);
}));

test('the spend estimate counts alias room only for a model sent no ceiling, and only for the records asked',()=>aliasScenario(async(store,dir)=>{
	const cost={input:1,output:2,cacheRead:1,cacheWrite:1};
	const seen:{call?:CallOptions;source:any;candidates:any[];drafts?:true}[]=[];
	const begin=store.beginEvolution.bind(store);
	(store as unknown as {beginEvolution:unknown}).beginEvolution=(...args:Parameters<typeof begin>)=>{const run=begin(...args);if(run)seen.push({call:args[5],source:run.source,candidates:[...run.candidates],drafts:run.drafts});return run;};
	const reserved=()=>{const db=new DatabaseSync(join(dir,'memory.sqlite'),{readOnly:true});
		try{return Number((db.prepare("SELECT reserved_usd FROM model_calls WHERE source_id='s2' ORDER BY attempt DESC LIMIT 1").get() as any).reserved_usd);}finally{db.close();}};
	for(const [maxTokens,aliasTokens] of [[undefined,ALIAS_ENTRY_TOKENS],[64000,0]] as const){
		await sent(store,'s2',tight(400000,maxTokens,cost));
		const {call,source,candidates,drafts}=seen.at(-1)!;
		assert.equal(drafts,true,'fixture: its own drafts beside the older ones');
		assert.equal(call?.outputTokens,maxTokens??MAX_OUTPUT_TOKENS);
		assert.equal(call?.aliasTokens,aliasTokens,'room per alias only when no ceiling bounds the reply');
		const asked=aliasRequests({source,candidates}).length;
		assert.equal(asked,MAX_ALIAS_RECORDS,'fixture: the full count is asked');
		// With the paragraphs on that (K56, K68).
		const bytes=Buffer.byteLength(JSON.stringify(source))+950+700+candidates.reduce((sum,m)=>sum+Buffer.byteLength(JSON.stringify(m)),0);
		assert.ok(Math.abs(reserved()-estimatedCost(bytes,call,asked)!)<1e-12,'the recorded estimate is the one with the alias room');
		assert.ok(Math.abs(estimatedCost(bytes,call,asked)!-estimatedCost(bytes,call)!-asked*aliasTokens*cost.output/1e6)<1e-12);
	}
}));

test('a ceiling that reaches the window is reserved as no ceiling, in context and in the spend estimate',async()=>{await aliasScenario(async(store)=>{
	// The catalog's "may use the whole window" (maxTokens >= contextWindow, every first-party Mistral and
	// xAI model among them) sends nothing and bounds nothing, so the reply may hold the full alias map
	// exactly as for a model that declares no limit: same room asked, same candidates, same estimate.
	const {payload:roomy,prompt}=await sent(store,'s2',tight(400000));
	const half=MAX_ALIAS_RECORDS/2;
	const window=payloadTokens(roomy,half)+MAX_OUTPUT_TOKENS+half*ALIAS_ENTRY_TOKENS+prompt+SLACK;
	const none=(await sent(store,'s2',tight(window))).payload;
	assert.deepEqual(none.aliasesFor,roomy.aliasesFor.slice(0,half),'fixture: this window keeps half the aliases with no ceiling');
	for(const maxTokens of [window,window+1]){
		const {payload}=await sent(store,'s2',tight(window,maxTokens));
		assert.deepEqual(payload,none,`maxTokens ${maxTokens===window?'equal to':'above'} the window: the payload a model with no ceiling is sent`);
	}
});await aliasScenario(async(store,dir)=>{
	// A fresh store: the source above has spent its per-source calls.
	const cost={input:1,output:2,cacheRead:1,cacheWrite:1};
	const reserved=()=>{const db=new DatabaseSync(join(dir,'memory.sqlite'),{readOnly:true});
		try{return Number((db.prepare("SELECT reserved_usd FROM model_calls WHERE source_id='s2' ORDER BY attempt DESC LIMIT 1").get() as any).reserved_usd);}finally{db.close();}};
	await sent(store,'s2',tight(400000,undefined,cost));
	const noCeiling=reserved();
	await sent(store,'s2',tight(400000,MAX_OUTPUT_TOKENS,cost));
	assert.ok(Math.abs(noCeiling-reserved()-MAX_ALIAS_RECORDS*ALIAS_ENTRY_TOKENS*cost.output/1e6)<1e-12,'fixture: a real ceiling of the same size differs only by the alias room');
	for(const maxTokens of [400000,400001]){
		await sent(store,'s2',tight(400000,maxTokens,cost));
		assert.ok(Math.abs(reserved()-noCeiling)<1e-12,`maxTokens ${maxTokens===400000?'equal to':'above'} the window: the estimate of a model with no ceiling`);
	}
});});

// The same arithmetic counted every byte as a token. A 24 KB ASCII source is about 8,000 tokens,
// which fits a 20,000-token window beside a 4,000-token answer with room to spare; counted as 24,000
// tokens it did not, so the call was refused locally on a model that would have taken it.
test('context arithmetic counts tokens, not bytes, so a payload that fits is not refused unsent',()=>using(async(store)=>{
	const prose='The Atlas deployment checklist covers staging, canary and production rollout steps. '.repeat(280);
	assert.ok(Buffer.byteLength(prose)>20000&&Buffer.byteLength(prose)<32000,'the fixture must exceed the window in bytes yet stay inside the source cap');
	store.capture({id:'wide',scope:'/project',kind:'user',content:prose,createdAt:new Date().toISOString()});
	let calls=0;
	const complete:CompleteMemory=async()=>{calls++;return {model:'p/m',text:'{"memories":[]}'};};
	const tight={model:{provider:'p',id:'m',contextWindow:20000,maxTokens:4000}} as unknown as ExtensionContext;
	assert.equal(await evolve(store,'wide',tight,AbortSignal.timeout(1000),complete),true);
	assert.equal(calls,1);
	// The estimator stays conservative in both scripts: one token per CJK character, and no more than
	// three bytes per token elsewhere, so JSON punctuation and short identifiers are not undercounted.
	assert.equal(estimateTokens('中'.repeat(100)),100);
	assert.equal(estimateTokens('a'.repeat(300)),100);
	assert.equal(estimateTokens('中'.repeat(10)+'a'.repeat(30)),20);
	assert.ok(estimateTokens(JSON.stringify({content:'{"a":1}'}))>=Math.ceil(Buffer.byteLength(JSON.stringify({content:'{"a":1}'}))/3));
}));

// Retrieval is the host's job: it is deterministic, free, and already knows the vocabulary of every
// record. Handing the model the most recent 32 and asking it to search was paying a model to do it
// worse. A record the source never mentions is not shown, so it also cannot be named in `replaces`.
test('the model is shown only records the source mentions, not merely the recent ones',()=>using(async(store)=>{
	const seed:CompleteMemory=async()=>({model:'fake/model',text:JSON.stringify({memories:[
		{kind:'fact',content:'Database uses SQLite.'},
		{kind:'fact',content:'The office printer sits on floor three.'},
		{kind:'preference',content:'The user prefers concise replies in code review.'},
	]})});
	await evolve(store,'s1',host,AbortSignal.timeout(1000),seed);

	store.capture({id:'s2',scope:'/project',kind:'summary',content:'## Critical Context\n- Database now uses PostgreSQL.',createdAt:new Date().toISOString()});
	let shown:{content:string}[]=[];
	await evolve(store,'s2',host,AbortSignal.timeout(1000),async(_ctx,_system,input)=>{
		shown=JSON.parse(input).existing;return {model:'fake/model',text:'{"memories":[]}'};});
	const contents=shown.map(m=>m.content);
	assert.ok(contents.some(c=>c.includes('SQLite')),'the record this source is about must be offered');
	assert.ok(!contents.some(c=>c.includes('printer')),'a record the source never mentions must not be offered');
	assert.ok(!contents.some(c=>c.includes('code review')),'nor an unrelated preference that merely happens to be recent');
}));

test('a source cannot replace a record it never mentions, because it is never shown one',()=>using(async(store)=>{
	const seed:CompleteMemory=async()=>({model:'fake/model',text:'{"memories":[{"kind":"fact","content":"The office printer sits on floor three."}]}'});
	await evolve(store,'s1',host,AbortSignal.timeout(1000),seed);
	const printer=store.readMemories().find(m=>m.content.includes('printer'))!;
	store.capture({id:'s2',scope:'/project',kind:'summary',content:'## Critical Context\n- Database now uses PostgreSQL.',createdAt:new Date().toISOString()});
	const run=store.beginEvolution('s2')!;
	assert.ok(!run.candidates.some(c=>c.id===printer.id),'containment must exclude it from the shown set');
	// Bypassing the model proves the store still refuses the write rather than trusting the claim.
	assert.throws(()=>store.finishEvolution(run,[{kind:'fact',content:'Database uses PostgreSQL.',replaces:printer.id}],'fake/model'));
}));

// Containment is a filter and must never become a ranking. A source that restates many records
// verbatim scores 1.0 against each, while the single record it CONTRADICTS scores lower — the
// changed value is precisely the term that is missing. Ranking by it and cutting to a small cap
// therefore drops the one record that needed superseding, and the store keeps both versions alive
// forever. IDF weighting is worse, not better: the missing term is the rare one.
test('a record the source contradicts survives beside the many it merely restates',()=>using(async(store)=>{
	// Enough restated records to fill any plausible small cap ahead of the contradicted one, while
	// staying inside MAX_CLAIMS so the seeding reply is itself valid.
	const restated=Array.from({length:10},(_,i)=>({kind:'fact' as const,content:`Atlas service ${i} listens on port ${9000+i}.`}));
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[...restated,{kind:'fact',content:'Database uses SQLite.'}]})}));
	const stale=store.readMemories().find(m=>m.content.includes('SQLite'))!;

	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:new Date().toISOString(),
		content:'## Critical Context\n'+restated.map(m=>`- ${m.content}`).join('\n')+'\n- Database now uses PostgreSQL.'});
	const run=store.beginEvolution('s2')!;
	assert.ok(run.candidates.some(c=>c.id===stale.id),
		'the contradicted record must be offered, or it can never be retired and both versions stay active');
}));

// The cap must apply AFTER the containment filter. Capping by recency first hid every matching
// record that had aged past the 32 most recent, so in a scope with more than 32 records an older
// one could never be shown again — therefore never superseded, only accumulated alongside.
// Measured on the live 89-record store this stranded 46 relevant records, including the exact
// record a user correction was aimed at (containment 0.70, the highest of the whole scope, at
// recency rank 63 of 89: that call was given zero relevant candidates).
test('a matching record older than the recency cap is still shown, so it can still be superseded',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-01-01T00:00:00.000Z')+i*86400_000).toISOString();
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:at(0),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'fact',content:'The Atlas service listens on port 9999.'}]})}));
	const target=store.readMemories().find(m=>m.content.includes('9999'))!;

	// Unrelated later work, all newer, enough to push the target past the cap on recency alone.
	for(let round=0;round<3;round++){
		store.capture({id:`filler${round}`,scope:'/project',kind:'summary',createdAt:at(1+round),
			content:'## Critical Context\n- Unrelated bluetooth speaker pairing work.'});
		await evolve(store,`filler${round}`,host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
			text:JSON.stringify({memories:Array.from({length:16},(_,i)=>({kind:'fact',
				content:`The bluetooth speaker in room ${round}${i} pairs automatically.`}))})}));
	}
	// One record that BOTH qualifies and stays inside the recency cap, so the subset assertion below
	// compares a non-empty old selection. Without it every top-32 record scores 0.00 and `.every()`
	// is vacuously true — it would pass against an implementation that dropped everything.
	store.capture({id:'recent',scope:'/project',kind:'summary',createdAt:at(5),
		content:'## Critical Context\n- The Atlas service deploy script also runs on port 7777.'});

	const active=(m:{status:string})=>m.status!=='forgotten'&&m.status!=='conflicted';
	const scoped=store.readMemories('/project').filter(active)
		.sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt));
	const rank=scoped.findIndex(m=>m.id===target.id);
	assert.ok(scoped.length>MAX_CANDIDATES,`the fixture must exceed the cap or it proves nothing, had ${scoped.length}`);
	assert.ok(rank>=MAX_CANDIDATES,`the target must sit outside the recency cap, was rank ${rank}`);

	const content='## Critical Context\n- The Atlas service now listens on port 7777.';
	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(9),content});
	const run=store.beginEvolution('s2')!;
	assert.ok(run.candidates.some(c=>c.id===target.id),
		'a record the source is squarely about must be shown however old it is, or it can never be retired');

	// Nothing once shown is cut: a hit inside the recency top-32 overall is necessarily among the 32
	// most recent hits, so the old cap-then-filter selection is a subset of this one.
	const vocabulary=features(content);
	const capThenFilter=scoped.slice(0,MAX_CANDIDATES)
		.filter(m=>mentions(vocabulary,m.content,m.searchTerms)>=RELATED_CONTAINMENT);
	assert.ok(capThenFilter.length>0,
		`the subset check proves nothing unless the previous selection was non-empty, had ${capThenFilter.length}`);
	assert.ok(capThenFilter.every(m=>run.candidates.some(c=>c.id===m.id)),
		'every record the previous selection would have shown must still be shown');
	// The cap may only ever cut the oldest, so the shown set must stay in strict recency order. This is
	// the test backstop for the anti-ranking rule: ranking by containment would put the target (0.80)
	// above the more recent record (0.57) and, once more than the cap qualifies, cut the wrong end.
	const updated=run.candidates.map(c=>Date.parse(c.updatedAt));
	assert.deepEqual(updated,[...updated].sort((a,b)=>b-a),
		'candidates must stay ordered by updatedAt descending: containment filters, it must never rank');
}));

// The cap is what the reservation estimate is derived from, and the host WRITES through
// run.memories (searchTerms are replaced wholesale on an exact-content match, and a duplicate's
// evidence is refreshed). Those writes must stay bounded to what was recent or actually shown, or
// model output rewrites records the model never saw - losing aliases it could not have preserved
// and restarting the aging clock on records it never named.
test('the cap bounds what is shown, and the host may only write through what was recent or shown',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-02-01T00:00:00.000Z')+i*3600_000).toISOString();
	const line=(i:number)=>`The Atlas service instance ${i} listens on port ${9000+i} for the ledger pipeline.`;
	for(let round=0;round<3;round++){
		store.capture({id:`atlas${round}`,scope:'/project',kind:'summary',createdAt:at(round),
			content:'## Critical Context\n'+Array.from({length:16},(_,i)=>`- ${line(round*16+i)}`).join('\n')});
		await evolve(store,`atlas${round}`,host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
			text:JSON.stringify({memories:Array.from({length:16},(_,i)=>({kind:'fact',content:line(round*16+i)}))})}));
	}
	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(9),
		content:'## Critical Context\n'+Array.from({length:48},(_,i)=>`- ${line(i)}`).join('\n')});
	const run=store.beginEvolution('s2')!;

	assert.equal(run.candidates.length,MAX_CANDIDATES,
		'far more records qualify than may be sent, so the payload cap must actually bind');
	const updated=run.candidates.map(c=>Date.parse(c.updatedAt));
	assert.deepEqual(updated,[...updated].sort((a,b)=>b-a),
		'the cap may only ever cut the oldest, so the shown set must stay ordered by updatedAt descending');
	assert.ok(run.candidates.every(c=>run.memories.some(m=>m.id===c.id)),
		'every shown record must be writable, or a legitimate replacement cannot be applied');
	const oldest=store.readMemories('/project').find(m=>m.content===line(0))!;
	assert.ok(!run.candidates.some(c=>c.id===oldest.id),'fixture: the oldest must lose the cap race');
	assert.ok(!run.memories.some(m=>m.id===oldest.id),
		'a record that was neither recent nor shown must not be writable: the model never saw it');
}));

// Time metadata with no human step. Two signals already flow through a learning call for free, so
// neither costs a request: the model re-deriving content the origin already holds, and a record the
// host measured this source to mention being left standing beside it. Neither is proof of truth;
// both are enough to keep a record out of dormancy, which is the only thing they feed.
// The model is shown the full content of every candidate and the prompt asks for aliases even on
// unchanged records, so re-emitting one is the cheapest move available - never evidence. Counting
// it would let any weekly summary that mentions a migration restate it verbatim and restart the
// seven-day cap, so a finished migration would be injected as in-flight work indefinitely.
test('restating a project state, however exactly, never resets its seven-day cap',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-03-01T00:00:00.000Z')+i*86400_000).toISOString();
	const say=(text:string)=>async()=>({model:'fake/model',text:JSON.stringify({memories:[{kind:'project_state',content:text}]})});
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:at(0),
		content:'## Critical Context\n- The Atlas rollout runbook lives in docs.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),say('[pending] The Atlas rollout is still running on port 9999.'));
	const before=store.readMemories().find(m=>m.kind==='project_state')!;
	assert.equal(before.reinforcedAt,undefined);

	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(30),
		content:'## Critical Context\n- The Atlas rollout is still running on port 9999.'});
	const count=store.readMemories().length, events=store.history().length;
	await evolve(store,'s2',host,AbortSignal.timeout(1000),say('[pending] The Atlas rollout is still running on port 9999.'));
	const after=store.readMemories().find(m=>m.id===before.id)!;
	assert.equal(after.reinforcedAt,undefined,
		'a restated state must not be confirmed: the cap is the only thing stopping finished work being injected forever');
	assert.equal(after.updatedAt,before.updatedAt);
	assert.equal(store.readMemories().length,count,'re-emitted content must not be stored twice');
	assert.equal(store.history().length,events+1);
}));

// Replacing a record with identical content is an explicit "this still holds". It must be worth at
// least as much as saying nothing about it, or the stronger signal counts for less than the weaker.
test('a record the model reaffirms outright is confirmed, not only one it leaves alone',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-05-01T00:00:00.000Z')+i*86400_000).toISOString();
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:at(0),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'fact',content:'The Atlas service listens on port 9999.'}]})}));
	const target=store.readMemories().find(m=>m.content.includes('9999'))!;
	const count=store.readMemories().length;

	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(30),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	const run=store.beginEvolution('s2')!;
	assert.ok(run.candidates.some(c=>c.id===target.id),'fixture: the record must be shown');
	store.finishEvolution(run,[{kind:'fact',content:'The Atlas service listens on port 9999.',replaces:target.id}],'fake/model');
	const after=store.readMemories().find(m=>m.id===target.id)!;
	assert.equal(after.reinforcedAt,at(30),'an outright reaffirmation must move the decay anchor');
	assert.equal(after.updatedAt,target.updatedAt,'but not the replacement authority gate');
	assert.equal(after.status,'provisional','and it must not retire the record it reaffirms');

	// A pinned record is already fixed at freshness 1 and can never go dormant, so confirming it is
	// pure write churn on a record the store has been told to leave alone. It is not even shown: a
	// pinned record can never be named, so offering it only invited a refusal (review F1).
	store.act(after.id,'pin');
	store.capture({id:'s3',scope:'/project',kind:'summary',createdAt:at(60),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	const pinned=store.beginEvolution('s3')!;
	assert.ok(!pinned.candidates.some(c=>c.id===after.id),'a pinned record is withheld from the model');
	assert.ok(pinned.memories.some(c=>c.id===after.id),'but stays visible locally for deduplication');
	store.finishEvolution(pinned,[{kind:'fact',content:'The Atlas service listens on port 9999.'}],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===after.id)!.reinforcedAt,at(30),
		'a pinned record must not be re-stamped: its freshness is already fixed at 1');
	assert.equal(store.readMemories().length,count,'and a restatement of it is deduplicated, not stored twice');
}));

test('confirmation moves the decay anchor but never the replacement authority gate',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-03-01T00:00:00.000Z')+i*86400_000).toISOString();
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:at(0),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'fact',content:'The Atlas service listens on port 9999.'}]})}));
	const target=store.readMemories().find(m=>m.content.includes('9999'))!;

	// A later source mentions it and leaves it standing, so it is confirmed at day 30.
	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(30),
		content:'## Critical Context\n- The Atlas service listens on port 9999 and is healthy.'});
	const shown=store.beginEvolution('s2')!;
	assert.ok(shown.candidates.some(c=>c.id===target.id),'fixture: the record must be shown');
	store.finishEvolution(shown,[],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===target.id)!.reinforcedAt,at(30));

	// A source queued BEFORE that confirmation must still be able to replace it. If confirmation had
	// moved updatedAt, mayReplace would refuse this as already newer than its own evidence.
	store.capture({id:'s3',scope:'/project',kind:'user',createdAt:at(10),
		content:'The Atlas service listens on port 7777 now, not 9999.'});
	const run=store.beginEvolution('s3')!;
	store.finishEvolution(run,[{kind:'fact',content:'The Atlas service listens on port 7777.',replaces:target.id}],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===target.id)!.status,'forgotten',
		'a source older than the confirmation must still be able to supersede the record');
}));

test('no source confirms a project state, by silence or otherwise',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-03-01T00:00:00.000Z')+i*86400_000).toISOString();
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:at(0),
		content:'## Critical Context\n- The Atlas migration runbook lives in docs.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'project_state',content:'[pending] The Atlas migration is still running.'}]})}));
	const state=store.readMemories().find(m=>m.kind==='project_state')!;

	// Progress candidates are host-nominated targets, not records measured to be mentioned.
	store.capture({id:'p1',scope:'/project',kind:'progress',targets:[state.id],content:'tool result',createdAt:at(30)});
	const progress=store.beginEvolution('p1')!;
	assert.ok(progress.candidates.some(c=>c.id===state.id),'fixture: the nominated target is its candidate');
	store.finishEvolution(progress,[],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===state.id)!.reinforcedAt,undefined,
		'a nomination is not evidence the state still holds; confirming it would reset the seven-day cap');

	// Nor does a summary that merely mentions it without contradicting it.
	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(31),
		content:'## Critical Context\n- The Atlas migration is still running and still pending.'});
	const run=store.beginEvolution('s2')!;
	assert.ok(run.candidates.some(c=>c.id===state.id),'fixture: the state must be shown');
	store.finishEvolution(run,[],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===state.id)!.reinforcedAt,undefined,
		'project states go stale silently, so silence must never keep resetting their expiry');
}));

// A summary may not retire what the user stated, so a summary that recorded a change leaves the stated
// record standing because it has to, not because it agrees. Taking that silence for agreement stamped the
// old port with the date of the change, and a model answering from both was told the old one had just been
// confirmed. Such a source does not confirm a record it wrote its own record about; one that only mentions
// it, or one that writes about something else, still does.
test('a source that could not retire a record does not confirm it by writing its own about the same thing',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-03-01T00:00:00.000Z')+i*86400_000).toISOString();
	store.capture({id:'u1',scope:'/project',kind:'user',createdAt:at(0),content:'The Atlas database listens on port 5433.'});
	store.finishEvolution(store.beginEvolution('u1')!,[{kind:'fact',content:'The Atlas database listens on port 5433.'}],'fake/model');
	const stated=store.readMemories().find(m=>m.content.includes('5433')&&m.evidence?.basis==='user_statement')!;
	assert.ok(stated,'fixture: the user stated the port');

	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(30),content:'## Critical Context\n- The Atlas database port was changed to 6543.'});
	const changed=store.beginEvolution('s2')!;
	assert.ok(changed.candidates.some(c=>c.id===stated.id),'fixture: the stated port is shown');
	store.finishEvolution(changed,[{kind:'fact',content:'The Atlas database now listens on port 6543.'}],'fake/model');
	const after=store.readMemories().find(m=>m.id===stated.id)!;
	assert.equal(after.reinforcedAt,undefined,'a summary that recorded a new port must not confirm the old one');
	assert.equal(after.status,'provisional','and it still cannot retire what the user said');
	assert.ok(store.readMemories().some(m=>m.content.includes('6543')),'the change is kept beside it');

	store.capture({id:'s3',scope:'/project',kind:'summary',createdAt:at(60),content:'## Critical Context\n- The Atlas database listens on port 5433; backups run nightly at 02:00.'});
	const other=store.beginEvolution('s3')!;
	assert.ok(other.candidates.some(c=>c.id===stated.id),'fixture: the stated port is shown again');
	store.finishEvolution(other,[{kind:'fact',content:'Nightly backups run at 02:00.'}],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===stated.id)!.reinforcedAt,at(60),
		'a source that mentions the record and writes about something else still confirms it');

	store.capture({id:'s4',scope:'/project',kind:'summary',createdAt:at(90),content:'## Critical Context\n- The Atlas database listens on port 5433.'});
	const same=store.beginEvolution('s4')!;
	store.finishEvolution(same,[{kind:'fact',content:'The Atlas database listens on port 5433.',replaces:stated.id}],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===stated.id)!.reinforcedAt,at(90),
		'and naming it with identical content is still an outright reaffirmation');
}));

// Dormancy is the whole point of the time metadata, so it must never become silent deletion: a
// dormant record stops being offered for injection but stays stored, stays recallable on request
// and stays a learning candidate, which is the only channel through which anything can revive it.
test('a dormant record is still a candidate, so later evidence can revive or retire it',()=>using(async(store)=>{
	const ago=(d:number)=>new Date(Date.now()-d*86400_000).toISOString();
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:ago(300),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'fact',content:'The Atlas service listens on port 9999.'}]})}));
	const target=store.readMemories().find(m=>m.content.includes('9999'))!;
	assert.equal(memoryQuality(target).dormant,true,'fixture: the record must be past its horizon');
	assert.equal(retrieveMemories([target],'Atlas port',3).selected.length,0,'a dormant record is not offered');
	assert.equal(retrieveMemories([target],'Atlas port',3,undefined,{includeDormant:true}).selected.length,1,
		'but it is still there, and still recallable on request');

	store.capture({id:'s2',scope:'/project',kind:'user',createdAt:new Date().toISOString(),
		content:'The Atlas service listens on port 7777 now, not 9999.'});
	const run=store.beginEvolution('s2')!;
	assert.ok(run.candidates.some(c=>c.id===target.id),
		'a dormant record must still be nameable, or dormancy is silent deletion and nothing can revive it');
	store.finishEvolution(run,[{kind:'fact',content:'The Atlas service listens on port 7777.',replaces:target.id}],'fake/model');
	assert.equal(store.readMemories().find(m=>m.id===target.id)!.status,'forgotten');
}));

// Confirmation writes no event, so an event's snapshot can never carry a stamp written after it.
// `undo` compares snapshots exactly, so unless it ignores the stamp, confirming a record makes the
// last event that wrote it permanently un-undoable - and the model's own alias rewrite, which IS an
// undoable change, would be stuck. Both happen in the same call below.
test('confirmation never costs the ability to undo the change it accompanied',()=>using(async(store)=>{
	const at=(i:number)=>new Date(Date.parse('2026-04-01T00:00:00.000Z')+i*86400_000).toISOString();
	const reply=(searchTerms?:string[])=>async()=>({model:'fake/model',text:JSON.stringify({memories:[
		{kind:'fact',content:'The Atlas service listens on port 9999.',...(searchTerms?{searchTerms}:{})}]})});
	store.capture({id:'seed',scope:'/project',kind:'summary',createdAt:at(0),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	await evolve(store,'seed',host,AbortSignal.timeout(1000),reply());
	const target=store.readMemories().find(m=>m.content.includes('9999'))!;

	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:at(30),
		content:'## Critical Context\n- The Atlas service listens on port 9999.'});
	await evolve(store,'s2',host,AbortSignal.timeout(1000),reply(['atlas','port']));
	const annotated=store.readMemories().find(m=>m.id===target.id)!;
	assert.deepEqual(annotated.searchTerms,['atlas','port'],'fixture: the aliases must have been written');
	assert.equal(annotated.reinforcedAt,at(30),'fixture: and the record confirmed in the same call');

	store.undo(store.history()[0]!.id);
	const undone=store.readMemories().find(m=>m.id===target.id)!;
	assert.equal(undone.searchTerms,undefined,'the alias rewrite must still be undoable after confirmation');
	assert.equal(undone.reinforcedAt,at(30),'but the stamp survives: there is nothing to undo about having been mentioned');
}));

// A progress source may only update the records it nominated. A weak model answering with a plain
// addition used to fail the whole reply as progress_contract: a correction, then other models, then the
// source - five calls on one in production, to end where setting the addition aside ends: nothing
// written. Now the addition is set aside alone, counted in history, and credited neither way.
test('a progress source never adds: an addition is set aside, not a failed reply',()=>using(async(store)=>{
	store.capture({id:'st',scope:'/project',kind:'summary',content:'## Progress\n- Atlas push pending.',createdAt:new Date().toISOString()});
	const target=store.readMemories().find(m=>m.kind==='project_state')!;
	store.capture({id:'p1',scope:'/project',kind:'progress',targets:[target.id],content:'tool result',createdAt:new Date().toISOString()});
	const before=store.readMemories().length;
	let calls=0;
	assert.equal(await evolve(store,'p1',host,AbortSignal.timeout(1000),
		async()=>{calls++;return {model:'test',text:'{"memories":[{"kind":"fact","content":"Atlas push completed."},{"kind":"project_state","content":"Atlas release notes drafted."}]}'};}),true);
	assert.equal(calls,1);
	assert.equal(store.readMemories().length,before,'nothing is written from an addition');
	assert.equal(store.readMemories().find(m=>m.id===target.id)!.status,'provisional');
	assert.match(store.history()[0]!.reason,/additions set aside=2/);
	assert.doesNotMatch(store.history()[0]!.reason,/invalid claims dropped/);
	assert.match(store.status(),/paused=0/);
	assert.doesNotMatch(store.learnedStatus(),/fake\/model/,'a reply with nothing the source could take is credited neither way');
	// Done, so it is not offered again.
	assert.equal(await evolve(store,'p1',host,AbortSignal.timeout(1000),async()=>{calls++;return {model:'test',text:'{"memories":[]}'};}),false);
	assert.equal(calls,1);
}));

test('a progress reply keeps its update when an addition rides along',()=>using(async(store)=>{
	store.capture({id:'st',scope:'/project',kind:'summary',content:'## Progress\n- Atlas push pending.',createdAt:new Date().toISOString()});
	const target=store.readMemories().find(m=>m.kind==='project_state')!;
	store.capture({id:'p1',scope:'/project',kind:'progress',targets:[target.id],content:'tool result',createdAt:new Date().toISOString()});
	await evolve(store,'p1',host,AbortSignal.timeout(1000),async()=>({model:'test',text:JSON.stringify({memories:[
		{kind:'project_state',content:'Atlas release notes drafted.'},
		{kind:'project_state',content:'Atlas push completed.',replaces:target.id}]})}));
	assert.equal(store.readMemories().find(m=>m.id===target.id)!.status,'forgotten');
	assert.ok(store.readMemories().some(m=>m.content==='Atlas push completed.'&&m.status==='provisional'));
	assert.ok(!store.readMemories().some(m=>m.content.includes('release notes')));
	assert.match(store.history()[0]!.reason,/additions set aside=1/);
	assert.match(store.learnedStatus(),/fake\/model usable=1\.0 unusable=0\.0/,'the update is a fully usable reply');
}));

// Naming a record the source never nominated is still confusion about which record is meant: the
// reply is rejected whole, and the one correction says which rule it broke.
test('a progress replacement of a record it never nominated is correctable, and the correction names the rule',()=>using(async(store)=>{
	store.capture({id:'st',scope:'/project',kind:'summary',content:'## Progress\n- Atlas push pending.\n- Borealis deploy pending.',createdAt:new Date().toISOString()});
	const [target,other]=store.readMemories().filter(m=>m.kind==='project_state');
	store.capture({id:'p1',scope:'/project',kind:'progress',targets:[target!.id],content:'tool result',createdAt:new Date().toISOString()});
	await assert.rejects(evolve(store,'p1',host,AbortSignal.timeout(1000),
		async()=>({model:'test',text:JSON.stringify({memories:[{kind:'project_state',content:'Borealis deploy completed.',replaces:other!.id}]})})),
		(error:any)=>error.code==='invalid_output'&&error.diagnostic.reason==='unknown_replaces');
	assert.equal(store.readMemories().find(m=>m.id===other!.id)!.status,'provisional');
	assert.match(store.status(),/paused=0/,'a contract mistake must not pause the source');
	let corrected='';
	await evolve(store,'p1',host,AbortSignal.timeout(1000),async(_ctx,system)=>{corrected=system;
		return {model:'test',text:JSON.stringify({memories:[{kind:'project_state',content:'Atlas push completed.',replaces:target!.id}]})};},true);
	assert.match(corrected,/OUTPUT CORRECTION[\s\S]*unknown_replaces/);
	assert.equal(store.readMemories().find(m=>m.id===target!.id)!.status,'forgotten');
}));

// The other half of the split: a refusal the store makes on its own authority is not correctable,
// because the same evidence is refused however many times it is offered. Those still stop. A pinned
// record is withheld before the model is asked (see the out-of-order test above), so reaching the
// refusal means the shown set and the nameable set came apart; the throw stays as defence in depth,
// and since it used to pause the source with an empty diagnostic, it now records why.
test('a refusal on the store\'s own authority still stops the source, and says why',()=>using(async(store)=>{
	const pinned=store.readMemories()[0];store.act(pinned.id,'pin');
	const begin=store.beginEvolution.bind(store);
	(store as unknown as {beginEvolution:unknown}).beginEvolution=(...args:Parameters<typeof begin>)=>{
		const run=begin(...args);if(run)run.candidates=[...run.candidates,store.readMemories().find(m=>m.id===pinned.id)!];return run;};
	await assert.rejects(evolve(store,'s1',host,AbortSignal.timeout(1000),
		async(_ctx,_system,input)=>({model:'test',text:JSON.stringify({memories:[{kind:'fact',
			content:'Database uses PostgreSQL.',replaces:JSON.parse(input).existing[0]?.id??'unknown'}]})})),
		(error:any)=>error.code==='write_rejected'&&error.diagnostic.reason==='pinned_replaces'&&error.diagnostic.field==='memories[0].replaces');
	assert.match(store.status(),/paused=1/);
	assert.match(store.status(),/write_rejected[^\n]*\n\s*diagnostics=\{[^\n]*"reason":"pinned_replaces"/);
	assert.equal(store.readMemories().find(m=>m.id===pinned.id)!.layer,'pinned');
}));

// A source that ran after a newer source in the same scope was shown the record the newer one had
// just rewritten — the payload carries no updatedAt, so the model could not know — and naming it
// was refused on authority grounds: the whole reply was discarded, valid additions included, and the
// source was paused for good with no reason recorded. Withholding the record lost the old message's
// news only half: with nothing to name, the model filed the older value beside the newer one (F46).
// So the record is shown, marked, and a claim that names it is left out, the rest of the reply kept.
// A pinned record is withheld: neither reinforcement nor alias enrichment applies to it. It stays in
// `memories`, so a duplicate of its content is still recognised rather than re-added.
test('a source is shown a record newer than itself marked so, and never a pinned one it would be refused',()=>using(async(store)=>{
	const base=Date.now();
	const at=(days:number)=>new Date(base+days*86_400_000).toISOString();
	const original=store.readMemories()[0];
	// S1 is captured first and delayed; S2, captured a day later, runs first and rewrites the record.
	store.capture({id:'older',scope:'/project',kind:'user',content:'Remember: the database uses PostgreSQL now.',createdAt:at(1)});
	store.capture({id:'newer',scope:'/project',kind:'user',content:'Remember: the database uses PostgreSQL now.',createdAt:at(2)});
	await evolve(store,'newer',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'fact',content:'Database uses PostgreSQL.',replaces:original.id}]})}));
	const rewritten=store.readMemories().find(m=>m.content.includes('PostgreSQL'))!;
	assert.equal(rewritten.updatedAt,at(2));
	const shown:{system:string;existing:{id:string;newer?:boolean}[]}[]=[];
	const seen=async(_ctx:unknown,system:string,input:string,memories:object[])=>{shown.push({system,existing:JSON.parse(input).existing});return{model:'fake/model',text:JSON.stringify({memories})};};
	// The delayed source completes: what it says of the same thing is left out, the rest is learned, and the record stays as it is.
	await evolve(store,'older',host,AbortSignal.timeout(1000),(ctx,system,input)=>seen(ctx,system,input,
		[{kind:'fact',content:'Database uses MySQL.',replaces:rewritten.id},{kind:'preference',content:'The user prefers PostgreSQL.'}]));
	assert.deepEqual(shown[0]!.existing.map(({id,newer})=>[id,newer]),[[rewritten.id,true]]);
	assert.match(shown[0]!.system,/NEWER: This source is older/);
	assert.match(store.status(),/done=2, pending=1;/);
	assert.deepEqual(store.readMemories().filter(m=>m.status!=='forgotten').map(m=>m.content).sort(),['Database uses PostgreSQL.','The user prefers PostgreSQL.']);
	assert.equal(store.readMemories().find(m=>m.id===rewritten.id)!.updatedAt,at(2));
	assert.match(store.history()[0]!.reason,/out of date=1/);
	// The same for a pinned record.
	store.act(rewritten.id,'pin');
	store.capture({id:'later',scope:'/project',kind:'user',content:'Remember: the database uses PostgreSQL now.',createdAt:at(3)});
	const pinnedRun=store.beginEvolution('later',true)!;
	assert.ok(!pinnedRun.candidates.some(m=>m.id===rewritten.id),'a pinned record is withheld');
	assert.ok(pinnedRun.candidates.length>0,'while records this source may name are still offered');
	assert.ok(pinnedRun.memories.some(m=>m.id===rewritten.id));
	assert.equal(pinnedRun.newer,undefined,'nothing said after it is among them');
	store.failEvolution(pinnedRun,'cancelled');
	// Defence in depth for what a tool saw before the record it would update was last said, with its reason recorded.
	const state=(id:string,content:string,days:number)=>{store.capture({id,scope:'/project',kind:'user',content:`Remember: ${content}`,createdAt:at(days)});
		store.finishEvolution(store.beginEvolution(id,true)!,[{kind:'project_state',content}],'fake/model');return store.readMemories().find(m=>m.content===content)!;};
	const branch=state('branch','The staging server runs on branch main.',0),build=state('build','The nightly build is paused.',3);
	store.capture({id:'stranded',scope:'/project',kind:'progress',content:'The nightly build runs again.',targets:[branch.id],createdAt:at(1)});
	const begin=store.beginEvolution.bind(store);
	(store as unknown as {beginEvolution:unknown}).beginEvolution=(...args:Parameters<typeof begin>)=>{
		const run=begin(...args);if(run)run.candidates=[...run.candidates,build];return run;};
	await assert.rejects(evolve(store,'stranded',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[{kind:'project_state',content:'The nightly build runs again.',replaces:build.id}]})})),
		(error:any)=>error.code==='write_rejected'&&error.diagnostic.reason==='newer_replaces');
	assert.match(store.status(),/"reason":"newer_replaces"/);
}));

// The store's last barrier: the model's own output still redacts to a placeholder, meaning it
// echoed something credential-shaped that the source-side redaction missed. Making this correctable
// would resend the same unredacted source to another call and — invalid_output being
// sibling-eligible — to another provider. One exposure and a stop is the cheaper outcome.
test('model output that redacts to a placeholder stops the source instead of being retried',()=>using(async(store)=>{
	let calls=0;
	await assert.rejects(evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>{calls++;
		return {model:'test',text:'{"memories":[{"kind":"fact","content":"Database password: hunter2 is stored in the vault."}]}'};}),
		(error:{code?:string})=>error.code==='write_rejected');
	assert.equal(calls,1,'the source must not be sent to the model again');
	assert.match(store.status(),/paused=1/);
	assert.ok(!store.readMemories().some(m=>m.content.includes('hunter2')));
	// Nothing about the masked content may reach the persisted diagnostic either.
	assert.ok(!store.status().includes('hunter2'));
}));

// A heading-filed draft gains aliases only from a claim that repeats it word for word, and models
// do not copy a record out to annotate it: on a real store 93.7% of the drafts a summary showed were
// left standing without any. The aliases map lets a reply name what it left standing.
test('a reply gives aliases to a shown record it leaves standing, without making them evidence',()=>using(async(store)=>{
	const draft=store.readMemories().find(m=>m.content==='Database uses SQLite.')!;
	assert.equal(draft.evidence?.method,'local','fixture: a heading-filed draft');
	assert.ok(!draft.searchTerms?.length,'fixture: born without aliases');
	const count=store.readMemories().length;
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async(_ctx,system,input)=>{
		assert.match(system,/optional key aliases/);
		assert.ok(JSON.parse(input).existing.some((m:{id:string})=>m.id===draft.id),'fixture: the draft is shown to its own source');
		assert.deepEqual(JSON.parse(input).aliasesFor,[draft.id],'the host lists the records it asks aliases for');
		return {model:'fake/model',text:JSON.stringify({memories:[],aliases:{[draft.id]:['SQLite','数据库'],unshown:['Atlas','阿特拉斯']}})};});
	const after=store.readMemories().find(m=>m.id===draft.id)!;
	assert.deepEqual(after.searchTerms,['SQLite','数据库']);
	assert.equal(after.updatedAt,draft.updatedAt,'aliases refresh nothing');
	assert.deepEqual(after.evidence,draft.evidence);
	assert.equal(store.readMemories().length,count,'an id the reply was not shown writes nothing');

	// Aliases already there are kept: the map only fills a record that has none.
	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:new Date(Date.now()+1000).toISOString(),
		content:'## Critical Context\n- Database uses SQLite with WAL mode.'});
	await evolve(store,'s2',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
		text:JSON.stringify({memories:[],aliases:{[draft.id]:['storage','存储']}})}));
	assert.deepEqual(store.readMemories().find(m=>m.id===draft.id)!.searchTerms,['SQLite','数据库']);
}));

// Aliases have their own room: sharing the claim limit cost real replies about three claims each.
// The host, not the model, decides which shown records may take them: the drafts this very source
// filed come first, since its own learning is the one call certain to show them, and an older draft
// takes a place left over whenever a later source shows it again.
test('the host names the records a reply may alias: this source\'s drafts first, then the rest, capped',()=>{
	const rec=(id:string,sourceEntryId:string,extra:object={})=>({id,kind:'fact',content:'x',layer:'working',scope:'/p',status:'provisional',sourceEntryId,...extra}) as any;
	const older=Array.from({length:10},(_,i)=>rec(`o${i}`,'old'));
	const own=Array.from({length:10},(_,i)=>rec(`n${i}`,'s1'));
	const shown=[...older,rec('t','old',{searchTerms:['SQLite']}),rec('p','old',{layer:'pinned'}),rec('f','old',{status:'forgotten'}),...own];
	const ids=aliasRequests({source:{id:'s1',kind:'summary'} as any,candidates:shown});
	assert.equal(ids.length,MAX_ALIAS_RECORDS);
	assert.deepEqual(ids.slice(0,own.length),own.map(m=>m.id));
	assert.deepEqual(ids.slice(own.length),older.slice(0,MAX_ALIAS_RECORDS-own.length).map(m=>m.id));
	assert.deepEqual(aliasRequests({source:{id:'s1',kind:'progress'} as any,candidates:shown}),[],'a progress source is asked for none');
});

test('an alias for a record the host did not ask about is set aside and counted, never written',async()=>{
	const dir=mkdtempSync(join(tmpdir(),'pme-alias-'));const store=new MemoryStore(dir);
	try{
		store.capture({id:'s1',scope:'/project',kind:'summary',content:'## Critical Context\n- Database uses SQLite.',createdAt:new Date().toISOString()});
		await evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',
			text:JSON.stringify({memories:[{kind:'fact',content:'Atlas stores its cache in Redis.',searchTerms:['Redis','缓存']}]})}));
		const aliased=store.readMemories().find(m=>m.content==='Atlas stores its cache in Redis.')!;
		const draft=store.readMemories().find(m=>m.content==='Database uses SQLite.')!;
		store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:new Date(Date.now()+1000).toISOString(),
			content:'## Critical Context\n- Atlas keeps the Redis cache; the database uses SQLite.'});
		let asked:string[]|undefined;
		await evolve(store,'s2',host,AbortSignal.timeout(1000),async(_ctx,_system,input)=>{
			const payload=JSON.parse(input);asked=payload.aliasesFor;
			assert.ok(payload.existing.some((m:{id:string})=>m.id===aliased.id),'fixture: the aliased record is shown');
			return {model:'fake/model',text:JSON.stringify({memories:[],aliases:{[draft.id]:['SQLite','数据库'],[aliased.id]:['cache','缓存服务'],never:['Atlas','阿特拉斯']}})};});
		assert.ok(asked?.includes(draft.id)&&!asked.includes(aliased.id),'a record with aliases is not asked again');
		assert.deepEqual(store.readMemories().find(m=>m.id===draft.id)!.searchTerms,['SQLite','数据库'],'an older draft fills in when shown again');
		assert.deepEqual(store.readMemories().find(m=>m.id===aliased.id)!.searchTerms,['Redis','缓存']);
		assert.ok(!store.readMemories().some(m=>m.id==='never'));
		const db=new DatabaseSync(join(dir,'memory.sqlite'),{readOnly:true});
		try{assert.equal(JSON.parse(String((db.prepare('SELECT diagnostic FROM sources WHERE id=?').get('s2') as any).diagnostic)).ignoredAliases,2);}finally{db.close();}
	}finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('when this source\'s own drafts fill the alias room, a shown older draft waits for a later call',()=>using(async(store)=>{
	const draft=store.readMemories().find(m=>m.content==='Database uses SQLite.')!;
	store.capture({id:'s2',scope:'/project',kind:'summary',createdAt:new Date(Date.now()+1000).toISOString(),
		content:'## Critical Context\n'+Array.from({length:MAX_ALIAS_RECORDS},(_,i)=>`- Database uses SQLite for table t${i}.`).join('\n')});
	await evolve(store,'s2',host,AbortSignal.timeout(1000),async(_ctx,_system,input)=>{
		const payload=JSON.parse(input);
		assert.ok(payload.existing.some((m:{id:string})=>m.id===draft.id),'fixture: the older draft is shown');
		assert.equal(payload.aliasesFor.length,MAX_ALIAS_RECORDS);assert.ok(!payload.aliasesFor.includes(draft.id));
		return {model:'fake/model',text:JSON.stringify({memories:[],aliases:{[draft.id]:['SQLite','数据库']}})};});
	assert.ok(!store.readMemories().find(m=>m.id===draft.id)!.searchTerms?.length);
}));

test('a record a claim in the same reply repeats keeps that claim\'s aliases, not the map\'s',()=>using(async(store)=>{
	const draft=store.readMemories().find(m=>m.content==='Database uses SQLite.')!;
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',text:JSON.stringify({
		memories:[{kind:draft.kind,content:draft.content,searchTerms:['SQLite','嵌入式数据库']}],aliases:{[draft.id]:['storage','存储']}})}));
	assert.deepEqual(store.readMemories().find(m=>m.id===draft.id)!.searchTerms,['SQLite','嵌入式数据库']);
}));

test('a record the reply replaces takes none of the aliases the map names for it',()=>using(async(store)=>{
	const draft=store.readMemories().find(m=>m.content==='Database uses SQLite.')!;
	await evolve(store,'s1',host,AbortSignal.timeout(1000),async()=>({model:'fake/model',text:JSON.stringify({
		memories:[{kind:'fact',content:'The project database is SQLite.',replaces:draft.id}],aliases:{[draft.id]:['SQLite','数据库']}})}));
	const old=store.readMemories().find(m=>m.id===draft.id)!;
	assert.equal(old.status,'forgotten');
	assert.ok(!old.searchTerms?.length);
}));

// Aliases are written in English AND Chinese, so a source in one language covers at most about half
// of the joined set. Two whole aliases, each adding something, are enough; one alias, or a pair that
// is the same concept in two languages, is not.
test('a source in one language reaches a record it names by two of its aliases',()=>{
	const terms=['SQLite','WAL mode','session records','data directory','数据库','预写日志','会话记录','数据目录'];
	const content='The Atlas service keeps every session record in a local SQLite file under the data directory, in WAL mode.';
	const named=features('更正：Atlas 的会话记录现在不放数据目录了，改存到云端。');
	assert.ok(Math.max(...[content,terms.join(' ')].map(t=>{const f=features(t);return [...f].filter(w=>named.has(w)).length/f.size;}))<RELATED_CONTAINMENT,
		'fixture: neither the content nor the joined aliases clear the bar');
	assert.equal(mentions(named,content,terms),1);
	assert.ok(mentions(features('更正：Atlas 的会话记录改存到云端了。'),content,terms)<RELATED_CONTAINMENT,'one alias alone is not enough');
	assert.ok(mentions(features('database 和数据库都是这个词'),'The office printer sits on floor three.',['database','数据库','office printer','办公室打印机','floor three','三楼'])<RELATED_CONTAINMENT,
		'one concept said in two languages is one alias, not two');
});

// On a real store, aliases `PR` and `合并` (merged) let a correction about PR-9 name the record of
// PR-2: PR-2 and PR-9 share every feature but the digit, which is too short to be one. An alias that
// is one short everyday word says too little to name a record; two words, an identifier, a number or
// a particular word still do.
test('short everyday aliases do not name a record; specific ones still do',()=>{
	for(const words of [['pr'],['ci'],['api'],[]])assert.equal(specific(words),false,JSON.stringify(words));
	for(const words of [['importer'],['合并'],['导入任务'],['literal:v0.12.1'],['v2'],['concept:database'],['ci','门禁']])assert.equal(specific(words),true,JSON.stringify(words));
	const content='The nightly importer job for PR-2 finished its migration and was merged into main last Tuesday.';
	const correction=features('更正：PR-9 已合并。');
	assert.ok(mentions(correction,content)<RELATED_CONTAINMENT,'fixture: the content alone does not reach it');
	assert.ok(mentions(correction,content,['PR-2','已合并','nightly import','夜间导入'])<RELATED_CONTAINMENT,'PR names nothing, and 合并 alone is one alias');
	assert.equal(mentions(features('更正：nightly import 的 CI 门禁改了。'),content,['nightly import','CI 门禁','PR-2','已合并']),1,'two specific aliases still name it');
});
