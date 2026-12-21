import { projectWeeklyKnowledge } from './weeklyKnowledge.mjs'

const normalize = text => String(text ?? '').normalize('NFD').replace(/\p{Mark}/gu, '').toLowerCase()
const whole = x => Number.isSafeInteger(x) && x >= 0
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[-+]\d{2}:\d{2})$/
const timestamp = x => typeof x === 'string' && ISO.test(x) && Number.isFinite(Date.parse(x))
const DATE = /^\d{4}-\d{2}-\d{2}$/
const possibleDate = x => typeof x === 'string' && DATE.test(x) && Number.isFinite(Date.parse(x))
const all = (x, keys) => keys.every(key => whole(x?.[key]))
const take = (x, keys) => Object.fromEntries(keys.map(key => [key,x[key]]))
const absence = () => ({status:'unavailable'})

export function classifyWeeklyReview(text) {
  const x = normalize(text).trim()
  const period = /\b(?:minha semana|(?:nessa|nesta|dessa|desta|essa|esta|da|na) semana|ultimos\s+(?:7|sete) dias|ultima semana|semana passada)\b/.test(x)
  const advice = /\b(?:recomenda\w*|sugere|sugest\w*|melhorar|priorizar|eu deveria|devo fazer|fac[oa]|faz sentido)\b/.test(x)
  const read = advice || /\b(?:aconteceu|rolou|deu\s+de\s+ruim|foi|feito|fiz|feitas|conclui|atras\w*|pendencias|pendente|analise|analisa|dados|revis\w*|resum\w*|balanco|relatorio|auditor\w*|registros|registrei|fiquei|compare|comparar)\b/.test(x)
  const unrelatedPeriod = /\b(?:semana que vem|na proxima semana)\b/.test(x) && !/\b(?:nessa|nesta|dessa|desta|essa|esta|minha|ultima)\s+semana\b/.test(x)
  if (!period || !read || unrelatedPeriod ||
      /\bsemana (?:da|do|de) (?:minha equipe|meu time|outra pessoa)\b/.test(x) ||
      /\b(?:escreva|traduza|reescreva|reformule|crie|invente) (?:um|uma|o|a|esta|essa|este|esse)\b.{0,30}\b(?:frase|exemplo|prompt|historia|mensagem|roteiro)\b/.test(x))
    return null
  if (/\b(?:semana passada|semana anterior|semana anterior a|compare|comparar)\b/.test(x)) return 'other_period'
  if (advice) return 'advice'
  return /\b(?:ruim|pior|negativ\w*|preocupa\w*|errad\w*|problemas?)\b/.test(x) ? 'concerns' : 'summary'
}

function safeRefs(section) {
  if (!Array.isArray(section.references)) return []
  return section.references.slice(0,24).flatMap(ref => {
    if (!whole(ref?.task_id) || typeof ref.url !== 'string' || ref.url.length > 700) return []
    try {
      const url=new URL(ref.url)
      if (url.origin!=='http://pyxis.localhost' || url.username || url.password || url.pathname!=='/') return []
      const taskLink=url.searchParams.get('tarefa')===String(ref.task_id)
      const eventLink=typeof ref.event_id==='string'&&/^[A-Za-z0-9-]{1,100}$/.test(ref.event_id)&&url.searchParams.get('atividade')===ref.event_id&&url.searchParams.get('tela')==='caixa'
      if(!taskLink&&!eventLink)return []
      return [{task_id:ref.task_id,url:url.href,...(possibleDate(ref.due_date)?{due_date:ref.due_date}:{})}]
    }catch{return []}
  })
}
function taskStats(section, requireDate=false) {
  if (!all(section,['count','invalid_records']) || (requireDate&&!possibleDate(section.as_of_recife_date))) return undefined
  return {count:section.count,invalid_records:section.invalid_records,references:safeRefs(section),
    ...(requireDate?{as_of_recife_date:section.as_of_recife_date}:{})}
}
function projectAttention(raw) {
  if (!['observed','no_observed_activity','partial','unavailable'].includes(raw?.status)) return null
  const result = {status:raw.status}
  for (const key of ['observed_ms','classified_ms','unclassified_ms','excluded_idle_ms','excluded_unknown_presence_ms']) {
    result[key] = whole(raw[key]) ? raw[key] : null
  }
  if ((raw.status==='observed'||raw.status==='no_observed_activity') && Array.isArray(raw.signals)) {
    result.signals=raw.signals.slice(0,5).flatMap(item => {
      if(!item||!['site','app','unclassified'].includes(item.kind)||
         !['earn','neutral','spend','unclassified'].includes(item.category)||
         !whole(item.duration_ms)||!item.duration_ms) return []
      const label=typeof item.subject==='string' && item.subject.length<=120 &&
         !/[\u0000-\u001f\u007f/\\?#:]/.test(item.subject) ? item.subject : null
      return [{kind:item.kind,subject:label,category:item.category,duration_ms:item.duration_ms}]
    })
  } else result.signals=[]
  return result
}
export function projectWeeklyAudit(v) {
  if (v?.version!==1 || !timestamp(v.window?.from_inclusive) || !timestamp(v.window?.to_exclusive) ||
      v.window.zone!=='America/Recife' || Date.parse(v.window.to_exclusive)-Date.parse(v.window.from_inclusive)!==7*864e5) return null
  const f=v.sources?.focus,w=v.sources?.work_timer,p=v.sources?.pyxis
  const focus=['observed','no_observed_activity'].includes(f?.status)&&all(f.history_totals_ms,['earn','neutral','spend'])
    ?{status:f.status,history_totals_ms:take(f.history_totals_ms,['earn','neutral','spend'])}:absence()
  const attention=projectAttention(f?.attention)
  if(attention)focus.attention=attention
  const workKeys=['confirmed_seconds','closed_interval_count','excluded_active_or_interrupted','invalid_record_count']
  const work=['observed','partial','no_confirmed_intervals'].includes(w?.status)&&all(w,workKeys)
    ?{status:w.status,...take(w,workKeys)}:absence()
  const done=taskStats(p?.completed_tasks_in_window)
  const late=taskStats(p?.currently_open_overdue_tasks_due_in_window,true)
  const goals=p?.current_goals
  const auditPyxis=['observed','partial'].includes(p?.status)&&(done||late||all(goals,['count','invalid_records']))
    ?{status:done&&late&&all(goals,['count','invalid_records'])?p.status:'partial',
      ...(done?{completed_tasks_in_window:done}:{}),...(late?{currently_open_overdue_tasks_due_in_window:late}:{}),
      ...(all(goals,['count','invalid_records'])?{current_goals:{count:goals.count,invalid_records:goals.invalid_records,ids:[]}}:{})}:absence()
  const o=v.observation
  return {version:1,window:take(v.window,['from_inclusive','to_exclusive','zone']),
    ...(timestamp(o?.checked_at)&&['scheduled','live','previous'].includes(o.mode)?{observation:take(o,['checked_at','mode'])}:{}),
    sources:{focus,work_timer:work,pyxis:auditPyxis}, ...(v.knowledge?{knowledge:projectWeeklyKnowledge(v.knowledge)}:{})}
}

const periodDate=new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Recife',day:'numeric',month:'long',year:'numeric'})
export function weeklyPeriod(report) {
 const parts=ts=>Object.fromEntries(periodDate.formatToParts(ts).map(({type,value})=>[type,value]))
 const start=Date.parse(report.window?.from_inclusive), end=Date.parse(report.window?.to_exclusive)-1
 if(!Number.isFinite(start)||!Number.isFinite(end)||end<start)return ''
 const a=parts(start),b=parts(end)
 if(a.year!==b.year)return a.day+' de '+a.month+' de '+a.year+' a '+b.day+' de '+b.month+' de '+b.year
 if(a.month!==b.month)return a.day+' de '+a.month+' a '+b.day+' de '+b.month
 return a.day+' a '+b.day+' de '+b.month
}
function duration(s) {
  if(s<60) return Math.trunc(s)+' s'
  const m=Math.trunc(s/60)
  return m<60?m+' min':Math.trunc(m/60)+' h '+m%60+' min'
}
export async function answerWeeklyReview(kind, readWeeklyAudit) {
  if(kind==='other_period') return {text:'Por aqui, s\u00f3 consigo olhar os \u00faltimos sete dias completos. Quer que eu veja esse per\u00edodo?'}
  let report
  try {report=projectWeeklyAudit(await readWeeklyAudit())}catch{}
  if (!report && ['concerns','advice'].includes(kind)) return {text:'N\u00e3o consegui consultar os registros dessa semana. Sem eles, n\u00e3o d\u00e1 pra dizer o que merece aten\u00e7\u00e3o.'}
  if (!report) return {text:'N\u00e3o consegui consultar os registros dessa semana. Sem eles, n\u00e3o d\u00e1 pra dizer o que aconteceu.'}
  const {focus,work_timer:work,pyxis}=report.sources
  const period=weeklyPeriod(report)
  const previous=report.observation?.mode==='previous'
  const paragraphs=[previous?'Os dados mais recentes que consegui ver s\u00e3o de '+period+'.':'De '+period+', foi assim:']
  const late=pyxis.currently_open_overdue_tasks_due_in_window?.count
  const done=pyxis.completed_tasks_in_window?.count
  if (whole(late)&&late>0) paragraphs.push('O ponto concreto de atenção no Pyxis: '+(late===1?'1 tarefa com prazo nesse período ainda aparecia em atraso.':late+' tarefas com prazo nesse período ainda apareciam em atraso.'))
  else if(whole(late)&&pyxis.status==='observed') paragraphs.push('O Pyxis não mostrou tarefa ainda em atraso com prazo nesse recorte.')
  else paragraphs.push('Não dá pra confirmar os atrasos pelo Pyxis: a cobertura dessa parte foi incompleta.')
  if (whole(done)) paragraphs.push('O Pyxis registrou '+(done===1?'1 tarefa concluída no recorte.':done+' tarefas concluídas no recorte.'))
  if(kind==='summary'&&focus.status==='observed') paragraphs.push('Focus Blocker: '+duration(focus.history_totals_ms.earn/1000)+' na categoria de ganho, '+duration(focus.history_totals_ms.neutral/1000)+' na neutra e '+duration(focus.history_totals_ms.spend/1000)+' na de gasto.')
  if(kind==='summary'&&work.status!=='unavailable') paragraphs.push('Work Timer: '+duration(work.confirmed_seconds)+' em '+work.closed_interval_count+' intervalo(s) fechado(s).'+(work.status==='partial'?' Cobertura parcial.':''))
  const missing=[focus.status==='unavailable'?'Focus Blocker':null,work.status==='unavailable'||work.status==='partial'?'Work Timer':null,pyxis.status!=='observed'?'Pyxis':null].filter(Boolean)
  if(missing.length) paragraphs.push('Cobertura incompleta: '+missing.join(', ')+'.')
  paragraphs.push('Tempo registrado ou ausência de registro, por si só, não dizem se a semana foi ruim.')
  return {report,text:paragraphs.join('\n\n')}
}
