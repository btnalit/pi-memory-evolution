import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from './memory-store.ts';
import { Database } from './sqlite.ts';
import { DEFAULT_POLICY } from './routing-policy.ts';

const source = (id: string) => ({id,scope:'/fixture',kind:'user' as const,content:'Remember Atlas uses SQLite.',createdAt:new Date().toISOString()});
test('different sources/providers in four processes share one atomic request slot', async () => {
 let dir: string | undefined;
 try {
  dir = mkdtempSync(join(tmpdir(),'pme-budget-processes-'));
  writeFileSync(join(dir,'recovery.json'),JSON.stringify({callsPerHour:1}));
  const s = new MemoryStore(dir); for (let i=0;i<4;i++) s.capture(source(`s${i}`)); s.close();
  const results = await Promise.all(Array.from({length:4},async (_,i) => {
   const code = `import {MemoryStore} from ${JSON.stringify(new URL('./memory-store.ts',import.meta.url).href)};const s=new MemoryStore(${JSON.stringify(dir)});console.log(s.beginEvolution('s${i}',true,undefined,Date.now(),'p${i}/model')?1:0);s.close();`;
   const result = await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{timeout:10000});
   return Number(result.stdout.trim());
  }));
  assert.equal(results.reduce((a,b)=>a+b,0),1);
  const db = new Database(join(dir,'memory.sqlite'));
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_calls').get()!.n,1); }
  finally { db.close(); }
 } finally { if (dir) rmSync(dir,{recursive:true,force:true}); }
});

test('a source is not used up by calls that were called off, and the hour still counts them; from the fourth in a day on it rests before the next', () => {
 const dir = mkdtempSync(join(tmpdir(),'pme-called-off-')), policy = { ...DEFAULT_POLICY, callsPerHour: 3, sourceCalls: 2 };
 const s = new MemoryStore(dir, { policy });
 try {
  s.capture(source('s'));
  let now = Date.now(), n = 0;
  const hour = 3_600_000, off = () => { for (let run; (run = s.beginEvolution('s',false,undefined,now,'p/m')); n++) s.failEvolution(run,'cancelled',now += 90_000); return n; };
  assert.deepEqual([off(), s.pausedJobs()], [3, 0], 'the ceiling for the hour holds it, not its own');
  now += hour;
  // Sessions shorter than the call would have it sent at every start.
  for (const rest of [1, 2, 4, 6, 6]) { const was = n; assert.equal(off(), was + 1); now += rest * hour - 1; assert.equal(off(), was + 1, `${rest} h`); now += 1; }
  assert.equal(s.pausedJobs(), 0);
  now += 24 * hour; n = 0; assert.equal(off(), 3, 'a day without one: as at first');
  now += hour;
  for (let k = 0; k < 2; k++) { s.failEvolution(s.beginEvolution('s',false,undefined,now,'p/m')!,'timeout',now += 1000); now += 3_600_000; }
  assert.equal(s.pausedJobs(), 1, 'two that failed use it up');
  s.failEvolution(s.beginEvolution('s',true,undefined,now,'p/m')!,'cancelled',now += 1000);
  assert.equal(s.pausedJobs(), 1, 'one the person asked for and broke off leaves it as it was');
 } finally { s.close(); rmSync(dir,{recursive:true,force:true}); }
});
test('cancelling/reopening does not re-arm the single format correction', () => {
 let dir: string | undefined, s: MemoryStore | undefined;
 try {
  dir = mkdtempSync(join(tmpdir(),'pme-correction-'));
  s = new MemoryStore(dir);
  s.capture(source('s'));
  s.failEvolution(s.beginEvolution('s',true,undefined,Date.now(),'p/m')!,'invalid_output');
  const correction = s.beginEvolution('s',true,undefined,Date.now(),'p/m')!;
  assert.equal(correction.correctOutput,true); s.failEvolution(correction,'cancelled');
  const reopened = new MemoryStore(dir);
  try {
   const next = reopened.beginEvolution('s',true,undefined,Date.now(),'p/m')!;
   assert.equal(next.correctOutput,false); reopened.failEvolution(next,'cancelled');
  } finally { reopened.close(); }
 } finally { s?.close(); if (dir) rmSync(dir,{recursive:true,force:true}); }
});
