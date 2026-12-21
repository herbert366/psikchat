import {readWeeklyMentorDecision,updatePersonalProfile} from './personalProfile.mjs'
import {deferMentorQuestion,selectMentorQuestion} from './mentorQuestionTriage.mjs'

// Only wire this pilot from a server-owned typed user intent, never from
// weekly model output or arbitrary request JSON. This is not a text classifier.
const kind='weekly_task_action'
const scope='decision'
const field='weeklyTaskAction'
const intents=new Set(['choose_weekly_action','revise_weekly_action'])
const labels=new Map([
  ['define_done','Definir o que precisa estar pronto'],
  ['protect_or_reschedule','Proteger tempo ou mudar o prazo'],
])
const key=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(value)
const useful=new Set(['none','conditional','direct'])
const validContext=c=>c && intents.has(c.intent) && key(c.turnId) && key(c.materialRevision) &&
  typeof c.changesNextStep==='boolean' && useful.has(c.usefulWithoutAnswer) &&
  Array.isArray(c.eligibleActions) && c.eligibleActions.length===labels.size &&
  new Set(c.eligibleActions).size===labels.size && c.eligibleActions.every(a=>labels.has(a))
const result=(decision,reason)=>({decision,offer:null,...(reason?{reason}:{})})
const offerId=(c,current)=>JSON.stringify([kind,c.turnId,c.materialRevision,current.revision,c.intent])
const sameOffer=(a,b)=>a && b && a.kind===kind && a.id===b.id && a.turnId===b.turnId &&
  a.materialRevision===b.materialRevision && a.expectedRevision===b.expectedRevision

function offerFor({context,current,deferred}) {
  const revising=context.intent==='revise_weekly_action'
  if(revising ? !current.choice : !!current.choice) return result('no_question')
  const triage=selectMentorQuestion({purpose:'advice',deferred,candidates:[{
    scope,field,materialRevision:context.materialRevision,priority:1,
    changesNextStep:context.changesNextStep,usefulWithoutAnswer:context.usefulWithoutAnswer,
  }]})
  if(triage.decision!=='ask') return result(triage.decision)
  return {decision:'ask',offer:{
    kind,id:offerId(context,current),turnId:context.turnId,materialRevision:context.materialRevision,
    expectedRevision:current.revision,canSkip:true,
    // The caller may render these two actions; only an explicit preference
    // confirmation goes to remember, not selecting an action for today.
    options:[...labels].map(([value,label])=>({value,label})),
  }}
}

export function offerWeeklyMentorPreference({dbPath,connection,context,deferred=[]}={}) {
  if(!validContext(context)) return result('no_question')
  try { return offerFor({context,current:readWeeklyMentorDecision({dbPath,connection}),deferred}) }
  catch { return result('no_question','profile_unavailable') }
}

const answerResult=(status,extra={})=>({status,profileChanged:false,...extra})
export function answerWeeklyMentorPreference({dbPath,connection,context,activeOffer,deferred=[],answer,now}={}) {
  // activeOffer must be from the current trusted assistant turn record;
  // answer is the only client-controlled object. The ID is a binding,
  // not a signature or a replacement for server origin/ownership checks.
  if(!validContext(context) || !activeOffer || !answer || !['remember','skip'].includes(answer.action) ||
     !Object.hasOwn(answer,'offerId') || typeof answer.offerId!=='string' ||
     Object.keys(answer).some(k=>!['action','offerId','choice'].includes(k)) ||
     (answer.action==='remember' ? !labels.has(answer.choice) : Object.hasOwn(answer,'choice'))) {
    return answerResult('invalid_answer')
  }
  try {
    const current=readWeeklyMentorDecision({dbPath,connection})
    const {offer}=offerFor({context,current,deferred})
    if(!sameOffer(activeOffer,offer) || answer.offerId!==offer.id) return answerResult('stale_offer')
    if(answer.action==='skip') {
      // Persist through the canonical chat/turn history at the integration
      // boundary. No profile row is touched for a skip.
      return answerResult('skipped',{deferred:deferMentorQuestion({
        scope,field,materialRevision:offer.materialRevision,canSkip:offer.canSkip,
      })})
    }
    if(current.choice===answer.choice) return answerResult('unchanged')
    const {axis}=updatePersonalProfile({dbPath,connection,now,input:{
      axis:scope,action:context.intent==='revise_weekly_action'?'correct':'declare',
      expectedRevision:offer.expectedRevision,weeklyTaskAction:answer.choice,
    }})
    return {status:'saved',profileChanged:true,revision:axis.revision,choice:axis.weeklyTaskAction}
  } catch(error) {
    if(error?.code==='revision_conflict') return answerResult('stale_offer')
    return answerResult('profile_unavailable')
  }
}
