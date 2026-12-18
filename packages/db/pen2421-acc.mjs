import postgres from 'postgres'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')

const DEPLOY = '2026-12-15T02:58:25Z'

const rows = await sql`
select i.identifier, r.id as run_id, r.finished_at, r.error_code,
       (select min(a.created_at) from activity_log a
          where a.entity_id = i.id::text
            and a.action = 'issue.fresh_workspace_retry_requested'
            and a.created_at >= r.finished_at) as auto_retry_at,
       (select min(a.created_at) from activity_log a
          where a.entity_id = i.id::text and a.action = 'issue.updated'
            and a.details->>'status' = 'blocked'
            and a.created_at >= r.finished_at) as blocked_at,
       i.status as current_status
  from heartbeat_runs r
  join issues i on i.id = coalesce(r.native_issue_id, r.issue_id,
                                   nullif(r.context_snapshot->>'issueId','')::uuid)
 where r.status = 'failed'
   and r.error like '%requested inherited execution workspace reuse%'
   and r.finished_at > now() - interval '24 hours'
 order by r.finished_at desc`
console.log('=== acceptance SQL (24h) ===')
console.table(rows.map(r => ({...r, post_deploy: r.finished_at > new Date(DEPLOY)})))

const b4 = await sql`select id, status, error_code, started_at, finished_at, left(coalesce(error,''),200) as err,
   result_json->'executionWorkspaceReuse' as reuse
  from heartbeat_runs where id::text like 'b40009e0%'`
console.log('=== PEN-531 auto-retry run b40009e0 ===')
console.log(b4)

const i531 = await sql`select identifier, status, execution_workspace_id, execution_workspace_preference, updated_at
  from issues where identifier = 'PEN-531'`
console.log('=== PEN-531 issue ===', i531)

await sql.end()
