import postgres from 'postgres'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')

console.log('=== PEN-531 activity since 03:04 ===')
const acts = await sql`
select a.created_at, a.action, left(a.details::text, 260) as details
  from activity_log a
  join issues i on i.id::text = a.entity_id
 where i.identifier = 'PEN-531' and a.created_at >= '2026-12-15T03:04:00Z'
 order by a.created_at`
for (const r of acts) console.log(r.created_at.toISOString(), r.action, '|', r.details)

console.log('\n=== any run post-deploy carrying executionWorkspaceReuse evidence ===')
const ev = await sql`
select r.id, r.status, r.error_code, r.finished_at, r.result_json->'executionWorkspaceReuse' as reuse,
       coalesce(r.native_issue_id, r.issue_id, nullif(r.context_snapshot->>'issueId','')::uuid) as iid
  from heartbeat_runs r
 where r.result_json ? 'executionWorkspaceReuse'
   and r.result_json->'executionWorkspaceReuse' is not null
   and r.result_json->>'executionWorkspaceReuse' <> 'null'
   and r.finished_at > '2026-12-15T02:58:25Z'
 order by r.finished_at desc limit 20`
console.log(ev)

console.log('\n=== failed runs post-deploy, by error_code ===')
const codes = await sql`
select error_code, count(*) from heartbeat_runs
 where status='failed' and finished_at > '2026-12-15T02:58:25Z'
 group by 1 order by 2 desc`
console.log(codes)

console.log('\n=== fresh_workspace_retry_requested activity, all time ===')
const fr = await sql`
select a.created_at, i.identifier, left(a.details::text,200) as details
  from activity_log a left join issues i on i.id::text = a.entity_id
 where a.action = 'issue.fresh_workspace_retry_requested'
 order by a.created_at desc limit 10`
console.log(fr)
await sql.end()
