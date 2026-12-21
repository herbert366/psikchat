import {useEffect,useLayoutEffect,useRef,useState,type RefObject} from 'react'
import type {WeeklyTaskAction} from '../appTypes'
import {isMentorInterviewStale,type AppDataSource,type MentorInterviewState} from '../dataSource'
import {MentorInterview,type MentorInterviewDecision} from './MentorInterview'

const validChoice=(x:unknown):x is WeeklyTaskAction=>x==='define_done'||x==='protect_or_reschedule'
const isOffer=(value:MentorInterviewState|null,turnId:string)=>{
  const o=value?.status==='open'?value.offer:null
  if(!o||o.kind!=='weekly_task_action'||o.turnId!==turnId||typeof o.id!=='string'||!o.id||o.canSkip!==true||
     !Array.isArray(o.options)||o.options.length!==2||!o.options.every(x=>x&&validChoice(x.value))||
     new Set(o.options.map(x=>x.value)).size!==2)return null
  return o
}

export function ChatMentorInterview({chatId,turnId,dataSource,scrollContainer}:{
  chatId:string;turnId:string;dataSource:Pick<AppDataSource,'loadMentorInterview'|'openMentorInterviewCorrection'|'decideMentorInterview'>
  scrollContainer?:RefObject<HTMLDivElement|null>
}){
 const card=useRef<HTMLDivElement>(null)
 const opening=useRef<AbortController|null>(null)
 const focusCorrection=useRef(false)
 const [correctionState,setCorrectionState]=useState<'idle'|'opening'|'error'>('idle')
 const [expired,setExpired]=useState<{chatId:string;turnId:string}|null>(null)
 const [loaded,setLoaded]=useState<{chatId:string;turnId:string;value:MentorInterviewState;pinnedTop:number|null}|null>(null)
 useEffect(()=>{
   const controller=new AbortController()
   void dataSource.loadMentorInterview?.(chatId,controller.signal).then(value=>{
     if(controller.signal.aborted)return
     const box=scrollContainer?.current
     // Optional UI arriving async must not jump a reader who scrolled back.
     const pinnedTop=box&&isOffer(value,turnId)&&box.scrollHeight-box.clientHeight-box.scrollTop<=28
       ? box.scrollTop : null
     setLoaded({chatId,turnId,value,pinnedTop})
   }).catch(()=>{})
   return ()=>{controller.abort();opening.current?.abort();opening.current=null}
 },[chatId,turnId,dataSource,scrollContainer])
 const current=loaded?.chatId===chatId&&loaded.turnId===turnId?loaded.value:null
 const offer=isOffer(current,turnId)
 const canCorrect=current?.status==='none'&&current.correction?.turnId===turnId
 useLayoutEffect(()=>{
   if(offer&&focusCorrection.current){
     focusCorrection.current=false
     card.current?.querySelector<HTMLElement>('h3')?.focus({preventScroll:true})
   }
   if(!offer||loaded?.pinnedTop===null||loaded?.pinnedTop===undefined)return
   const box=scrollContainer?.current
   if(!box||!card.current||Math.abs(box.scrollTop-loaded.pinnedTop)>28)return
   const hiddenBottom=card.current.getBoundingClientRect().bottom-box.getBoundingClientRect().bottom
   if(hiddenBottom>0)box.scrollTop+=Math.ceil(hiddenBottom)+8
 },[offer,loaded,scrollContainer])
 async function openCorrection(){
   if(!canCorrect||opening.current||!dataSource.openMentorInterviewCorrection)return
   const controller=new AbortController()
   opening.current=controller
   setCorrectionState('opening')
   try {
     const value=await dataSource.openMentorInterviewCorrection(chatId,turnId,controller.signal)
     if(controller.signal.aborted)return
     if(isOffer(value,turnId)?.presentation!=='correction')throw new Error('correction_unavailable')
     const box=scrollContainer?.current
     focusCorrection.current=true
     setLoaded({chatId,turnId,value,pinnedTop:box?.scrollTop??null})
     setCorrectionState('idle')
   }catch(error){
     if(!controller.signal.aborted){
       if(isMentorInterviewStale(error)){
         setExpired({chatId,turnId})
         setCorrectionState('idle')
       }else setCorrectionState('error')
     }
   }finally{if(opening.current===controller)opening.current=null}
 }
 if(expired?.chatId===chatId&&expired.turnId===turnId)
   return <p role="status">Esta opção não está mais disponível nesta revisão.</p>
 if(!dataSource.decideMentorInterview)return null
 if(!offer){
   if(!canCorrect||!dataSource.openMentorInterviewCorrection)return null
   return <div data-ui-scope="mentor-interview-correction">
     <button type="button" className="plain-action" data-ui-purpose="open-weekly-preference-correction"
       disabled={correctionState==='opening'} onClick={()=>void openCorrection()}>
       {correctionState==='opening'?'Abrindo preferência…':'Ajustar preferência'}
     </button>
     {correctionState==='error'&&<p role="alert">Não consegui abrir a preferência. Atualize a revisão e tente de novo.</p>}
   </div>
 }
 async function decide(answer:MentorInterviewDecision){
   if(!offer||!dataSource.decideMentorInterview||answer.offerId!==offer.id||answer.action==='answer')
      throw new Error('invalid_mentor_interview_choice')
   const reply=await dataSource.decideMentorInterview(chatId,turnId,answer).catch(error=>{
     if(isMentorInterviewStale(error))setExpired({chatId,turnId})
     throw error
   })
   if(!reply || (answer.action==='skip' ? reply.status!=='skipped' : !['saved','unchanged'].includes(reply.status)))
      throw new Error('mentor_interview_not_applied')
 }
 return <div ref={card} data-mentor-interview-entry><MentorInterview offer={{kind:'mentor_interview_offer',id:offer.id,
   ...(offer.presentation==='correction'?{title:'Ajustar preferência da revisão'}:{}),
   question:offer.presentation==='correction'?
     'Se esta decisão surgir de novo, o que você prefere fazer primeiro?':
     'Em revisões futuras, quando as duas opções fizerem sentido, qual você prefere como primeiro passo?',
   choices:offer.options.map(option=>option.value)}} onDecision={decide} /></div>
}
