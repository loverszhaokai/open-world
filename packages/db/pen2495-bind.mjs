import postgres from 'postgres'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')
const r = await sql`
update issues set execution_workspace_id = 'a3925ae7-6c93-4a83-b952-7de67928507d',
                  execution_workspace_preference = 'reuse_existing',
                  updated_at = now()
 where identifier = 'PEN-2495'
 returning identifier, status, execution_workspace_id, execution_workspace_preference`
console.log(r)
const runs = await sql`select id, status, error_code, created_at, started_at, finished_at from heartbeat_runs
  where coalesce(native_issue_id, issue_id) = (select id from issues where identifier='PEN-2495') order by created_at`
console.log('runs so far:', runs)
await sql.end()
