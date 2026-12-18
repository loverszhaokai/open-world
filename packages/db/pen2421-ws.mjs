import postgres from 'postgres'
import fs from 'node:fs'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')
const [w] = await sql`select id,name,status,mode,strategy_type,project_id,project_workspace_id,source_issue_id,cwd,provider_ref,closed_at,cleanup_reason,last_used_at
  from execution_workspaces where id='a3925ae7-6c93-4a83-b952-7de67928507d'`
console.log(w)
console.log('cwd exists on disk:', w.cwd ? fs.existsSync(w.cwd) : 'n/a')
await sql.end()
