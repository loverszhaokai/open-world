import postgres from 'postgres'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')
const iid = (await sql`select id from issues where identifier='PEN-2495'`)[0].id
const iss = (await sql`select status, execution_workspace_id, execution_workspace_preference from issues where id=${iid}`)[0]
console.log('issue:', iss.status, iss.execution_workspace_id?.slice(0,8), iss.execution_workspace_preference)
const runs = await sql`select id, status, error_code, created_at, finished_at,
   result_json->'executionWorkspaceReuse' as reuse, left(coalesce(error,''),120) as err
   from heartbeat_runs where coalesce(native_issue_id, issue_id) = ${iid} order by created_at`
for (const r of runs) console.log(r.id.slice(0,8), r.status, r.error_code ?? '', r.created_at.toISOString(), r.finished_at?.toISOString() ?? '', r.reuse ? JSON.stringify(r.reuse) : '', r.err)
const acts = await sql`select created_at, action, left(details::text,200) as d from activity_log where entity_id = ${iid} order by created_at`
for (const a of acts) console.log('ACT', a.created_at.toISOString(), a.action, '|', a.d)
await sql.end()
