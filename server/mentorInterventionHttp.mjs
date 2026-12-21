import {isPrivateLocalSurface} from './memoryLifecycle.mjs'
import {isPublicChatUuid} from './chatIdentity.mjs'

const route=/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/mentor-intervention(\/draft)?$/
const maxBodyBytes=8192
const statusCodes={available:200,applied:200,erased:200,not_found:404,invalid:400,
  stale:409,operation_conflict:409,proposal_conflict:409,invalid_transition:409}

function send(response,status,body,headers={}) {
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin',
    'X-Content-Type-Options':'nosniff',...headers}).end(JSON.stringify(body))
}

/** The public turn reference doubles as the private record ID. It is not a credential. */
export async function handleMentorIntervention(request,response,url,runtimeDb) {
  const path=url.pathname.match(route)
  if(!path)return false
  const [,chatUuid,turnUuid,draft]=path
  const method=request.method
  const write=method==='POST'
  if(!isPrivateLocalSurface(request,url,'mentor-intervention',{requireOrigin:write})){
    send(response,403,{status:'local_intervention_required'});return true
  }
  if((draft&&write)||(method!=='GET'&&!write)){
    send(response,405,{status:'method_not_allowed'},{Allow:draft?'GET':'GET, POST'});return true
  }
  if(url.search||!isPublicChatUuid(chatUuid)||!isPublicChatUuid(turnUuid)){
    send(response,404,{status:'not_found'});return true
  }
  let command
  if(write){
    if(request.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json'){
      send(response,415,{status:'json_required'});return true
    }
    const tooLarge=()=>send(response,413,{status:'request_too_large'},{Connection:'close'})
    if(Number(request.headers['content-length'])>maxBodyBytes){tooLarge();return true}
    try {
      const chunks=[]
      let bytes=0
      for await(const chunk of request.iterator({destroyOnReturn:false})){
        bytes+=chunk.length
        if(bytes>maxBodyBytes){tooLarge();return true}
        chunks.push(chunk)
      }
      command=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
      if(!command||typeof command!=='object'||Array.isArray(command)||Object.hasOwn(command,'turnUuid'))
        throw new TypeError('invalid_command')
      // The URL owns the turn identity. The body may supply a plan, not a different provenance.
      if(command.type==='propose'||command.type==='accept_plan')command={...command,turnUuid}
    } catch {
      send(response,400,{status:'invalid'});return true
    }
  }
  try {
    if(draft){
      const proposal=runtimeDb.readMentorInterventionDraft(chatUuid,turnUuid)
      send(response,200,proposal?{status:'draft',...proposal}:{status:'none'})
      return true
    }
    const result=write
      ? runtimeDb.applyMentorIntervention(chatUuid,turnUuid,command)
      : runtimeDb.readMentorIntervention(chatUuid,turnUuid)
    const code=statusCodes[result.status]
    if(!code)throw new TypeError('unexpected_ledger_status')
    send(response,code,result)
  } catch {
    send(response,503,{status:'intervention_temporarily_unavailable'})
  }
  return true
}
