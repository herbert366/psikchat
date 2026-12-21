import {useState} from 'react'
import {Brand,DesignModal} from './PsykChatDesign'
import {Icon} from './DesignIcons'
import {AuditEvidenceDepth} from './AuditEvidenceDepth'
import type { WeeklyAuditEvidence as Evidence } from '../appTypes'

const api = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8787').replace(/\/$/,'')
const duration = (seconds:number) => {
  const whole = Math.floor(seconds)
  if (whole < 60) return whole + ' s'
  const minutes = Math.floor(whole/60)
  return minutes < 60 ? minutes+' min' : Math.floor(minutes/60)+' h '+minutes%60+' min'
}
const date = (iso:string, millis=0) => new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeZone:'America/Recife'}).format(new Date(Date.parse(iso)+millis))

function pyxisSummary(pyxis?:Evidence['sources']['pyxis']) {
  if (!pyxis || pyxis.status==='unavailable') return 'fonte indisponível.'
  const counts = [
    pyxis.completed_tasks_in_window && pyxis.completed_tasks_in_window.count+' concluída(s) no período',
    pyxis.currently_open_overdue_tasks_due_in_window && pyxis.currently_open_overdue_tasks_due_in_window.count+' ainda em atraso',
    pyxis.current_goals && pyxis.current_goals.count+' objetivo(s) atual(is)',
  ].filter(Boolean)
  return (counts.length?counts.join(' · ')+'. ':'')+(pyxis.status==='partial'?'Cobertura parcial.':'')
}

function PyxisEvidenceLinks({section,label}:{section?:NonNullable<Evidence['sources']['pyxis']>['completed_tasks_in_window'],label:string}) {
  if (!section) return null
  const links = section.references.slice(0,3).flatMap(ref => {
    try {
      const url = new URL(ref.url)
      return url.origin==='http://pyxis.localhost' ? [{ref,href:url.href}] : []
    } catch {return []}
  })
  if (!links.length) return null
  return <p>{label}: {links.map(({ref,href},i)=><span key={href}>{i>0?' · ':''}<a href={href}>{ref.title||'Tarefa '+ref.task_id}</a></span>)}{section.count>links.length?' · e mais '+(section.count-links.length):''}.</p>
}

function auditRange(report: Evidence) {
  return date(report.window.from_inclusive)+' a '+date(report.window.to_exclusive,-1)+' · Recife'
}

function AuditSourceSummary({report}: {report: Evidence}) {
  const {focus,work_timer:work,pyxis}=report.sources
  const observation=report.observation
  const observationDate=observation&&Number.isFinite(Date.parse(observation.checked_at))
    ?new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short',timeZone:'America/Recife'}).format(new Date(observation.checked_at)):null

  return <>
      {observationDate&&observation?.mode==='previous'&&<p role="status">Fontes atuais indisponíveis. Exibindo o último relatório completo, consultado em {observationDate}.</p>}
      {observationDate&&observation?.mode==='scheduled'&&<p>Atualização automática em {observationDate}.</p>}
      {observationDate&&observation?.mode==='live'&&<p>Consulta em {observationDate}.</p>}
      <p><b>Focus Blocker: </b>{focus.status==='unavailable'?'fonte indisponível.':focus.status==='no_observed_activity'?'nenhuma atividade classificada registrada.':(['earn','neutral','spend'] as const).map((k,i)=>['ganho','neutro','gasto'][i]+': '+duration(focus.history_totals_ms[k]/1000)).join(' · ')+'.'}</p>
      <p><b>Work Timer: </b>{work.status==='unavailable'?'fonte indisponível.':work.closed_interval_count===0?'nenhum intervalo fechado confirmado.':duration(work.confirmed_seconds)+' em '+work.closed_interval_count+' intervalo(s) fechado(s).'} {work.status==='partial'&&'Cobertura parcial.'}</p>
      <p><b>Pyxis: </b>{pyxisSummary(pyxis)}</p>
      <p>Os períodos do Work Timer e do Focus Blocker podem coincidir. As durações não são somadas.</p>
  </>
}

function KnowledgeDetails({report}: {report:Evidence}){
  const k=report.knowledge
  if(!k)return null
  return <>
    {([{label:'Rascunhos do Pyxis',data:k.notes},{label:'Ideias do Pyxis',data:k.ideas}] as const).map(({label,data})=>
      <div key={label}><h3>{label}</h3><p>{data.count===null?'Fonte indisponível.':data.count+' registro(s) de criação no período.'} {data.status==='partial'?'Cobertura parcial.':''}</p>
        {data.items.length>0&&<ul>{data.items.slice(0,6).map((item,index)=><li key={index}>{item.title}{item.description?' · '+item.description:''}</li>)}</ul>}
      </div>)}
    {!k.vault.themes&&<>
    <h3>Mind Vault</h3><p>{k.vault.created===null?'Inventário indisponível.':k.vault.created+' criada(s), '+(k.vault.modified??'sem dado de')+' modificada(s) no período. São datas do arquivo; as categorias não são somadas.'}</p>
    {k.vault.items.length>0&&<ul>{k.vault.items.slice(0,6).map((item,index)=><li key={index}>{item.title}{item.description?' · '+item.description:''}</li>)}</ul>}
    </>}
    {k.goals.linkedCompletions===undefined&&<>
    <h3>Objetivos no Pyxis</h3><p>{k.goals.count===null?'Objetivos indisponíveis.':k.goals.count+' objetivo(s) atuais. Só aparecem vínculos explícitos; falta de vínculo não é falta de progresso.'}</p>
    {k.goals.items.length>0&&<ul>{k.goals.items.slice(0,6).map((item,index)=><li key={index}>{item.title}{item.linked===null?'':' · '+item.linked+' tarefa(s) vinculadas'}</li>)}</ul>}
    </>}
  </>
}

function AuditSourceDetails({report}: {report: Evidence}) {
  const {focus,work_timer:work,pyxis}=report.sources
  return <>
      <h3>Focus Blocker</h3><p>{focus.status==='unavailable'?'A consulta não retornou dados; não é uma contagem de zero.':'Resumo do histórico do Core por categoria econômica. Não mede produtividade nem cobertura contínua.'}</p>
      <h3>Work Timer</h3><p>{work.status==='unavailable'?'Não foi possível ler o registro de intervalos.':('Registro de intervalos: apenas fechados, recortados ao período e sem dupla contagem. Excluídos: '+work.excluded_active_or_interrupted+' em aberto ou interrompidos; '+work.invalid_record_count+' registros inválidos no arquivo.')}</p>
      <h3>Pyxis</h3><p>{!pyxis || pyxis.status==='unavailable'?'Não foi possível ler os registros; não é uma contagem de zero.':'Conclusões registradas no período. Atrasos mostram tarefas ainda abertas hoje com prazo no período; objetivos são os atuais.'}</p>
      {pyxis?.status==='partial'&&<p>Os dados incompletos não aparecem como zero.</p>}
      <PyxisEvidenceLinks section={pyxis?.completed_tasks_in_window} label="Registros de conclusão"/>
      <PyxisEvidenceLinks section={pyxis?.currently_open_overdue_tasks_due_in_window} label="Tarefas em atraso"/>
      <KnowledgeDetails report={report}/>
      <AuditEvidenceDepth report={report} formatDuration={duration}/>
      <p>A ausência de um registro não prova que você não trabalhou.</p>
  </>
}

export function WeeklyAuditTurnDetails({report}: {report: Evidence}) {
  return <section className="weekly-audit-turn-details" aria-label="Auditor">
    <h3>Auditor</h3>
    <p>{auditRange(report)}</p>
    <AuditSourceSummary report={report} />
    <details>
      <summary>Detalhes das fontes</summary>
      <AuditSourceDetails report={report} />
    </details>
  </section>
}

export function WeeklyAudit({empty}:{empty:boolean}) {
  const [report,setReport]=useState<Evidence|null>(null)
  const [loading,setLoading]=useState(false), [error,setError]=useState(''), [open,setOpen]=useState(false)
  async function review() {
    if(loading)return
    setLoading(true);setError('')
    try {
      const response=await fetch(api+'/api/auditor/semana',{cache:'no-store'})
      if(!response.ok)throw Error()
      const value:Evidence=await response.json()
      if(value.version!==1 || !value.sources?.focus || !value.sources.work_timer || !value.window?.from_inclusive)throw Error()
      setReport(value)
    } catch {setError('Não foi possível consultar o auditor. Tente novamente.')}
    finally {setLoading(false)}
  }
  if (!report) return <div className={empty?'design-empty-chat':'weekly-audit-entry'}>
    {empty&&<><Brand/><h1>Como está a sua semana?</h1><p>Comece uma conversa com o PsykChat.</p></>}
    <button className={empty?'primary-action review-start':'plain-action'} type="button" onClick={review} disabled={loading}>{loading?'Consultando registros…':'Revisar minha semana'}</button>
    {error&&<p role="alert">{error}</p>}
  </div>
  const range = auditRange(report)

  return <article className="message assistant weekly-audit-report" aria-label="Revisão do auditor">
    <div className="message-speaker"><Icon name="book-open"/><strong>Auditor</strong></div>
    <div className="message-copy"><strong>Revisão da semana</strong><p>{range}</p>
      <AuditSourceSummary report={report} />
    </div>
    <div className="message-actions"><button type="button" className="icon-action" onClick={()=>setOpen(true)}><Icon name="book-open" size={15}/>O que consultou</button></div>
    {open&&<DesignModal title="O que consultou" description={range} close={()=>setOpen(false)}>
      <AuditSourceDetails report={report} />
    </DesignModal>}
  </article>
}
