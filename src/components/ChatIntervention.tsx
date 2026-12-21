import {useEffect,useRef,useState} from 'react'
import {MentorIntervention,type MentorInterventionOffer,type MentorInterventionDecision,type InterventionPlan} from './MentorIntervention'
import type {AppDataSource,MentorInterventionPlan,MentorInterventionRecord,MentorInterventionWrite} from '../dataSource'

type Source=Pick<AppDataSource,'loadMentorIntervention'|'loadMentorInterventionDraft'|'writeMentorIntervention'>
type State={draft?:MentorInterventionPlan;record?:MentorInterventionRecord}
const empty:State={}
const uiPlan=({action,objective,hypothesis,criterion,reviewOn}:MentorInterventionPlan):InterventionPlan=>({
  action,...(objective?{objective}:{}),...(hypothesis?{hypothesis}:{}),...(criterion?{successCriterion:criterion}:{}),...(reviewOn?{reviewOn}:{}),
})
const domainPlan=({action,objective,hypothesis,successCriterion,reviewOn}:InterventionPlan):MentorInterventionPlan=>({
  action,...(objective?{objective}:{}),...(hypothesis?{hypothesis}:{}),...(successCriterion?{criterion:successCriterion}:{}),...(reviewOn?{reviewOn}:{}),
})
const labels={accepted:'Você combinou testar esta ação.',attempted:'Você registrou que tentou.',withdrawn:'Você decidiu parar este teste.',
  refused:'Você dispensou esta proposta.',no_feedback:'Ainda não sabemos o resultado.',feedback_recorded:'Resultado que você registrou:',proposed:'Proposta salva. Você ainda não combinou testar.'}
type Props={chatId:string;turnId:string;source:Source}
export function ChatIntervention({chatId,turnId,source}:Props){
  const [panel,setPanel]=useState<State|null>(null)
  const [busy,setBusy]=useState(false), [error,setError]=useState(''), [eraseConfirm,confirmErase]=useState(false)
  const lock=useRef(false), controller=useRef<AbortController|null>(null)
  const trigger=useRef<HTMLButtonElement>(null), heading=useRef<HTMLHeadingElement>(null)
  const operationIds=useRef(new Map<string,string>())
  const [focusHeading,requestFocus]=useState(0)
  useEffect(()=>()=>{controller.current?.abort()},[])
  useEffect(()=>{if(focusHeading)heading.current?.focus()},[focusHeading])
  const {loadMentorIntervention:load,loadMentorInterventionDraft:loadDraft,writeMentorIntervention:write}=source
  if(!load||!loadDraft||!write)return null
  function start(){controller.current?.abort(); const c=new AbortController(); controller.current=c; lock.current=true;setBusy(true);setError('');return c}
  function finish(c:AbortController){if(!c.signal.aborted){lock.current=false;setBusy(false)}}
  function close(){if(lock.current)return; setPanel(null);setError('');confirmErase(false);trigger.current?.focus()}
  async function open(){
    if(lock.current)return
    if(panel){close();return}
    const c=start()
    try{
      const record=await load!(chatId,turnId,c.signal)
      if(c.signal.aborted)return
      const draft=record?null:await loadDraft!(chatId,turnId,c.signal)
      if(c.signal.aborted)return
      // Task title was selected by the weekly advice. Never fill an objective,
      // hypothesis, or review date from that task or from a missing fact.
      setPanel(record?{record}:draft?{draft:{action:draft.task.title+': '+draft.action}}:empty)
      requestFocus(v=>v+1)
    }catch{if(!c.signal.aborted)setError('Não consegui abrir este teste. Tente novamente.')}
    finally{finish(c)}
  }
  async function commit(command:MentorInterventionWrite){
    if(lock.current)throw Error('busy')
    const c=start()
    try{
      const result=await write!(chatId,turnId,command,c.signal)
      if(c.signal.aborted)throw Error('aborted')
      if(result.kind==='uncertain'){
        setError('Não consegui confirmar o registro. Para conferir, repita a mesma escolha.')
        throw Error('uncertain')
      }
      if(result.kind==='conflict'){
        setPanel(result.readback.kind==='observed'&&result.readback.record?{record:result.readback.record}:empty)
        setError('O teste mudou. Confira a versão atual antes de decidir.')
        throw Error('conflict')
      }
      if(result.kind!=='confirmed'){setError('Essa escolha não foi registrada. Feche e confira de novo.');throw Error('rejected')}
      if(result.receipt.status==='erased'){
        setPanel(empty);confirmErase(false);setError('Registro apagado.');return null
      }
      if(result.readback.kind!=='observed'){
        setPanel(empty);setError('A escolha foi registrada. Feche e abra para ver o estado atual.');throw Error('confirmed_unread')
      }
      const now=result.readback.record
      setPanel(now?{record:now}:empty)
      if(!now||now.revision!==result.receipt.revision){setError('O teste já mudou de novo. Confira a versão atual.');throw Error('advanced')}
      return now
    }finally{finish(c)}
  }
  const record=panel?.record
  const plan=record?.plan??panel?.draft
  const revision=record?.revision??0
  const offer:MentorInterventionOffer|null=plan&&(!record||['proposed','attempted','no_feedback'].includes(record.state))?
    {kind:'mentor_intervention',id:turnId,revision,step:record&&record.state!=='proposed'?'review':'proposal',plan:uiPlan(plan)}:null
  async function decide(d:MentorInterventionDecision){
    const meta={operationId:d.operationId,expectedRevision:d.expectedRevision}
    if(d.interventionId!==turnId||d.expectedRevision!==revision||!plan)throw Error('stale')
    const cmd:MentorInterventionWrite=d.kind==='modify'?{...meta,type:revision===0?'propose':'amend',plan:domainPlan(d.changes)}:
      d.kind==='approve'&&!record?{...meta,type:'accept_plan',plan:domainPlan(uiPlan(plan))}:
      d.kind==='record_result'?{...meta,type:'feedback',feedback:d.observation}:
      {...meta,type:d.kind==='approve'?'accept':d.kind==='dismiss'?'refuse':'no_feedback'}
    const next=await commit(cmd)
    if(!next)throw Error('missing')
    return {revision:next.revision,offer:d.kind==='modify'?{kind:'mentor_intervention' as const,id:turnId,revision:next.revision,step:'proposal' as const,plan:uiPlan(next.plan)}:null}
  }
  async function quick(type:'attempt'|'withdraw'|'erase'){
    if(lock.current||!record)return
    const key=type+':'+revision
    const operationId=operationIds.current.get(key)??crypto.randomUUID();operationIds.current.set(key,operationId)
    try{await commit({type,operationId,expectedRevision:revision})}catch{/* receipt or uncertainty is shown above */}
  }
  return <div className="chat-intervention" data-intervention-turn={turnId}>
    <button type="button" className="plain-action" ref={trigger} aria-expanded={panel!==null} disabled={busy} onClick={()=>void open()}>
      {panel?'Fechar teste':'Teste da semana'}</button>
    {panel&&<section className={offer?undefined:"mentor-interview"} aria-label="Acompanhamento voluntário">
      <h3 className={offer?"visually-hidden":undefined} tabIndex={-1} ref={heading}>Acompanhamento voluntário</h3>
      {!plan&&!error&&<p>Não há um teste disponível nesta resposta.</p>}
      {record&&<p role="status">{labels[record.state]}</p>}
      {record?.feedback&&<p>{record.feedback.text}</p>}
      {offer?<MentorIntervention key={offer.step==='review'?record?.state:'proposal'} offer={offer} onDecision={decide} onDismissDraft={!record?close:undefined} alreadyWithoutFeedback={record?.state==='no_feedback'}/>:
        plan&&<p>{plan.action}</p>}
      {record&&<div className="mentor-interview-actions">
        {record.state==='accepted'&&<button type="button" disabled={busy} className="primary-action" onClick={()=>void quick('attempt')}>Já tentei</button>}
        {['accepted','attempted','no_feedback'].includes(record.state)&&<button type="button" disabled={busy} className="plain-action" onClick={()=>void quick('withdraw')}>Parar o teste</button>}
        {!eraseConfirm?<button type="button" className="plain-action" disabled={busy} onClick={()=>confirmErase(true)}>Apagar registro</button>:
          <><button type="button" className="plain-action" disabled={busy} onClick={()=>confirmErase(false)}>Cancelar</button>
          <button type="button" className="plain-action" disabled={busy} onClick={()=>void quick('erase')}>Confirmar exclusão do registro</button></>}
      </div>}
    </section>}
    {error&&<p role="status">{error}</p>}
  </div>
}
