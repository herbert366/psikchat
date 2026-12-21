import {execFile} from 'node:child_process'
import {lstat, readdir, realpath} from 'node:fs/promises'
import {isAbsolute, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createCounselor} from './counselorEvidence.mjs'

export const LOCAL_BOOKS_LENS = 'local-books'
const script = fileURLToPath(new URL('./counselorBooks.py', import.meta.url))
const indexScript = fileURLToPath(new URL('./counselorBookIndex.py', import.meta.url))
const authorLens = /^books-author-[a-f0-9]{64}$/

function readLocalBooks(root, query, indexDirectory) {
  return new Promise((resolve,reject) => {
    const env = Object.fromEntries(['PATH','SystemRoot','LOCALAPPDATA','USERPROFILE','TEMP','TMP']
      .flatMap(k => process.env[k] ? [[k,process.env[k]]] : []))
    const child = execFile(process.platform === 'win32' ? 'python' : 'python3',
      ['-I','-B','-X','utf8',...(indexDirectory?[indexScript,root,indexDirectory]:[script,root])],
      {env,windowsHide:true,timeout:query.mode==='refresh'?24000:indexDirectory?1300:16000,maxBuffer:12*1024*1024},
      (error,stdout) => {
        if (error) { reject(new Error('local_books_unavailable')); return }
        try { resolve(JSON.parse(stdout)) } catch { reject(new Error('invalid_books_response')) }
      })
    child.stdin.on('error',()=>{}) // The child can reject before accepting stdin.
    child.stdin.end(JSON.stringify(query),'utf8')
  })
}

function validateRoot(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || root.startsWith('\\\\') || root.startsWith('//'))
    throw new TypeError('absolute_local_books_root_required')
}

export async function listLocalBookLenses({root} = {}) {
  validateRoot(root)
  const result = await readLocalBooks(root,{mode:'lenses'})
  return result.lenses
}

async function fingerprint(root) {
  const canonical = await realpath(root)
  if (canonical !== resolve(root)) throw new Error('invalid_root_identity')
  const info=await lstat(root,{bigint:true})
  if (!info.isDirectory()) throw new Error('invalid_root')
  const rootIdentity=[info.dev,info.ino].join(':')
  const names=(await readdir(root)).filter(name=>name.toLowerCase().endsWith('.epub')).sort()
  if (names.length > 64) throw new Error('library_budget')
  const stats=[]
  for (const name of names) {
    const info=await lstat(join(root,name),{bigint:true})
    stats.push([name,info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs,info.mode].map(String).join('\0'))
  }
  return [rootIdentity,...stats].join('\0\0')
}

export function createLocalBookCounselor({root,indexDirectory} = {}) {
  validateRoot(root)
  if (indexDirectory !== undefined) validateRoot(indexDirectory)
  let pending, cache, indexing, ready, rejected
  async function refreshIndex() {
    if (!indexDirectory) throw new Error('books_index_disabled')
    if (indexing) return indexing
    indexing=(async()=>{
      const signature=await fingerprint(root)
      const result=await readLocalBooks(root,{mode:'refresh'},indexDirectory)
      if (signature!==await fingerprint(root)) throw new Error('books_changed_during_index')
      ready=signature
      rejected=undefined
      return result
    })().catch(error=>{
      ready=undefined
      rejected=Date.now()
      throw error
    }).finally(()=>{indexing=undefined})
    return indexing
  }
  if (indexDirectory) queueMicrotask(()=>{void refreshIndex().catch(()=>{})})
  const consult = async query => {
    // Validate with the same API contract as every other curated lens before reading.
    const lensId = query?.lensId
    const trustedLens = lensId === LOCAL_BOOKS_LENS || (typeof lensId === 'string' && authorLens.test(lensId))
    const blank = createCounselor({lenses:trustedLens?[{id:lensId,sourceIds:[]}]:[],readSource:()=>null})
    const checked = await blank(query)
    if (checked.status !== 'no_curated_sources') return checked
    const status = (value) => ({lensId,status:value,citations:[],gaps:[],inspected:0,matches:0,omitted:0,payloadBytes:2})
    if (!query.terms.some(term=>/[\p{L}\p{N}]/u.test(term))) return status('no_terms')
    const input = {lens:lensId,terms:query.terms}
    const key = JSON.stringify(input)
    if (indexDirectory) {
      let signature
      try { signature=await fingerprint(root) } catch { return status('unavailable') }
      if (signature!==ready) {
        if (rejected!==undefined && Date.now()-rejected<30000) return status('unavailable')
        void refreshIndex().catch(()=>{})
        return status('warming')
      }
      if (pending && pending.key !== key) return status('busy')
      if (!pending) {
        const promise=(async()=>{
          const result=await readLocalBooks(root,{...input,mode:'lookup'},indexDirectory)
          if (signature!==await fingerprint(root)) return {needs_refresh:true}
          return result
        })()
        pending={key,promise:promise.finally(()=>{pending=undefined})}
      }
      let result
      try { result=await pending.promise } catch { return status('unavailable') }
      if (result.needs_refresh) {
        ready=undefined
        void refreshIndex().catch(()=>{})
        return status('warming')
      }
      if (result.too_broad) return status('query_too_broad')
      if (result.unknown) return status('unknown_lens')
      return createCounselor({lenses:[{id:lensId,sourceIds:Object.keys(result.sources)}],
        readSource:id=>result.sources[id]})(query)
    }
    if (pending && pending.key !== key) return status('busy')
    if (!pending) {
      // Same query may reuse one bounded result only after all EPUB identities are rechecked.
      // Never reuse across a different lens, query or file change. No state is written to disk.
      const promise = (async () => {
        const before = await fingerprint(root)
        if (cache?.key === key && cache.fingerprint === before && Date.now() <= cache.expires)
          return cache.result
        cache = undefined
        const result = await readLocalBooks(root,input)
        if (before !== await fingerprint(root)) throw new Error('books_changed_during_read')
        cache = {key,fingerprint:before,result,expires:Date.now()+5*60*1000}
        return result
      })()
      pending = {key,promise:promise.finally(()=>{pending=undefined})}
    }
    let result
    try { result = await pending.promise } catch { return status('unavailable') }
    if (result.unknown) return status('unknown_lens')
    return createCounselor({lenses:[{id:lensId,sourceIds:Object.keys(result.sources)}],
      readSource:id=>result.sources[id]})(query)
  }
  return Object.assign(consult,indexDirectory?{refreshIndex}:{})
}