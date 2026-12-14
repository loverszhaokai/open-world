import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, probe } from './workspace-reaper-probe.mjs';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const start = Date.parse('2026-12-13T00:00:00Z');
function sample(at, checked, gate, failed=0) {
  return { status:'ok', processStartedAt:'boot1', workspaceReaper:{activeCountStatus:'ok', activeWorkspaces:3,
    reaper:{since:'s1',sweeps:Math.floor((at-start)/60000)+1,completedAt:new Date(at).toISOString(),totals:{checked, skippedDeliveryState:gate,skippedUndelivered:failed}}}};
}
test('24h continuous combined skips alert; exactly 90% resets; counters remain separate',()=>{
 let previous=evaluate(null,sample(start,0,0),start).state;let out;
 for(let minute=1;minute<=1441;minute++) { const at=start+minute*60000;
   out=evaluate(previous,sample(at,minute*100,minute*70,minute*25),at); previous=out.state;
   if(minute<=1440) assert.deepEqual(out.alerts,[]);
 }
 assert.deepEqual(out.alerts,['reaper_gate_skip_over_90_percent_for_24h']);
 assert.deepEqual(out.ratios,{inspection:0.25,deliveryState:0.7,combined:0.95});
 out=evaluate(previous,sample(start+1442*60000,144200,1441*70+90,1441*25),start+1442*60000);
 assert.equal(out.state.highSince,null);
});
test('gap, restart, stale and counter rollback cannot manufacture a full day',()=>{
 const previous={...evaluate(null,sample(start,100,99),start).state,highSince:start-86400000};
 assert.equal(evaluate(previous,sample(start+700000,200,198),start+700000).state.highSince,null);
 const restarted=sample(start+60000,200,198);restarted.processStartedAt='boot2';
 assert.equal(evaluate(previous,restarted,start+60000).state.highSince,null);
 assert.equal(evaluate(previous,sample(start+60000,100,99),start+60000).state.highSince,null);
 assert.equal(evaluate(previous,sample(start+60000,1,1),start+60000).state.highSince,null);
 assert.ok(evaluate(previous,sample(start,100,99),start+700000).alerts.includes('reaper_observation_unavailable'));
});
test('real delayed HTTP response alerts on end-to-end latency; timeout is an alert',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'reaper-probe-'));
 const server=createServer((req,res)=>setTimeout(()=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(sample(Date.now(),100,99)));},70));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {
  const options={url:`http://127.0.0.1:${server.address().port}/api/health`,statePath:join(directory,'state.json'),latencyMs:20};
  assert.ok((await probe(options)).alerts.includes('health_latency_over_threshold'));
  assert.ok((await probe({...options,timeoutMs:5})).alerts.includes('health_probe_failed'));
  assert.equal(JSON.parse(await readFile(options.statePath,'utf8')).highSince,null);
  assert.equal((await probe(options)).highSince,null);
 } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true});}
});

test('one-minute polling preserves a 25h high-skip streak across five-minute scans',()=>{
 let previous=evaluate(null,sample(start,0,0),start).state;
 let firstAlert=null;
 for(let minute=1;minute<=1500;minute++) {
  const page=Math.floor(minute/5), completed=start+page*5*60000;
  const out=evaluate(previous,sample(completed,page*100,page*70,page*25),start+minute*60000);
  if(minute>=5) assert.equal(out.state.highSince,start+5*60000);
  if(out.alerts.includes('reaper_gate_skip_over_90_percent_for_24h')) firstAlert ??= minute;
  previous=JSON.parse(JSON.stringify(out.state)); // persisted state across probe invocations
 }
 assert.equal(firstAlert,1445); // 24h after the first measured high ratio; never early
});
test('unchanged pages preserve state, new empty pages and stale repeated pages reset it',()=>{
 const initial=evaluate(null,sample(start,0,0),start).state;
 const high=evaluate(initial,sample(start+60000,100,95),start+60000).state;
 const duplicate=evaluate(high,sample(start+60000,100,95),start+120000);
 assert.equal(duplicate.state.highSince,start+60000);
 assert.equal(duplicate.ratios,null);
 assert.equal(evaluate(duplicate.state,sample(start+180000,100,95),start+180000).state.highSince,null);
 const stale=evaluate(duplicate.state,sample(start+60000,100,95),start+660001);
 assert.equal(stale.state.highSince,null);
 assert.ok(stale.alerts.includes('reaper_observation_unavailable'));
 const rollback=sample(start+180000,200,190);rollback.workspaceReaper.reaper.sweeps=1;
 assert.equal(evaluate(high,rollback,start+180000).state.highSince,null);
});
test('multiple completed pages use the aggregate counter delta, not mean page ratios',()=>{
 const initial=evaluate(null,sample(start,0,0),start).state;
 const high=evaluate(initial,sample(start+60000,100,95),start+60000).state;
 // Between polls: page A has 1/1 gate skip; page B has 0/99. Aggregate is 1/100.
 const mixed=sample(start+180000,200,96);
 const result=evaluate(high,mixed,start+180000);
 assert.equal(result.ratios.combined,0.01);
 assert.equal(result.state.highSince,null);
});
