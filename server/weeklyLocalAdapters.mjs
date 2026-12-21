import { DatabaseSync } from 'node:sqlite'
import { listLocalMemoryEntries } from './localMemoryEntries.mjs'

const stop = new Set(['para','como','sobre','pela','pelo','entre','nesta','essa','esse','esses','isso','semanal','projeto','tarefa','concluida','todas','atual','that','this','with','from','task','work','project','about'])
function words(raw) {
  if (typeof raw !== 'string') return []
  return (raw.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .match(/[\p{Script=Latin}][\p{Script=Latin}\d-]{2,}/gu) ?? [])
    .filter(x => x.length <= 36 && !stop.has(x))
}

// This index is local and ephemeral. Never send the raw candidates to OpenRouter.
export function selectWeeklyArchiveCandidates(entries, terms, limit = 8) {
  const query = [...new Set((Array.isArray(terms) ? terms.slice(0,24) : []).flatMap(words))].slice(0,24)
  if (query.length < 2) return []
  const max = Math.max(0,Math.min(8, Number.isSafeInteger(limit) ? limit : 8))
  const docs = entries.flatMap(entry => {
    if (!entry || typeof entry.id !== 'string' || typeof entry.text !== 'string' ||
        !entry.id.startsWith('archive:') || entry.status !== 'local_archive' || entry.text.length > 1600) return []
    return [{entry, tokens:new Set(words(entry.text))}]
  })
  const counts = new Map(query.map(term=>[term, docs.filter(doc=>doc.tokens.has(term)).length]))
  return docs.flatMap(({entry,tokens})=>{
      const anchors=query.filter(t=>tokens.has(t))
      if(anchors.length<2) return []
      const score=anchors.reduce((n,t)=>n+1/Math.sqrt(counts.get(t)),0)
      return [{entry,score,coverage:anchors.length}]
    })
    .sort((a,b)=>b.coverage-a.coverage || b.score-a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0,max).map(({entry})=>({id:entry.id,sourceId:entry.version,text:entry.text}))
}

export function readWeeklyArchiveCandidates({dbPath,terms,limit}) {
  if (!Array.isArray(terms) || terms.length<2) return []
  const db=new DatabaseSync(dbPath,{readOnly:true})
  try { return selectWeeklyArchiveCandidates(listLocalMemoryEntries(db,{includeArchived:false}),terms,limit) }
  finally { db.close() }
}
