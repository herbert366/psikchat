import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'

const execute = promisify(execFile)
const script = fileURLToPath(new URL('./weeklySnapshot.py', import.meta.url))
const source = fileURLToPath(new URL('./weeklyEvidence.py', import.meta.url))
const knowledgeScript = fileURLToPath(new URL('./weeklyKnowledgeEvidence.py', import.meta.url))
async function readLocal(args,timeout,maxBuffer) {
  const keys = ['PATH','SystemRoot','LOCALAPPDATA','USERPROFILE','TEMP','TMP']
  if (args[0] === knowledgeScript) keys.push('PSYKCHAT_VAULT_ROOT')
  const env = Object.fromEntries(keys
    .flatMap(k => process.env[k] ? [[k, process.env[k]]] : []))
  const {stdout} = await execute(process.platform === 'win32' ? 'python' : 'python3',
    ['-I','-B','-X','utf8',...args], {env, windowsHide:true, timeout, maxBuffer})
  return JSON.parse(stdout)
}


const hasFocusAttention = report=>{
  const x=report?.sources?.focus?.attention
  return x!=null&&typeof x==='object'&&Array.isArray(x.signals)&&x.signals.length<=5&&
    ['observed','partial','unavailable','no_observed_activity'].includes(x.status)&&
    ['observed_ms','classified_ms','unclassified_ms'].every(k=>x[k]===null||Number.isSafeInteger(x[k])&&x[k]>=0)
}
const coverageRank = new Map([['unavailable',0],['partial',1],['observed',2],['no_observed_activity',2],['no_confirmed_intervals',2]])
const sameWindow = (a,b) => a?.from_inclusive===b?.from_inclusive&&a?.to_exclusive===b?.to_exclusive&&a?.zone===b?.zone
const hasEqualCoverage = (live,snapshot) => ['focus','work_timer','pyxis'].every(key=>{
  const newer=coverageRank.get(live?.sources?.[key]?.status), older=coverageRank.get(snapshot?.sources?.[key]?.status)
  return newer!==undefined&&older!==undefined&&newer>=older
})

// Deployment can change the collector before the existing scheduler replaces
// its snapshot. Only a legacy *scheduled* observation gets a one-shot live
// read. Never amend a prior report with new per-source values: choose one
// observation as a whole and retain its own timestamp.
export function createWeeklyContractReader(readSnapshot,readLive,{now=Date.now}={}) {
  let attempted
  return async ()=>{
    const snapshot=await readSnapshot()
    if(snapshot?.observation?.mode!=='scheduled'||hasFocusAttention(snapshot))return snapshot
    const {window}=snapshot
    const end=typeof window?.to_exclusive==='string'?window.to_exclusive.slice(0,10):null
    const checked=snapshot.observation.checked_at
    if(window?.zone!=='America/Recife'||typeof window.from_inclusive!=='string'||
       typeof checked!=='string'||!Number.isFinite(Date.parse(checked))||Date.parse(checked)>now()||
       !/^\d{4}-\d{2}-\d{2}$/.test(end??''))return snapshot
    const key=[window.from_inclusive,window.to_exclusive,window.zone,checked].join('|')
    if(attempted?.key!==key){
      const candidate=Promise.resolve().then(async ()=>{
        const live=await readLive(end)
        if(live?.version!==snapshot.version||!sameWindow(live?.window,window)||!hasFocusAttention(live)||
           !['observed','partial','no_observed_activity'].includes(live.sources.focus.attention.status)||
           !hasEqualCoverage(live,snapshot))return null
        return {...live,observation:{mode:'live',checked_at:new Date(now()).toISOString()}}
      }).catch(()=>null)
      attempted={key,candidate}
    }
    return await attempted.candidate??snapshot
  }
}

const readReport=createWeeklyContractReader(
  ()=>readLocal([script,'--for-chat'],70_000,131_072),
  end=>readLocal([source,'--end',end],55_000,131_072),
)

let knowledgeCache
async function readEvidence() {
  const report = await readReport()
  const start=report.window?.from_inclusive, end=report.window?.to_exclusive
  if (typeof start!=='string'||typeof end!=='string')return report
  const key=start+' '+end
  try {
    const knowledge=knowledgeCache?.key===key&&Date.now()-knowledgeCache.at<60_000
      ? knowledgeCache.data : await readLocal([knowledgeScript,start,end],15_000,131_072)
    if(knowledge?.vault?.status==='observed'&&knowledge?.pyxis?.status==='observed')knowledgeCache={key,at:Date.now(),data:knowledge}
    return {...report,knowledge}
  } catch {return {...report,knowledge:{vault:{status:'unavailable'},pyxis:{status:'unavailable'}}}}
}
export const readWeeklyTaskContext = ids => readLocal([source,'--task-context',...ids.map(String)],6_500,16_384)

// Shared by chat and HTTP; never writes or invokes a model.
export function createWeeklyAuditReader(collect = readEvidence) {
  let pending
  return () => (pending ??= Promise.resolve().then(collect).finally(() => {pending=undefined}))
}

export function weeklyAuditHandler(read = createWeeklyAuditReader()) {
  return async function audit(req,res) {
    const host = req.headers.host || ''
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    const origin = req.headers.origin
    const development = req.headers.host === 'localhost:8787' && origin === 'http://localhost:5173'
    const permitted = local && /^(?:localhost|127\.0\.0\.1|\[::1\]|psikchat\.localhost)(?::\d+)?$/.test(host)
      && (!origin || origin === 'http://' + host || development) && req.headers['sec-fetch-site'] !== 'cross-site'
    const headers = {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff', ...(permitted && development ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin'} : {})}
    const reply = (status, object) => {res.writeHead(status,headers);res.end(JSON.stringify(object))}
    if (!permitted) return reply(403,{error:'Consulta disponível apenas no PsykChat local.'})
    if (req.method !== 'GET') return reply(405,{error:'Use GET.'})
    try {
      reply(200,await read())
    } catch {reply(503,{error:'Não foi possível abrir o auditor local. Tente novamente.'})}
  }
}
