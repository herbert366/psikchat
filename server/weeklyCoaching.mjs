import { weeklyPeriod } from './weeklyMentor.mjs'
import { knowledgeFacts } from './weeklyKnowledge.mjs'

const clean=x=>typeof x==='string'?x.trim().replace(/\s+/g,' '):''
const formatDate=x=>typeof x==='string'&&/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(x)?x.slice(8,10)+'/'+x.slice(5,7):null
const ts=s=>s<3600?Math.floor(s/60)+' min':Math.floor(s/3600)+' h'+(Math.floor(s/60)%60?' '+Math.floor(s/60)%60+' min':'')
// Compare coverage signals without adding them or treating the focus category as confirmed work.
export function weeklyCoverageSignal(report) {
 const f=report.sources.focus,t=report.sources.work_timer
 if(f.status!=='observed'||t.status!=='observed')return null
 const classified=Math.floor(f.history_totals_ms?.earn/1000), confirmed=t.confirmed_seconds
 if(!Number.isSafeInteger(classified)||!Number.isSafeInteger(confirmed)||confirmed<=0||
    classified-confirmed<1800||confirmed>=classified/2)return null
 return {classified,confirmed}
}
export function weeklyCoverageQuestion(report) {
 const x=weeklyCoverageSignal(report)
 if(!x)return ''
 const period=weeklyPeriod(report)
 const previous=report.observation?.mode==='previous'
 const opening=previous?(period?'No último período com dados, de '+period:'No último período com dados')
  :(period?'Olhando tua semana de '+period:'Olhando tua semana')
 return opening+', vi uma diferença que vale conferir: o Focus Blocker marcou '+ts(x.classified)+' em atividades que contam pro teu saldo, mas no timer só aparecem '+ts(x.confirmed)+'. Você chegou a trabalhar sem ligar o timer, ou os dois registros mediram atividades diferentes?'
}
const trace=(method,reason,inputs=[])=>({method,reason,inputs})
const evidenceLabels=report=>{
 const {focus,work_timer:timer,pyxis}=report.sources
 return [...(focus.history_totals_ms?['focus']:[]),...(timer.confirmed_seconds!=null?['work_timer']:[]),
  ...(pyxis.completed_tasks_in_window||pyxis.currently_open_overdue_tasks_due_in_window||pyxis.current_goals||[report.knowledge?.notes,report.knowledge?.ideas,report.knowledge?.goals].some(section=>section?.status==='observed'||section?.status==='partial')?['pyxis']:[]),
  ...(report.knowledge?.vault&&['observed','partial'].includes(report.knowledge.vault.status)?['vault_metadata']:[])]
}


const asArray=(v,n=40)=>Array.isArray(v)?v.slice(0,n):[]
const count=v=>Number.isSafeInteger(v)&&v>=0?v:null
const sourceStatus=v=>['observed','partial','unavailable','not_configured','no_notes','no_observed_activity','no_confirmed_intervals'].includes(v)?v:'unavailable'
// These are opaque evidence IDs, never link targets or paths.
const stableId=v=>typeof v==='string'&&v.length<=100&&/^[A-Za-z0-9_-][\w.-]*(?::[A-Za-z0-9_-][\w.-]*)*$/.test(v)&&
 !/^(?:[a-z]|https?|file|data|javascript|mailto):/i.test(v)?v:Number.isSafeInteger(v)&&v>0?v:null
const taxonomy=new Set(['earn','spend','neutral','unclassified'])
const axes=['work_style','decision','goals']
function projectAttention(report){
 const field=report.sources.focus.attention
 if(!field)return undefined
 const status=sourceStatus(field.status)
 const visible=['observed','partial','no_observed_activity'].includes(status)
 return {status,observed_ms:visible?count(field.observed_ms):null,
   classified_ms:visible?count(field.classified_ms):null,unclassified_ms:visible?count(field.unclassified_ms):null,
   signals:visible?asArray(field.signals,5).flatMap((x,i)=>{
     const duration_ms=count(x?.duration_ms)
     return duration_ms===null?[]:[{option:i+1,category:taxonomy.has(x.category)?x.category:'unknown',duration_ms}]
   }):[]}
}
const canonicalTerms=x=>new Set((clean(x).slice(0,320).normalize('NFD').replace(/\p{M}/gu,'')
 .toLowerCase().match(/\p{L}{4,}/gu)??[]).slice(0,28))
const overlap=(a,b)=>[...a].filter(x=>b.has(x))
const sourceRef=(kind,id,stage,targetId)=>({kind,id,stage,...(targetId==null?{}:{targetId})})
const sameIds=(xs,ys)=>xs.length===ys.length&&xs.every((x,i)=>x.task_id===ys[i]?.task_id)

function actionPreference(profile){
 return asArray(profile?.preferences,12).find(x=>stableId(x?.id)!=null&&
    ['declared','corrected'].includes(x.source)&&x.kind==='weekly_task_action'&&
    ['define_done','protect_or_reschedule'].includes(x.value))??null
}
function goalPriority(profile){
 return asArray(profile?.preferences,12).find(x=>stableId(x?.id)!=null&&
    ['declared','corrected'].includes(x.source)&&x.kind==='priority_goal'&&stableId(x.goalId)!=null)??null
}
function goalBindings(report,tasks,goalPolicy) {
 const known=new Set(tasks.map(t=>t.task_id))
 const goals=asArray(report.knowledge?.goals?.items,12)
 return goalPolicy?new Set(goals.filter(g=>stableId(g?.id??g?.goalId)===goalPolicy.goalId)
    .flatMap(g=>asArray(g.taskIds,50)).filter(x=>known.has(x))):new Set()
}
function findMemoryMatches(tasks,memories){
 const active=asArray(memories,512).filter(m=>stableId(m?.id)!=null&&m.feedback_score>=0&&
   m.lastStatus!=='negative'&&canonicalTerms(m.text).size)
 const taskTerms=tasks.map(x=>[x.task_id,canonicalTerms(x.title)])
 const indices=active.map(m=>({id:m.id,kind:m.kind??'memory',sourceId:m.sourceId,terms:canonicalTerms(m.text)}))
 const result=new Map()
 for(const [taskId,terms] of taskTerms){
   const matches=indices.map(m=>({...m,terms:overlap(terms,m.terms)})).filter(m=>m.terms.length>=2)
     .filter(m=>taskTerms.filter(([,other])=>overlap(other,new Set(m.terms)).length===m.terms.length).length===1)
     .sort((a,b)=>b.terms.length-a.terms.length||Number(a.kind!=='memory')-Number(b.kind!=='memory')||String(a.id).localeCompare(String(b.id)))
   if(matches.length) result.set(taskId,matches[0])
 }
 return result
}
async function optionalLocal(read,args){
 if(typeof read!=='function')return null
 let timer
 try {
   return await Promise.race([Promise.resolve().then(()=>read(args)),
     new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1500)})])
 }catch{return null}
 finally{clearTimeout(timer)}
}
async function localInputs(report,tasks,{readMemo,readProfile,readArchive}) {
 let memories=null,profile=null,archive=null
 if(tasks.length&&report.observation?.mode!=='previous'){
   const terms=[...new Set(tasks.flatMap(t=>[...canonicalTerms(t.title)]))].slice(0,24)
   ;[memories,profile,archive]=await Promise.all([
     optionalLocal(readMemo),optionalLocal(readProfile,{axes:[...axes]}),terms.length>=2?optionalLocal(readArchive,{terms,limit:8}):null,
   ])
 }
 const context={memory:Array.isArray(memories)?'not_relevant':'unavailable',
   archiveMemory:Array.isArray(archive)?'not_relevant':'unavailable',
   profile:profile!=null?'not_used':'unavailable',counselor:'unavailable'}
 const goalPolicy=goalPriority(profile), preferred=goalBindings(report,tasks,goalPolicy)
 const active=asArray(memories,504)
 const recovered=asArray(archive,8).flatMap(m=>{
   const id=stableId(m?.id),sourceId=stableId(m?.sourceId)
   return id!=null&&sourceId!=null&&typeof m.text==='string'&&m.text.length<=320
     ?[{id,sourceId,text:m.text,kind:'archive_memory',feedback_score:0}]:[]
 })
 const matches=findMemoryMatches(tasks,[...active,...recovered])
 for(const m of matches.values())context[m.kind==='archive_memory'?'archiveMemory':'memory']='not_used'

 const base=tasks.slice()
 // Goal priority needs an explicit declaration AND a verified task-to-goal
 // relationship. Memory adds local relevance, never urgency: it can promote a
 // related item only inside the same priority/due group.
 const goalOrdered=base.slice().sort((a,b)=>Number(preferred.has(b.task_id))-Number(preferred.has(a.task_id)))
 const ranked=goalOrdered.slice()
 const groups=new Map()
 ranked.forEach((row,i)=>{
   if(preferred.has(row.task_id))return
   const group=row.due_date+' '+row.importance
   const ix=groups.get(group)??[]
   groups.set(group,[...ix,i])
 })
 for(const indices of groups.values()){
   const next=indices.map(i=>ranked[i]).sort((a,b)=>Number(matches.has(b.task_id))-Number(matches.has(a.task_id)))
   indices.forEach((i,j)=>{ranked[i]=next[j]})
 }
 const observed=asArray(Array.isArray(profile)?profile:profile?.signals,3).flatMap(x=>
   axes.includes(x?.axis)&&['declared','corrected'].includes(x.source)
     ?[{axis:x.axis,source:x.source,explicitRatingPresent:x.explicitRatingPresent===true,
       coverage:{hasEvidence:x.coverage?.hasEvidence===true,evidenceCount:count(x.coverage?.evidenceCount)}}]:[])
 return {context, observed, tasks:ranked.slice(0,3), base:base.slice(0,3), goalOrdered:goalOrdered.slice(0,3),
   preferred, goalPolicy, matches, actionPolicy:actionPreference(profile)}
}
function usedLocalInputs(selection,task,modelAction){
 if(!task)return {used:[],action:modelAction}
 const {base,tasks,goalOrdered,preferred,goalPolicy,matches,actionPolicy,context}=selection
 const moved=base.findIndex(x=>x.task_id===task.task_id)!==tasks.findIndex(x=>x.task_id===task.task_id)
 const used=[]
 if(moved&&!sameIds(base,tasks)){
   if(preferred.has(task.task_id)&&goalPolicy){
     context.profile='used'
     used.push(sourceRef('profile',goalPolicy.id,'local_selection',task.task_id))
   } else if(matches.has(task.task_id)&&goalOrdered.findIndex(x=>x.task_id===task.task_id)!==tasks.findIndex(x=>x.task_id===task.task_id)) {
     const m=matches.get(task.task_id)
     context[m.kind==='archive_memory'?'archiveMemory':'memory']='used'
     used.push({...sourceRef(m.kind,m.id,'local_selection',task.task_id),...(m.sourceId==null?{}:{sourceId:m.sourceId})})
   }
 }
 let action=modelAction
 if(actionPolicy&&actionPolicy.value!==modelAction){
   action=actionPolicy.value
   context.profile='used'
   used.push(sourceRef('profile',actionPolicy.id,'local_render',task.task_id))
 }
 return {used,action}
}
async function localCounselor(task,read,context){
 if(typeof read!=='function')return null
 if(!task){context.counselor='not_used';return null}
 const terms=[...canonicalTerms(task.title)].slice(0,8)
 if(!terms.length){context.counselor='not_used';return null}
 try{
   const x=await optionalLocal(read,{terms,maxBytes:2000,maxPassages:1})
   const item=asArray(x?.citations,1)[0]
   if(!['found','partial'].includes(x?.status)||!item){
     context.counselor=['no_match','over_budget'].includes(x?.status)?'not_relevant':'unavailable'
     return null
   }
   const id=stableId(item.sourceId), passageId=stableId(item.passageId), title=clean(item.title)
   const quote=typeof item.quote==='string'?item.quote.trim():''
   if(id==null||passageId==null||!title||title.length>180||!quote||Buffer.byteLength(quote,'utf8')>600||
      !['book','transcript','note'].includes(item.kind)||overlap(canonicalTerms(quote),new Set(terms)).length<2){
     context.counselor='not_relevant';return null
   }
   context.counselor='used'
   return {sourceId:id,passageId,kind:item.kind,title,quote,
      ...(typeof item.locator==='string'&&item.locator.length<=160?{locator:item.locator}:{})}
 }catch{return null}
}

function observedRelation(report){
 if(report.observation?.mode==='previous')return null
 const kk=report.knowledge
 const linked=count(kk?.goals?.linkedCompletions)
 const completed=count(kk?.completions?.count)
 const objectives=count(kk?.goals?.count)
 const signal=weeklyCoverageSignal(report)
 if(completed>0&&objectives>0&&linked===0&&
   ['observed','partial'].includes(kk.completions.status)&&['observed','partial'].includes(kk.goals.status)){
   const verifiedAgent = count(kk.completions.channels?.verified_agent)
   const opener = verifiedAgent>0 && verifiedAgent<=completed
     ? (verifiedAgent===1 ? 'Um agente marcou uma tarefa como conclu\u00edda nessa semana.' : 'Agentes marcaram '+verifiedAgent+' tarefas como conclu\u00eddas nessa semana.')
     : 'Teve entrega conclu\u00edda nessa semana.'
   return {kind:'goal_link_gap',
     text:opener+' Nesses registros, n\u00e3o apareceu v\u00ednculo com um objetivo. Isso n\u00e3o quer dizer que n\u00e3o houve avan\u00e7o. Na pr\u00f3xima entrega, escolha antes o objetivo que ela deve mover e registre o v\u00ednculo no Pyxis.',
     used:[sourceRef('pyxis_completions','completions','local_render'),sourceRef('pyxis_goal_links','goals','local_render')]}
 }
 if(signal)return {kind:'coverage_gap',
   text:'Confira se a pr\u00f3xima sess\u00e3o aparece nos dois registros. A diferen\u00e7a entre tempo categorizado e cronometrado n\u00e3o diz por si s\u00f3 quanto voc\u00ea produziu.',
   used:[sourceRef('focus','history_totals_ms','local_render'),sourceRef('work_timer','confirmed_seconds','local_render')]}
 return null
}
const appendInsight=(text,insight)=>insight?text+'\n\n'+insight.text:text

export function weeklyCoachingPrompt(kind,report,tasks){
 const {focus,work_timer:timer,pyxis}=report.sources
 const facts={
  attention:projectAttention(report),available_relation:observedRelation(report)?.kind,historical_fallback:report.observation?.mode==='previous',pyxis_status:sourceStatus(pyxis.status),
  completed:count(pyxis.completed_tasks_in_window?.count),overdue:count(pyxis.currently_open_overdue_tasks_due_in_window?.count),
  active_goals_count:count(pyxis.current_goals?.count),focus_status:sourceStatus(focus.status),focus_totals_ms:focus.history_totals_ms?{earn:count(focus.history_totals_ms.earn),spend:count(focus.history_totals_ms.spend),neutral:count(focus.history_totals_ms.neutral)}:null,
  knowledge:knowledgeFacts(report.knowledge,pyxis,tasks),
  timer_status:sourceStatus(timer.status),timer_seconds:count(timer.confirmed_seconds),
  coverage_gap:weeklyCoverageSignal(report),
  candidates:tasks.map((t,i)=>({option:i+1,due_date:t.due_date,importance:t.importance})),
 }
 return [
 {role:'system',content:'Voc\u00ea \u00e9 o Mentor. Um atraso \u00e9 um problema localizado, n\u00e3o um fracasso da semana. Compare entregas, atrasos, objetivos e tempo sem inventar rela\u00e7\u00e3o entre eles. Tempo de dois registros diferentes n\u00e3o prova produtividade. Se tiver candidates, selecione UMA op\u00e7\u00e3o pelo peso e prazo para agir no pr\u00f3ximo bloco. Use protect_or_reschedule para proteger essa entrega antes de assumir outra do mesmo projeto ou definir novo prazo, ou define_done para esclarecer o que precisa estar pronto para fechar o cart\u00e3o. D\u00ea pick com o n\u00famero da op\u00e7\u00e3o; o app identifica o cart\u00e3o e escreve a a\u00e7\u00e3o localmente. Nesse caso, assessment deve ser vazio. Sem candidato verific\u00e1vel, use pick null e escolha confirm_open se overdue positivo; check_timer se deve conferir medi\u00e7\u00e3o; check_goal se deve conferir qual entrega ajuda qual objetivo; ou none. Use a ordem das tarefas como desempate, sem mudar um prazo. Canal de conclus\u00e3o n\u00e3o identifica quem fez e respons\u00e1vel n\u00e3o prova autoria. Sem uma liga\u00e7\u00e3o expl\u00edcita entre tarefa e objetivo n\u00e3o d\u00e1 pra concluir progresso ou falta de progresso. Sinais de aten\u00e7\u00e3o s\u00e3o tempo registrado e n\u00e3o medem produtividade. Null \u00e9 dado ausente; per\u00edodo anterior n\u00e3o descreve hoje. Com pick null, descreva um achado em uma frase curta e natural, sem jarg\u00e3o, n\u00fameros ou perguntas. Responda s\u00f3 JSON: {assessment: string, action: string, pick: number|null}.'},
 {role:'user',content:JSON.stringify({goal:kind==='concerns'?'O que merece atenção na semana e o que atacar primeiro?':'O que fazer primeiro com base no recorte da semana?',facts})}]
}
const taskAction=new Map([
 ['protect_or_reschedule','No pr\u00f3ximo bloco, eu priorizaria fechar esse cart\u00e3o antes de puxar outra entrega do mesmo projeto. Se ele saiu da prioridade, tire da semana e marque um novo prazo no cart\u00e3o.'],
 ['define_done','No pr\u00f3ximo bloco, defina o menor resultado que j\u00e1 permite fechar esse cart\u00e3o e comece por ele. Se isso n\u00e3o cabe nesta semana, d\u00ea um novo prazo no pr\u00f3prio cart\u00e3o.'],
])
export const weeklyTaskActionText=action=>taskAction.get(action)??null
const nonTaskActions=new Set(['confirm_open','check_timer','check_goal','none'])
const dueDisplay=new Intl.DateTimeFormat('pt-BR',{day:'numeric',month:'long',timeZone:'UTC'})
const displayTask=(task,action)=>'O que ficou pra tr\u00e1s foi \u201c'+task.title+'\u201d, com prazo em '+dueDisplay.format(new Date(task.due_date))+'. '+taskAction.get(action)
export function parseWeeklyCoaching(raw,nTasks){
 try{
  let str=String(raw??'').trim(), fence=String.fromCharCode(96).repeat(3)
  if(str.startsWith(fence)&&str.endsWith(fence))str=str.slice(3,-3).replace(/^json\s*/i,'').trim()
  if(str.length>1200)return null
  const p=JSON.parse(str)
  if(!p||Array.isArray(p)||Object.keys(p).sort().join(',')!=='action,assessment,pick'||typeof p.assessment!=='string')return null
  if(p.pick!==null){
   if(!Number.isSafeInteger(p.pick)||p.pick<1||p.pick>nTasks||!taskAction.has(p.action)||p.assessment.trim())return null
   return {assessment:'',action:p.action,pick:p.pick}
  }
  const assessment=clean(p.assessment)
  if(!nonTaskActions.has(p.action)||assessment.length<15||assessment.length>230||/[0-9?<>]/.test(assessment))return null
  if(/\b(?:auditor|pyxis|focus blocker|work timer)\b/i.test(assessment))return null
  return {assessment,action:p.action,pick:null}
 }catch{return null}
}
export async function coachWeekly(kind,reviewed,{readTaskContext,generate,readMemo,readProfile,readArchive,readCounselor}){
 if(!['concerns','advice'].includes(kind))
  return {...reviewed,mentorAnalysis:reviewed.report&&evidenceLabels(reviewed.report).length
   ?trace('rules','factual_lookup'):trace('fallback','not_enough_data')}
 if(!reviewed.report)return {...reviewed,mentorAnalysis:trace('fallback','not_enough_data')}
 const report=structuredClone(reviewed.report), past=report.observation?.mode==='previous'
 const group=report.sources.pyxis.currently_open_overdue_tasks_due_in_window, refs=group?.references??[]
 const oldRefs=new Map(refs.map(x=>[x.task_id,x]))
 let tasks=[]
 if(!past&&oldRefs.size&&typeof readTaskContext==='function'){
  try{
   const rows=await readTaskContext([...oldRefs.keys()])
   const seen=new Set()
   tasks=Array.isArray(rows)?rows.flatMap(t=>{
    const ref=oldRefs.get(t?.task_id)
    const title=clean(t?.title).slice(0,120)
    if(!ref||!title||seen.has(t.task_id)||!formatDate(t.due_date)||ref.due_date!==t.due_date||
       t.due_date<report.window.from_inclusive.slice(0,10)||t.due_date>=report.window.to_exclusive.slice(0,10)||
       t.due_date>=group.as_of_recife_date)return []
    seen.add(t.task_id)
    return [{...ref,due_date:t.due_date,title,
      importance:Number.isSafeInteger(t.importance)&&t.importance>=0&&t.importance<=10?t.importance:null}]
   }).slice(0,30):[]
  }catch{}
 }
 const local=await localInputs(report,tasks,{readMemo,readProfile,readArchive})
 if(typeof readCounselor==='function')local.context.counselor='not_used'
 tasks=local.tasks
 if(tasks.length)group.references=[...tasks,...refs.filter(x=>!tasks.some(y=>y.task_id===x.task_id))]
 const signal=weeklyCoverageSignal(report)
 const period=weeklyPeriod(report)
 const prior=past?(period?'Os dados que tenho s\u00e3o de '+period+'. ':'S\u00f3 tenho dados de um per\u00edodo anterior. '):''
 const intro=prior||((period&&signal)?'Olhando tua semana de '+period+', ':'')
 const evidence=group?.count>0&&!past
  ?group.count===1?'No recorte, uma tarefa com prazo seguia em atraso.':group.count+' tarefas com prazo no recorte seguiam em atraso.'
  :''
 const done=report.sources.pyxis.completed_tasks_in_window?.count
 const additional=evidence||(!past&&Number.isSafeInteger(done)&&done>0
  ?done===1?'Uma tarefa foi conclu\u00edda no per\u00edodo.':done+' tarefas foram conclu\u00eddas no per\u00edodo.':'')
 if(!Object.values(report.sources).some(x=>x.status!=='unavailable'))
  return {report,text:prior+'N\u00e3o tenho registros suficientes pra te dizer o que merece aten\u00e7\u00e3o.',mentorAnalysis:trace('fallback','not_enough_data')}
 const inputs=evidenceLabels(report)
 const insight=observedRelation(report)
 let parsed,fallbackReason='unusable_model_response'
 try{parsed=parseWeeklyCoaching(await generate(weeklyCoachingPrompt(kind,report,tasks)),tasks.length)}catch(error){fallbackReason=error?.code==='output_limit'?'output_limit':'model_unavailable'}
 const selected=parsed?.pick?tasks[parsed.pick-1]:null
 // A complete single overdue fact remains actionable even when model selection fails.
 const sole=group?.count===1&&group.invalid_records===0&&tasks.length===1?tasks[0]:null
 const task=selected??sole
 if(task){
  group.references=[task,...group.references.filter(x=>x.task_id!==task.task_id)]
  const modeled=selected?trace('model','weekly_judgment',inputs):trace('fallback',fallbackReason,inputs)
  const intervention=selected?usedLocalInputs(local,task,parsed.action):{used:[],action:'protect_or_reschedule'}
  const lens=selected?await localCounselor(task,readCounselor,local.context):null
  // Internal proof of a task-level advice result, not a request or a decision
  // to interview. No fallback/summary/concern may create this proof.
  const interviewBasis=kind==='advice'&&selected&&['scheduled','live'].includes(report.observation?.mode) ?
   {kind:'weekly_task_action',taskId:task.task_id,dueDate:task.due_date,action:intervention.action} : null
  const used=[...intervention.used,...(insight?.used??[]),...(lens?[{...sourceRef('counselor',lens.sourceId,'local_render',task.task_id),passageId:lens.passageId}]:[])]
  return {report,...(interviewBasis?{interviewBasis}:{}),text:appendInsight(displayTask(task,intervention.action),insight)+(lens?('\n\nLente do conselheiro, de '+lens.title+': \u201c'+lens.quote+'\u201d'):''),mentorAnalysis:{
   ...modeled,context:local.context,used,...(local.observed.length?{profileSignals:local.observed}:{}),...(lens?{counselorCitation:lens}:{})}}
 }
 if(!parsed){
  const fallback=signal?(additional?intro+'os dois registros de tempo podem medir coisas diferentes. '+additional+' Eu come\u00e7aria conferindo o que ficou aberto, sem tirar conclus\u00e3o pelo tempo do timer.':weeklyCoverageQuestion(report)):
   prior+(additional?additional+' Eu come\u00e7aria revendo o que ficou aberto.':'N\u00e3o deu pra tirar uma conclus\u00e3o segura com o que tenho. O que voc\u00ea mais queria ter avan\u00e7ado nesse per\u00edodo?')
  return {report,text:appendInsight(fallback,insight?.kind==='goal_link_gap'?insight:null),mentorAnalysis:{
   ...trace('fallback',fallbackReason,inputs),context:local.context,used:insight?.kind==='goal_link_gap'?insight.used:[]}}
 }
 const next=!past&&group?.count>0
  ?'Confirme no quadro quais prazos ainda est\u00e3o em aberto antes de decidir o que fazer primeiro.'
  :parsed.action==='check_goal'&&!past
   ?'Escolha uma entrega que saiu e confira a qual objetivo ela ajudou; sem esse elo, n\u00e3o d\u00e1 pra medir avan\u00e7o.'
   :parsed.action==='check_timer'&&signal
    ?'No pr\u00f3ximo bloco, confira se a mesma sess\u00e3o aparece nos dois registros. Os totais diferentes n\u00e3o medem produtividade.'
    :''
 const relation=insight?.kind==='goal_link_gap'||(insight?.kind==='coverage_gap'&&parsed.action==='check_timer'&&!next)?insight:null
 return {report,text:appendInsight(prior+[parsed.assessment,next].filter(Boolean).join(' '),relation),mentorAnalysis:{
  ...trace('model','weekly_judgment',inputs),context:local.context,used:relation?.used??[]}}
}
