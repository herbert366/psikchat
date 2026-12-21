// Archived rows are physically separate from the live retrieval table. Old
// routes, weekly SQL, embeddings, and legacy binaries cannot accidentally
// retrieve an archived row. IDs/aliases survive a reversible move.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const numeric = /^[1-9][0-9]{0,15}$/
const fields = 'id,public_uuid,text,created_at,updated_at,feedback_score,usage_count,embedding,status_history_json'
const hosts = new Set(['127.0.0.1','localhost','[::1]','psikchat.localhost','psikchat-fixture.localhost'])
const peers = new Set(['127.0.0.1','::1','::ffff:127.0.0.1'])
export function isPrivateLocalSurface(req,url,surface,{requireOrigin=false}={}) {
  const h=req.headers
  return peers.has(req.socket.remoteAddress) && hosts.has(url.hostname) &&
    h.host?.toLowerCase()===url.host.toLowerCase() &&
    h['sec-fetch-site']==='same-origin' && h['x-psykchat-surface']===surface &&
    (h.origin===url.origin||(!requireOrigin&&h.origin===undefined)) &&
    (h['x-forwarded-host']===undefined||h['x-forwarded-host'].toLowerCase()===url.host.toLowerCase()) &&
    (h['x-forwarded-for']===undefined||h['x-forwarded-for'].split(',').every(x=>peers.has(x.trim()))) &&
    h.forwarded===undefined
}

export const isPrivateMemorySurface=(req,url)=>isPrivateLocalSurface(req,url,'memory-settings')

export function createMemoryLifecycle(db,{deleteReferences}={}) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_archived (
    id INTEGER PRIMARY KEY, public_uuid TEXT UNIQUE NOT NULL, text TEXT NOT NULL,
    created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, feedback_score REAL NOT NULL,
    usage_count INTEGER NOT NULL, embedding BLOB NOT NULL, status_history_json TEXT NOT NULL,
    archived_at DATETIME NOT NULL
  )`)
  const inLive=db.prepare('SELECT id FROM memories WHERE public_uuid=?')
  const inArchive=db.prepare('SELECT id FROM memory_archived WHERE public_uuid=?')
  const alias=db.prepare('SELECT public_uuid FROM memory_legacy_aliases WHERE legacy_id=?')
  const moveOut=db.prepare(`INSERT INTO memory_archived(${fields},archived_at) SELECT ${fields},? FROM memories WHERE id=?`)
  const moveIn=db.prepare(`INSERT INTO memories(${fields}) SELECT ${fields} FROM memory_archived WHERE id=?`)
  const dropLive=db.prepare('DELETE FROM memories WHERE id=?')
  const dropArchived=db.prepare('DELETE FROM memory_archived WHERE id=?')
  const list=db.prepare('SELECT public_uuid AS id,text,created_at,updated_at,archived_at FROM memory_archived ORDER BY archived_at DESC,id DESC')
  const key=id=>{
    if(typeof id!=='string')return null
    if(uuid.test(id))return id.toLowerCase()
    if(numeric.test(id)&&Number.isSafeInteger(Number(id)))return alias.get(Number(id))?.public_uuid??null
    return null
  }
  const transact=f=>{
    db.exec('BEGIN IMMEDIATE')
    try {const result=f();db.exec('COMMIT');return result}
    catch(e){db.exec('ROLLBACK');throw e}
  }
  return {
    list:()=>list.all(),
    move(reference, archived) {
      return transact(()=>{
        const id=key(reference)
        if(!id)return false
        const live=inLive.get(id), hiding=inArchive.get(id)
        if(live&&hiding)throw new Error('duplicate_memory_partition')
        if(archived&&live){moveOut.run(new Date().toISOString(),live.id);dropLive.run(live.id);return true}
        if(!archived&&hiding){moveIn.run(hiding.id);dropArchived.run(hiding.id);return true}
        return Boolean(archived ? hiding : live)
      })
    },
    drop(reference,{allowArchived=false}={}) {
      return transact(()=>{
        const id=key(reference)
        if(!id)return false
        const live=inLive.get(id), hiding=allowArchived?inArchive.get(id):null
        if(live&&hiding)throw new Error('duplicate_memory_partition')
        const row=live??hiding
        if(!row)return false
        if(live)dropLive.run(row.id);else dropArchived.run(row.id)
        deleteReferences?.(row.id)
        return true
      })
    },
  }
}
