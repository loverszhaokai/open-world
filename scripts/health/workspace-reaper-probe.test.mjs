import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, probe } from './workspace-reaper-probe.mjs';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const start = Date.parse('2026-12-13T00:00:00Z');
function sample(at, checked, gate, failed=0) {
  return { status:'ok', processStartedAt:'boot1', workspaceReaper:{activeCountStatus:'ok', activeWorkspaces:3,
    reaper:{since:'s1',completedAt:new Date(at).toISOString(),totals:{checked, skippedDeliveryState:gate,skippedUndelivered:failed}}}};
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
 } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true});}
});
