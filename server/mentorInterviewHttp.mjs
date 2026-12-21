import {isPrivateLocalSurface} from './memoryLifecycle.mjs'
import {isPublicChatUuid} from './chatIdentity.mjs'

const collection=/^\/api\/chats\/([^/]+)\/mentor-interview$/
const decision=/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/mentor-interview$/
const maximum=2048

function send(response,status,body,headers={}) {
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin',
    'X-Content-Type-Options':'nosniff',...headers})
  response.end(JSON.stringify(body))
}

export async function handleMentorInterview(request,response,url,runtimeDb) {
  const list=url.pathname.match(collection)
  const answer=url.pathname.match(decision)
  if(!list&&!answer)return false
  const expected=list?'GET':'POST'
  if(!isPrivateLocalSurface(request,url,'mentor-interview',{requireOrigin:expected==='POST'})) {
    send(response,403,{status:'local_interview_required'});return true
  }
  if(request.method!==expected) {
    send(response,405,{status:'method_not_allowed'},{Allow:expected});return true
  }
  if(url.search || !isPublicChatUuid((list??answer)[1]) || (answer&&!isPublicChatUuid(answer[2]))) {
    send(response,404,{status:'not_found'});return true
  }
  let submitted, opensCorrection=false
  if(answer) {
    if(request.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json') {
      send(response,415,{status:'json_required'});return true
    }
    const tooLarge=()=>send(response,413,{status:'request_too_large'},{Connection:'close'})
    if(Number(request.headers['content-length'])>maximum){tooLarge();return true}
    try {
      const chunks=[]
      let bytes=0
      for await(const chunk of request.iterator({destroyOnReturn:false})) {
        bytes+=chunk.length
        if(bytes>maximum){tooLarge();return true}
        chunks.push(chunk)
      }
      submitted=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)))
    } catch {
      send(response,400,{status:'invalid_answer'});return true
    }
    opensCorrection=submitted?.action==='open_correction' && Object.keys(submitted).length===1
    if(!opensCorrection&&(!submitted || typeof submitted!=='object' || Array.isArray(submitted) ||
       typeof submitted.offerId!=='string' || submitted.offerId.length<1 || submitted.offerId.length>512 ||
       !['remember','skip'].includes(submitted.action) ||
       Object.keys(submitted).some(k=>!['offerId','action','choice'].includes(k)) ||
       (submitted.action==='remember' ? !['define_done','protect_or_reschedule'].includes(submitted.choice) :
         Object.hasOwn(submitted,'choice')))) {
      send(response,400,{status:'invalid_answer'});return true
    }
  }
  try {
    const result=list ? runtimeDb.readMentorInterview(list[1]) : opensCorrection ?
      runtimeDb.openMentorInterviewCorrection(answer[1],answer[2]) :
      runtimeDb.answerMentorInterview(answer[1],answer[2],submitted)
    const code={not_found:404,stale_offer:409,invalid_answer:400,profile_unavailable:503}[result.status]??200
    send(response,code,result)
  } catch {
    // Includes busy SQLite or an atomic write failure. Retry must use the
    // same offer and action; never acknowledge a half-persisted preference.
    send(response,503,{status:'interview_temporarily_unavailable'})
  }
  return true
}
