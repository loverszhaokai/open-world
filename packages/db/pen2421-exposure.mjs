import postgres from 'postgres'
import fs from 'node:fs'
const sql = postgres('postgres://paperclip:paperclip@127.0.0.1:54330/paperclip')
const rows = await sql`
select i.identifier, i.status, w.id as ws, w.name as ws_name, w.status as ws_status, w.cwd
  from issues i join execution_workspaces w on w.id = i.execution_workspace_id
 where i.execution_workspace_preference = 'reuse_existing'
   and i.status in ('todo','in_progress','in_review')
 order by i.identifier`
let missing = 0, archived = 0
const bad = []
for (const r of rows) {
  const exists = r.cwd ? fs.existsSync(r.cwd) : false
  if (!exists) { missing++; bad.push({...r, exists}) }
  if (r.ws_status !== 'active') archived++
}
console.log(`bound reuse_existing & live status: ${rows.length}; cwd missing on disk: ${missing}; ws not active: ${archived}`)
console.table(bad.slice(0, 25).map(r => ({ id: r.identifier, st: r.status, ws: r.ws.slice(0,8), ws_name: r.ws_name, ws_status: r.ws_status, cwd_exists: r.exists })))
await sql.end()
