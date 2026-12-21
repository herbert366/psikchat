import {createHash} from 'node:crypto'
import {isPublicChatUuid,publicMessageId} from './chatIdentity.mjs'
import {answerWeeklyMentorPreference,offerWeeklyMentorPreference} from './weeklyMentorInterview.mjs'
import {classifyWeeklyReview} from './weeklyMentor.mjs'
import {weeklyTaskActionText} from './weeklyCoaching.mjs'
import {readWeeklyMentorDecision} from './personalProfile.mjs'

const none=()=>({status:'none'})
const missing=()=>({status:'not_found'})
const stale=()=>({status:'stale_offer',profileChanged:false})
const latest=chat=>chat.messages.findLast(m=>m.author==='user'||m.author==='assistant')
const forUuid=(chat,uuid)=>chat.messages.find(m=>m.author==='assistant'&&publicMessageId(m)===uuid.toLowerCase())
const isFinished=status=>['skipped','saved','unchanged'].includes(status)
const interactiveTask=(chat,message,basis)=>{
  if(!message || message.author!=='assistant' || message.mentorAnalysis?.method!=='model' ||
     message.mentorAnalysis.reason!=='weekly_judgment')return null
  const predecessor=chat.messages.slice(0,chat.messages.indexOf(message)).findLast(m=>m.author==='user')
  if(!predecessor?.weeklyLocalRequest || predecessor.id!==message.weeklyRequestId ||
     classifyWeeklyReview(predecessor.text)!=='advice')return null
  const report=message.weeklyAudit
  if(basis?.kind!=='weekly_task_action' || !Number.isSafeInteger(basis.taskId) || basis.taskId<1 ||
     typeof basis.dueDate!=='string' || !['live','scheduled'].includes(report?.observation?.mode))return null
  const pyxis=report.sources?.pyxis
  const selected=pyxis?.currently_open_overdue_tasks_due_in_window?.references?.[0]
  return ['observed','partial'].includes(pyxis?.status) && selected?.task_id===basis.taskId &&
    typeof selected.title==='string' && selected.title.trim().length>0 && selected.due_date===basis.dueDate ? selected : null
}
const renderedAdviceDigest=(message,task)=>createHash('sha256')
  .update(JSON.stringify([message.text,task.title])).digest('hex')

// Keep operational state out of history_chat_json by construction. Rollback
// readers know only that public transcript and cannot project these records.
export function createMentorInterviewChat({sqlite,getChat,writeChat,resolveChatReference}) {
  transaction(()=>{
    sqlite.exec(`
    CREATE TABLE IF NOT EXISTS mentor_interview_turns (
      chat_id INTEGER NOT NULL,
      turn_uuid TEXT NOT NULL,
      task_id INTEGER NOT NULL CHECK (task_id > 0),
      due_date TEXT NOT NULL,
      rendered_advice_json TEXT CHECK (rendered_advice_json IS NULL OR json_valid(rendered_advice_json)),
      decision_json TEXT CHECK (decision_json IS NULL OR json_valid(decision_json)),
      PRIMARY KEY (chat_id,turn_uuid)
    );
    CREATE TRIGGER IF NOT EXISTS mentor_interview_delete_chat AFTER DELETE ON chats
      BEGIN DELETE FROM mentor_interview_turns WHERE chat_id=OLD.id; END;
    `)
    const columns=sqlite.prepare('PRAGMA table_info(mentor_interview_turns)').all()
    if(!columns.some(column=>column.name==='rendered_advice_json'))
      sqlite.exec('ALTER TABLE mentor_interview_turns ADD COLUMN rendered_advice_json TEXT '+
        'CHECK (rendered_advice_json IS NULL OR json_valid(rendered_advice_json))')
  })
  const readPrivate=sqlite.prepare(`
    SELECT task_id,due_date,decision_json,rendered_advice_json FROM mentor_interview_turns WHERE chat_id=? AND turn_uuid=?
  `)
  const insertBasis=sqlite.prepare(`
    INSERT INTO mentor_interview_turns (chat_id,turn_uuid,task_id,due_date,rendered_advice_json) VALUES(?,?,?,?,?)
  `)
  const updateDecision=sqlite.prepare(`
    UPDATE mentor_interview_turns SET decision_json=? WHERE chat_id=? AND turn_uuid=?
  `)
  const deferralQuery=`SELECT 1 FROM mentor_interview_turns WHERE json_extract(decision_json,'$.deferred.scope')='decision' AND json_extract(decision_json,'$.deferred.field')='weeklyTaskAction' AND json_extract(decision_json,'$.deferred.materialRevision')=? AND json_extract(decision_json,'$.context.intent')=?`
  const hasGlobalDeferral=sqlite.prepare(deferralQuery+" LIMIT 1")
  const hasChatDeferral=sqlite.prepare(deferralQuery+" AND chat_id=? LIMIT 1")
  function deferrals(chat,context) {
    const {intent,materialRevision}=context??{}
    if(typeof materialRevision!=='string')return []
    // Dismissing a voluntary correction is local to this conversation.
    // A proactive invitation still deduplicates across conversations.
    const found=intent==='revise_weekly_action'?
      hasChatDeferral.get(materialRevision,intent,chat.id):hasGlobalDeferral.get(materialRevision,intent)
    return found ? [{scope:'decision',field:'weeklyTaskAction',materialRevision}] : []
  }
  const rowBasis=row=>({kind:'weekly_task_action',taskId:row.task_id,dueDate:row.due_date})
  function readTurn(chat,message) {
    const turn=publicMessageId(message)
    if(!turn)return {}
    const row=readPrivate.get(chat.id,turn)
    if(!row)return {}
    return {basis:rowBasis(row),
      record:row.decision_json===null?null:JSON.parse(row.decision_json)}
  }
  const findChat=uuid=>{
    if(!isPublicChatUuid(uuid))return null
    const id=resolveChatReference(uuid)
    return id===null ? null : getChat(id)
  }
  function save(chat,message,mentorInterview) {
    if(updateDecision.run(JSON.stringify(mentorInterview),chat.id,publicMessageId(message)).changes!==1)
      throw new Error('interview_private_turn_missing')
  }
  function transaction(fn) {
    sqlite.exec('BEGIN IMMEDIATE')
    try {
      const result=fn()
      sqlite.exec('COMMIT')
      return result
    } catch(error) {
      sqlite.exec('ROLLBACK')
      throw error
    }
  }
  const inspect=(chat,record)=>{
    if(!record || !record.offer) return none()
    if(isFinished(record.state)) return {status:record.state}
    const {offer}=offerWeeklyMentorPreference({
      connection:sqlite,context:record.context,deferred:deferrals(chat,record.context),
    })
    return offer?.id===record.offer.id ? present(offer,record.context) : none()
  }
  const present=(offer,context)=>({status:'open',offer:context.intent==='revise_weekly_action'?
    {...offer,presentation:'correction'}:offer})
  function correctionContext(chat,message,basis) {
    const {revision,choice}=readWeeklyMentorDecision({connection:sqlite})
    if(!choice)return null
    const {taskId,dueDate}=basis
    const reference='profile:decision:weekly_task_action:v'+revision
    if(!Array.isArray(message.mentorAnalysis.used) || !message.mentorAnalysis.used.some(x=>
      x?.kind==='profile' && x.stage==='local_render' && x.id===reference && x.targetId===taskId))return null
    const materialRevision='correction:'+taskId+':'+dueDate+':v'+revision
    const context={intent:'revise_weekly_action',turnId:publicMessageId(message),materialRevision,
      changesNextStep:true,usefulWithoutAnswer:'none',eligibleActions:['define_done','protect_or_reschedule']}
    return deferrals(chat,context).length?null:context
  }
  function attachOffer(chat,message,context) {
    const {decision,offer}=offerWeeklyMentorPreference({
      connection:sqlite,context,deferred:deferrals(chat,context),
    })
    if(!offer)return {status:decision==='skipped'?'skipped':'none'}
    const canonicalContext={
      intent:context.intent,turnId:context.turnId,materialRevision:context.materialRevision,
      changesNextStep:context.changesNextStep,usefulWithoutAnswer:context.usefulWithoutAnswer,
      eligibleActions:offer.options.map(o=>o.value),
    }
    save(chat,message,{state:'open',context:canonicalContext,offer})
    return present(offer,canonicalContext)
  }
  return {
    // Runtime-owned entry point, not exposed as an API. Basis and response
    // are one commit; no downstream reader ever obtains a half-written turn.
    writeWeeklyAdvice(chat,message,basis) {
      const next={...chat,messages:[...chat.messages,message]}
      if(!basis){writeChat(next);return true}
      return transaction(()=>{
        // Another connection may remove or append to the chat while a model
        // call was in flight. Never leave an orphan or overwrite newer rows.
        const current=getChat(chat.id)
        if(!current || current.uuid!==chat.uuid)return false
        const updated={...current,updated_at:chat.updated_at,messages:[...current.messages,message]}
        const task=interactiveTask(updated,message,basis)
        const rendered=task && typeof message.text==='string' && weeklyTaskActionText(basis.action) ?
          JSON.stringify({action:basis.action,digest:renderedAdviceDigest(message,task)}) : null
        writeChat(updated)
        insertBasis.run(chat.id,publicMessageId(message),basis.taskId,basis.dueDate,rendered)
        return true
      })
    },
    // Only a still intact, typed advice turn supplies a draft.
    // Pure read: this is not consent and cannot create an intervention.
    readMentorInterventionDraft(chatUuid,turnUuid) {
      if(!isPublicChatUuid(turnUuid))return null
      const chat=findChat(chatUuid)
      const message=chat&&forUuid(chat,turnUuid)
      if(!message || typeof message.text!=='string')return null
      const row=readPrivate.get(chat.id,publicMessageId(message))
      if(!row?.rendered_advice_json)return null
      const task=interactiveTask(chat,message,rowBasis(row))
      if(!task)return null
      const rendered=JSON.parse(row.rendered_advice_json)
      const action=weeklyTaskActionText(rendered?.action)
      if(!action || rendered.digest!==renderedAdviceDigest(message,task))return null
      return {action,task:{id:task.task_id,title:task.title}}
    },
    readMentorInterview(chatUuid) {
      const chat=findChat(chatUuid)
      if(!chat)return missing()
      const message=latest(chat)
      const {basis,record}=readTurn(chat,message)
      if(!interactiveTask(chat,message,basis))return none()
      if(record)return inspect(chat,record)
      return correctionContext(chat,message,basis) ? {status:'none',correction:{turnId:publicMessageId(message)}} : none()
    },
    // This starts an explicit correction, not an inference-driven question.
    // It cannot save a preference until the separate remember command.
    openMentorInterviewCorrection(chatUuid,turnUuid) {
      if(!isPublicChatUuid(turnUuid))return missing()
      return transaction(()=>{
        const chat=findChat(chatUuid)
        if(!chat)return missing()
        const message=forUuid(chat,turnUuid)
        const {basis,record}=readTurn(chat,message)
        if(!interactiveTask(chat,message,basis))return missing()
        if(latest(chat)!==message)return stale()
        if(record) {
          if(record.context?.intent!=='revise_weekly_action')return stale()
          const projected=inspect(chat,record)
          return projected.status==='open'?projected:stale()
        }
        const context=correctionContext(chat,message,basis)
        return context?attachOffer(chat,message,context):stale()
      })
    },
    // Intentionally not an HTTP endpoint nor called by ordinary weekly/model
    // flows. A trusted producer must supply a typed decision on an actual turn.
    issueMentorInterview(chatUuid,turnUuid,context) {
      if(!isPublicChatUuid(turnUuid))return missing()
      return transaction(()=>{
        const chat=findChat(chatUuid)
        if(!chat)return missing()
        const message=forUuid(chat,turnUuid)
        if(!message)return missing()
        if(latest(chat)!==message)return stale()
        const {basis,record}=readTurn(chat,message)
        if(!interactiveTask(chat,message,basis))return {status:'not_eligible'}
        if(record)return inspect(chat,record)
        if(!context || context.turnId!==publicMessageId(message))return {status:'invalid_context'}
        return attachOffer(chat,message,context)
      })
    },
    answerMentorInterview(chatUuid,turnUuid,answer) {
      if(!isPublicChatUuid(turnUuid))return missing()
      return transaction(()=>{
        const chat=findChat(chatUuid)
        if(!chat)return missing()
        const message=forUuid(chat,turnUuid)
        const {basis,record}=readTurn(chat,message)
        if(!record?.offer || !interactiveTask(chat,message,basis))return missing()
        if(answer.offerId!==record.offer.id)return stale()
        const choice=answer.choice??null
        if(isFinished(record.state)) {
          return record.receipt?.action===answer.action && record.receipt?.choice===choice ?
            {...record.receipt.result,duplicate:true} : stale()
        }
        if(latest(chat)!==message)return stale()
        const applied=answerWeeklyMentorPreference({
          connection:sqlite,context:record.context,activeOffer:record.offer,
          deferred:deferrals(chat,record.context),answer,
        })
        if(!isFinished(applied.status))return applied
        const {deferred,...result}=applied
        save(chat,message,{...record,state:applied.status,...(deferred?{deferred}:{}),
          receipt:{action:answer.action,choice,result}})
        return result
      })
    },
  }
}
