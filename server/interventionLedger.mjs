import {createHash} from 'node:crypto'
import {isPublicChatUuid,publicMessageId} from './chatIdentity.mjs'

const transitions={
  proposed:{amend:'proposed',accept:'accepted',refuse:'refused'},
  accepted:{attempt:'attempted',withdraw:'withdrawn'},
  attempted:{feedback:'feedback_recorded',no_feedback:'no_feedback',withdraw:'withdrawn'},
  no_feedback:{feedback:'feedback_recorded',withdraw:'withdrawn'},
}
const initialStates={propose:'proposed',accept_plan:'accepted'}
const fields={propose:['turnUuid','plan'],accept_plan:['turnUuid','plan'],amend:['plan'],feedback:['feedback'],
  accept:[],refuse:[],attempt:[],no_feedback:[],withdraw:[],erase:[]}
const exactKeys=(value,keys)=>value&&Object.getPrototypeOf(value)===Object.prototype&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))
const ref=value=>isPublicChatUuid(value)?value.toLowerCase():null
const line=(s,max)=>typeof s==='string'&&s.length<=max&&s.isWellFormed()&&!/[\u0000-\u001f\u007f-\u009f]/u.test(s)&&s.trim()||null
function reviewDate(value){
  if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value))return null
  const d=new Date(value+'T00:00:00.000Z')
  return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===value?value:null
}
const planValidators={objective:value=>line(value,180),hypothesis:value=>line(value,400),
  action:value=>line(value,400),criterion:value=>line(value,240),reviewOn:reviewDate}
function planOf(value) {
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||!Object.hasOwn(value,'action')||
     Reflect.ownKeys(value).some(key=>!Object.hasOwn(planValidators,key)))return null
  const plan={}
  // Preserve canonical field order for replay of receipts from the full-plan version.
  for(const [key,validate] of Object.entries(planValidators)){
    if(!Object.hasOwn(value,key))continue
    const field=validate(value[key])
    if(field===null)return null
    plan[key]=field
  }
  return plan
}
function commandOf(input) {
  const type=input?.type
  if(typeof type!=='string'||!Object.hasOwn(fields,type)||!exactKeys(input,['type','operationId','expectedRevision',...fields[type]]))return null
  const operationId=ref(input.operationId), expectedRevision=input.expectedRevision
  const isInitial=Object.hasOwn(initialStates,type)
  if(!operationId||!Number.isSafeInteger(expectedRevision)||(isInitial?expectedRevision!==0:expectedRevision<1))return null
  const command={type,operationId,expectedRevision}
  if(isInitial)command.turnUuid=ref(input.turnUuid)
  if(isInitial||type==='amend')command.plan=planOf(input.plan)
  if(type==='feedback')command.feedback=line(input.feedback,600)
  return Object.values(command).every(v=>v!==null)?command:null
}

// Internal, explicitly invoked only. Never attach these values to chat JSON, model context, or search.
export function createInterventionLedger({sqlite,getChat,resolveChatReference,clock=()=>new Date()}) {
  transact(()=>sqlite.exec(SQL))
  const read=sqlite.prepare('SELECT * FROM mentor_interventions WHERE chat_id=? AND id=?')
  const receipt=sqlite.prepare('SELECT * FROM mentor_intervention_receipts WHERE chat_id=? AND operation_id=?')
  const timeline=sqlite.prepare('SELECT action,state,revision,recorded_at FROM mentor_intervention_receipts WHERE chat_id=? AND intervention_id=? ORDER BY revision')
  const insert=sqlite.prepare("INSERT OR IGNORE INTO mentor_interventions(id,chat_id,turn_uuid,revision,state,plan_json) VALUES(?,?,?,1,?,?)")
  const update=sqlite.prepare('UPDATE mentor_interventions SET revision=?,state=?,plan_json=?,feedback=? WHERE chat_id=? AND id=? AND revision=?')
  const erase=sqlite.prepare("UPDATE mentor_interventions SET revision=revision+1,state='erased',turn_uuid=NULL,plan_json=NULL,feedback=NULL WHERE chat_id=? AND id=? AND revision=?")
  const clearReceipts=sqlite.prepare('DELETE FROM mentor_intervention_receipts WHERE chat_id=? AND intervention_id=?')
  const addReceipt=sqlite.prepare('INSERT INTO mentor_intervention_receipts VALUES(?,?,?,?,?,?,?,?)')

  const chatFor=key=>{const uuid=ref(key); const id=uuid&&resolveChatReference(uuid); return id==null?null:getChat(id)}
  const hasTurn=(chat,turn)=>chat.messages.some(m=>m.author==='assistant'&&publicMessageId(m)===turn)
  function transact(work) {
    sqlite.exec('BEGIN IMMEDIATE')
    try {const result=work();sqlite.exec('COMMIT');return result}
    catch(error){sqlite.exec('ROLLBACK');throw error}
  }

  function get(chatUuid, interventionId) {
    const chat=chatFor(chatUuid), id=ref(interventionId)
    if(!chat||!id)return {status:'not_found'}
    const row=read.get(chat.id,id)
    if(!row||row.state==='erased'||!hasTurn(chat,row.turn_uuid))return {status:'not_found'}
    const plan=JSON.parse(row.plan_json)
    return {status:'available',id,state:row.state,revision:row.revision,
      source:{kind:'assistant_turn',chatUuid:ref(chatUuid),turnUuid:row.turn_uuid},
      plan:Object.hasOwn(plan,'hypothesis')?{...plan,hypothesisKind:'hypothesis'}:plan,
      feedback:row.feedback===null?null:{kind:'self_report',text:row.feedback},
      history:timeline.all(chat.id,id).map(r=>({type:r.action,state:r.state,revision:r.revision,recordedAt:r.recorded_at}))}
  }

  function apply(chatUuid, interventionId, input) {
    const suppliedChat=ref(chatUuid), id=ref(interventionId), command=commandOf(input)
    if(!suppliedChat||!id||!command)return {status:'invalid'}
    return transact(()=>{
      const chat=chatFor(suppliedChat)
      if(!chat)return {status:'not_found'}
      const row=read.get(chat.id,id)
      if(row?.state==='erased')return {status:command.type==='erase'?'erased':'not_found'}
      if(command.type==='erase'){
        if(!row)return {status:'not_found'}
        if(row.revision!==command.expectedRevision)return {status:'stale',revision:row.revision}
        erase.run(chat.id,id,row.revision)
        clearReceipts.run(chat.id,id) // retain only opaque ID + chat for a stale-create tombstone
        return {status:'erased'}
      }
      const initialState=initialStates[command.type]
      if(initialState&&!hasTurn(chat,command.turnUuid))return {status:'not_found'}
      if(!initialState&&(!row||!hasTurn(chat,row.turn_uuid)))return {status:'not_found'}
      const {type,operationId,expectedRevision}=command
      const fingerprint=createHash('sha256').update(JSON.stringify([id,command])).digest('hex')
      const previous=receipt.get(chat.id,operationId)
      if(previous)return previous.fingerprint===fingerprint?
        {status:'applied',state:previous.state,revision:previous.revision,replayed:true}:{status:'operation_conflict'}
      let revision=1,state=initialState
      if(initialState){
        if(row||insert.run(id,chat.id,command.turnUuid,initialState,JSON.stringify(command.plan)).changes!==1)
          return {status:'proposal_conflict'}
      } else {
        if(row.revision!==expectedRevision)return {status:'stale',revision:row.revision}
        state=transitions[row.state]?.[type]
        if(!state)return {status:'invalid_transition',state:row.state}
        revision=row.revision+1
        if(update.run(revision,state,command.plan?JSON.stringify(command.plan):row.plan_json,
                      command.feedback??row.feedback,chat.id,id,row.revision).changes!==1)
          throw Error('intervention_revision_changed')
      }
      addReceipt.run(chat.id,operationId,id,fingerprint,type,state,revision,clock().toISOString())
      return {status:'applied',state,revision,replayed:false}
    })
  }
  // An erased record stays private and must not be offered again on reload.
  function hasRecord(chatUuid,id) {
    const chat=chatFor(chatUuid), key=ref(id)
    return Boolean(chat&&key&&read.get(chat.id,key))
  }
  return {get,apply,hasRecord}
}

const SQL = [
  "CREATE TABLE IF NOT EXISTS mentor_interventions (",
  "id TEXT PRIMARY KEY NOT NULL, chat_id INTEGER NOT NULL, turn_uuid TEXT, revision INTEGER NOT NULL CHECK(revision>=1),",
  "state TEXT NOT NULL CHECK(state IN ('proposed','accepted','attempted','feedback_recorded','no_feedback','refused','withdrawn','erased')),",
  "plan_json TEXT CHECK(plan_json IS NULL OR json_valid(plan_json)), feedback TEXT,",
  "CHECK((state='erased' AND turn_uuid IS NULL AND plan_json IS NULL AND feedback IS NULL)",
  "OR (state<>'erased' AND turn_uuid IS NOT NULL AND plan_json IS NOT NULL)),",
  "CHECK((state='feedback_recorded')=(feedback IS NOT NULL)));",
  "CREATE UNIQUE INDEX IF NOT EXISTS mentor_intervention_per_turn ON mentor_interventions(chat_id,turn_uuid);",
  "CREATE TABLE IF NOT EXISTS mentor_intervention_receipts (",
  "chat_id INTEGER NOT NULL, operation_id TEXT NOT NULL, intervention_id TEXT NOT NULL, fingerprint TEXT NOT NULL,",
  "action TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, recorded_at TEXT NOT NULL,",
  "PRIMARY KEY(chat_id,operation_id), UNIQUE(chat_id,intervention_id,revision));",
  "CREATE TRIGGER IF NOT EXISTS mentor_interventions_delete_chat AFTER DELETE ON chats BEGIN",
  "DELETE FROM mentor_intervention_receipts WHERE chat_id=OLD.id;",
  "DELETE FROM mentor_interventions WHERE chat_id=OLD.id; END;",
].join('\n')
