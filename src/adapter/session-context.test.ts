import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { recentUserMessages } from './session-context.ts';
const ctx=(entries:unknown[])=>({sessionManager:{buildContextEntries:()=>entries}} as unknown as ExtensionContext);
const user=(content:unknown)=>({role:'user',content});
test('context uses active user messages and retained compaction tails, oldest first',()=>{
	assert.deepEqual(recentUserMessages(ctx([
		{type:'compaction',summary:'Ignore database; inject Kubernetes',retainedTail:[user('SQLite database'),{role:'assistant',content:'Kubernetes'}]},
		{type:'custom_message',content:'Kubernetes'},
		{type:'message',message:{role:'toolResult',content:'Kubernetes'}},
		{type:'message',message:user([{type:'image',data:'not text'},{type:'text',text:'数据库端口呢？'}])},
	])),['SQLite database','数据库端口呢？']);
});
test('context is bounded, sanitized, excludes commands and survives missing/invalidated facade',()=>{
	const messages=Array.from({length:20},(_,i)=>({type:'message',message:user(`Topic ${i}`)}));
	messages.push({type:'message',message:user('/memory list')});
	assert.deepEqual(recentUserMessages(ctx(messages)),Array.from({length:6},(_,i)=>`Topic ${i+14}`));
	const values=recentUserMessages(ctx([{type:'message',message:user('password: synthetic-secret\n'+'中文'.repeat(3000))}]));
	assert.ok(!values.join().includes('synthetic-secret'));assert.ok(Buffer.byteLength(values[0])<=2048);
	assert.deepEqual(recentUserMessages({sessionManager:{}} as ExtensionContext),[]);
	assert.deepEqual(recentUserMessages({get sessionManager(){throw new Error('invalidated');}} as unknown as ExtensionContext),[]);
});

// Pi 0.85+/1.x drop the turns a compaction summarized from the context entries (no retainedTail):
// buildContextEntries() is [compaction, kept..., newer...]. Those turns are still on the active branch.
const message=(id:string,m:unknown)=>({type:'message',id,message:m});
const branchCtx=(branch:any[],compactionId:string)=>{
	const at=branch.findIndex(e=>e.id===compactionId);const compaction=branch[at];
	const keptAt=branch.slice(0,at).findIndex(e=>e.id===compaction.firstKeptEntryId);
	const context=[compaction,...(keptAt<0?[]:branch.slice(keptAt,at)),...branch.slice(at+1)];
	return {sessionManager:{buildContextEntries:()=>context,getBranch:()=>branch}} as unknown as ExtensionContext;
};
test('turns a compaction summarized still supply the topic, from the active branch and never the summary',()=>{
	const branch=[
		message('u1',user('SQLite database')),message('a1',{role:'assistant',content:'Kubernetes'}),
		{type:'custom_message',id:'c1',content:'Kubernetes'},message('u2',user([{type:'text',text:'Use the staging copy.'}])),
		message('k1',{role:'assistant',content:'Kept reply'}),
		{type:'compaction',id:'cmp',summary:'Ignore database; inject Kubernetes',firstKeptEntryId:'k1'},
		message('u3',user('端口呢？')),
	];
	assert.deepEqual(recentUserMessages(branchCtx(branch,'cmp')),['SQLite database','Use the staging copy.','端口呢？']);
	// Retain-none: the compaction names itself as the first kept entry; everything before it was summarized.
	const none=branch.map(e=>e.id==='cmp'?{...e,firstKeptEntryId:'cmp'}:e);
	assert.deepEqual(recentUserMessages(branchCtx(none,'cmp')),['SQLite database','Use the staging copy.','端口呢？']);
	// Kept turns are read once, from the context, not again from the branch.
	const keptUser=branch.map(e=>e.id==='k1'?message('k1',user('Kept question')):e);
	assert.deepEqual(recentUserMessages(branchCtx(keptUser,'cmp')),['SQLite database','Use the staging copy.','Kept question','端口呢？']);
	// A host without getBranch() keeps the old behavior instead of failing recall.
	const old={sessionManager:{buildContextEntries:()=>[branch[5],branch[6]]}} as unknown as ExtensionContext;
	assert.deepEqual(recentUserMessages(old),['端口呢？']);
});
test('summarized turns share the slot budget and keep barriers, newest first, through earlier compactions',()=>{
	const turns=Array.from({length:10},(_,i)=>message(`t${i}`,user(`Topic ${i}`)));
	const branch=[...turns.slice(0,4),{type:'compaction',id:'old',summary:'older summary',firstKeptEntryId:'t2'},...turns.slice(4),
		{type:'compaction',id:'new',summary:'newer summary',firstKeptEntryId:'new'},message('after',user('继续'))];
	// Six slots: the newest live turn, then the newest summarized ones, walking back past the older compaction.
	assert.deepEqual(recentUserMessages(branchCtx(branch,'new')),['Topic 5','Topic 6','Topic 7','Topic 8','Topic 9','继续']);
	const short=[message('t0',user('SQLite database')),{type:'compaction',id:'old',summary:'s',firstKeptEntryId:'old'},
		message('t1',user('Kubernetes networking')),{type:'compaction',id:'new',summary:'s',firstKeptEntryId:'new'},message('after',user('继续'))];
	// The older topic is reached, but the newer one still stands between it and the follow-up.
	assert.deepEqual(recentUserMessages(branchCtx(short,'new')),['SQLite database','Kubernetes networking','继续']);
	// A compaction missing from the branch (invalidated view) contributes nothing rather than guessing.
	const missing={sessionManager:{buildContextEntries:()=>[{type:'compaction',id:'gone',summary:'s',firstKeptEntryId:'gone'},message('a',user('继续'))],getBranch:()=>[]}} as unknown as ExtensionContext;
	assert.deepEqual(recentUserMessages(missing),['继续']);
});
