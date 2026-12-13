#!/usr/bin/env node
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY = 86_400_000;
const MAX_GAP = 10 * 60_000;
export function evaluate(previous, sample, now = Date.now()) {
  const alerts = [];
  const r = sample.workspaceReaper?.reaper;
  const fresh = r && now - Date.parse(r.completedAt) >= 0 && now - Date.parse(r.completedAt) <= MAX_GAP;
  const compatible = fresh && previous?.boot === sample.processStartedAt && previous?.since === r.since
    && now >= previous.at && now - previous.at <= MAX_GAP;
  const delta = compatible ? Object.fromEntries(Object.entries(r.totals).map(([k, v]) => [k, v - (previous.totals[k] ?? 0)])) : null;
  const valid = delta && Object.values(delta).every(v => Number.isFinite(v) && v >= 0);
  // A poll is not a completed sweep. Keep the page identity in persisted state
  // so a one-minute poll does not erase a streak between five-minute sweeps.
  const hasPageIdentity = compatible && Number.isSafeInteger(r.sweeps)
    && Number.isSafeInteger(previous.sweeps);
  const newPages = hasPageIdentity && r.sweeps > previous.sweeps
    && Date.parse(r.completedAt) >= Date.parse(previous.completedAt);
  const unchanged = hasPageIdentity && r.sweeps === previous.sweeps
    && r.completedAt === previous.completedAt && valid && Object.values(delta).every(v => v === 0);
  let highSince = compatible ? previous.highSince ?? null : null;
  let ratios = null;
  if (!fresh) { alerts.push('reaper_observation_unavailable'); highSince = null; }
  if (newPages && valid && delta.checked > 0) {
    ratios = { inspection: delta.skippedUndelivered / delta.checked,
      deliveryState: delta.skippedDeliveryState / delta.checked,
      combined: (delta.skippedUndelivered + delta.skippedDeliveryState) / delta.checked };
    highSince = ratios.combined > 0.9 ? highSince ?? now : null;
  } else if (!unchanged) {
    // A newly completed empty page, reset, malformed identity or counter
    // rollback breaks the evidence. Repeated fresh reads alone do not.
    highSince = null;
  }
  if (highSince !== null && now - highSince >= DAY) alerts.push('reaper_gate_skip_over_90_percent_for_24h');
  if (sample.workspaceReaper?.activeCountStatus !== 'ok') alerts.push('active_workspace_count_unavailable');
  return { alerts, ratios, state: { at: now, boot: sample.processStartedAt, since: r?.since,
    sweeps: r?.sweeps, completedAt: r?.completedAt, totals: r?.totals, highSince } };
}

export async function probe({ url, statePath, latencyMs = null, timeoutMs = 10000 }) {
  let previous;
  try { previous = JSON.parse(await readFile(statePath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const started = performance.now();
  let sample;
  try {
    const headers = process.env.PAPERCLIP_API_KEY ? { Authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}` } : {};
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    sample = await response.json();
    if (!response.ok || sample.status !== 'ok') throw new Error('unhealthy response');
  } catch {
    // A failed probe breaks continuous evidence; do not count an outage as high skips.
    await save(statePath, { at: Date.now(), highSince: null });
    return { status: 'alert', alerts: ['health_probe_failed'], latencyMs: performance.now() - started };
  }
  const elapsed = performance.now() - started;
  const result = evaluate(previous?.url === url ? previous : null, sample);
  if (latencyMs !== null && elapsed > latencyMs) result.alerts.push('health_latency_over_threshold');
  await save(statePath, { ...result.state, url });
  return { status: result.alerts.length ? 'alert' : 'ok', alerts: result.alerts,
    sampledAt: new Date().toISOString(), latencyMs: elapsed, latencyThresholdMs: latencyMs,
    latencyCalibration: latencyMs === null ? 'pending_post_first_train_measurement' : 'configured',
    ratios: result.ratios, highSince: result.state.highSince, workspaceReaper: sample.workspaceReaper ?? null };
}
async function save(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, file);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=')));
  const base = args.url ?? process.env.PAPERCLIP_API_URL;
  if (!base || !args.state) throw new Error('Required: --url=http://host:port --state=/persistent/path/state.json');
  const url = new URL('/api/health?workspaceMetrics=1', base).href;
  const latencyMs = args['latency-ms'] === undefined ? null : Number(args['latency-ms']);
  if (latencyMs !== null && (!Number.isFinite(latencyMs) || latencyMs <= 0)) throw new Error('Invalid latency threshold');
  do {
    const result = await probe({ url, statePath: resolve(args.state), latencyMs });
    console.log(JSON.stringify(result));
    if (!('watch' in args)) { process.exitCode = result.alerts.length ? 2 : 0; break; }
    // Sequential loop: at most one request in flight, including when health stalls.
    await new Promise(resolve => setTimeout(resolve, 60000));
  } while (true);
}
