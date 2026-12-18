import postgres from 'postgres'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')
const iid = (await sql`select id from issues where identifier='PEN-2495'`)[0].id
for (let i = 0; i < 20; i++) {
  const runs = await sql`select id, status, error_code, created_at, finished_at,
    result_json->'executionWorkspaceReuse' as reuse, left(coalesce(error,''),140) as err
    from heartbeat_runs where coalesce(native_issue_id, issue_id) = ${iid} order by created_at`
  const iss = (await sql`select status, execution_workspace_id from issues where id=${iid}`)[0]
  console.log(new Date().toISOString(), 'issue:', iss.status, iss.execution_workspace_id?.slice(0,8),
    '| runs:', runs.map(r => `${r.id.slice(0,8)}:${r.status}${r.error_code? '/'+r.error_code : ''}${r.reuse? '+evidence':''}`).join(' '))
  if (runs.length > 1 || (runs[0] && runs[0].status !== 'running')) {
    if (runs.some(r => r.reuse) || runs.length > 1) { console.log(JSON.stringify(runs, null, 1)); break }
  }
  await new Promise(r => setTimeout(r, 10000))
}
await sql.end()
