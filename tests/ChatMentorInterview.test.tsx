import {expect,it,vi} from 'vitest'
import {act,render,screen,waitFor} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {createApiDataSource,type MentorInterviewState} from '../src/dataSource'
import {ChatMentorInterview} from '../src/components/ChatMentorInterview'

function open(turnId:string):MentorInterviewState {
 return {status:'open',offer:{kind:'weekly_task_action',id:'offer:'+turnId,turnId,canSkip:true,
  options:[{value:'define_done',label:'A'},{value:'protect_or_reschedule',label:'B'}]}}
}
const region=()=>screen.queryByRole('region',{name:'Pergunta opcional do Mentor'})

it('shows nothing for no offer, a different turn, malformed choices, or a transport failure',async()=>{
 const decideMentorInterview=vi.fn()
 for(const value of [{status:'none'},open('old'),{status:'open',offer:{...open('now').offer,options:[]}},new Error('offline')]){
   const loadMentorInterview=vi.fn(async()=>{if(value instanceof Error)throw value;return value as MentorInterviewState})
   const node=render(<ChatMentorInterview chatId="a" turnId="now" dataSource={{loadMentorInterview,decideMentorInterview}}/>)
   await act(async()=>{})
   expect(loadMentorInterview).toHaveBeenCalled()
   expect(region()).not.toBeInTheDocument()
   node.unmount()
 }
 expect(decideMentorInterview).not.toHaveBeenCalled()
})

it('only remembers an offered choice after explicit confirmation, under the bound chat and turn',async()=>{
 const user=userEvent.setup()
 const loadMentorInterview=vi.fn(async()=>open('turn-a'))
 const decideMentorInterview=vi.fn(async()=>({status:'saved'} as const))
 render(<ChatMentorInterview chatId="chat-a" turnId="turn-a" dataSource={{loadMentorInterview,decideMentorInterview}}/>)
 await user.click(await screen.findByRole('radio',{name:/menor resultado/}))
 expect(decideMentorInterview).not.toHaveBeenCalled()
 await user.click(screen.getByRole('button',{name:'Guardar preferência'}))
 expect(decideMentorInterview).toHaveBeenCalledExactlyOnceWith('chat-a','turn-a',{action:'remember',choice:'define_done',offerId:'offer:turn-a'})
 expect(await screen.findByRole('status')).toHaveTextContent('Preferência guardada.')
})

it('does not display the previous chat offer when the old response arrives late',async()=>{
 let finish:(value:MentorInterviewState)=>void=()=>{}
 const loadMentorInterview=vi.fn((id:string)=>id==='a'?new Promise<MentorInterviewState>(cb=>{finish=cb}):Promise.resolve({status:'none'} as const))
 const decideMentorInterview=vi.fn()
 const dataSource={loadMentorInterview,decideMentorInterview}
 const {rerender}=render(<ChatMentorInterview chatId="a" turnId="a1" dataSource={dataSource}/>)
 rerender(<ChatMentorInterview chatId="b" turnId="b1" dataSource={dataSource}/>)
 await act(async()=>{finish(open('a1'))})
 await waitFor(()=>expect(loadMentorInterview).toHaveBeenCalledTimes(2))
 expect(region()).not.toBeInTheDocument()
 expect(decideMentorInterview).not.toHaveBeenCalled()
})

it('reveals a new card only for a reader already at the bottom, without moving keyboard focus',async()=>{
  const user=userEvent.setup()
  for(const startingTop of [260,20]){
    const scroller=document.createElement('div')
    const rect=(bottom:number)=>({bottom,height:bottom,top:0,x:0,y:0,left:0,right:500,width:500,toJSON:()=>({})})
    const geometry=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
      return rect(this.hasAttribute('data-mentor-interview-entry')?430:400)
    })
    Object.defineProperties(scroller,{scrollHeight:{value:660},clientHeight:{value:400},scrollTop:{value:startingTop,writable:true}})
    const scrollContainer={current:scroller}
    let finish:(value:MentorInterviewState)=>void=()=>{}
    const dataSource={loadMentorInterview:vi.fn(()=>new Promise<MentorInterviewState>(cb=>{finish=cb})),decideMentorInterview:vi.fn()}
    const n=render(<><input aria-label="Rascunho"/><ChatMentorInterview chatId="chat" turnId="current" dataSource={dataSource} scrollContainer={scrollContainer}/></>)
    const draft=screen.getByRole('textbox',{name:'Rascunho'})
    await user.click(draft)
    await act(async()=>{finish(open('current'))})
    expect(region()).toBeInTheDocument()
    expect(scroller.scrollTop).toBe(startingTop===260?298:20)
    expect(draft).toHaveFocus()
    n.unmount()
    geometry.mockRestore()
  }
})


it('keeps a retryable 503, but a stale 409 retires the action without touching the draft',async()=>{
 const turnId='current'
 const offered=open(turnId)
 if(offered.offer)offered.offer.presentation='correction'
 const user=userEvent.setup()
 const requests=vi.fn<typeof fetch>()
  .mockResolvedValueOnce(new Response(JSON.stringify(offered)))
  .mockResolvedValueOnce(new Response(JSON.stringify({status:'interview_temporarily_unavailable'}),{status:503}))
  .mockResolvedValueOnce(new Response(JSON.stringify({status:'stale_offer',profileChanged:false}),{status:409}))
 vi.stubGlobal('fetch',requests)
 try {
   render(<><input aria-label="Rascunho" defaultValue="texto preservado"/><ChatMentorInterview chatId="chat"
     turnId={turnId} dataSource={createApiDataSource('http://127.0.0.1:1')}/></>)
   const save=()=>screen.getByRole('button',{name:'Guardar preferência'})
   await user.click(await screen.findByRole('radio',{name:/menor resultado/}))
   await user.click(save())
   expect(await screen.findByRole('alert')).toHaveTextContent('Você pode tentar de novo.')
   expect(save()).toBeEnabled()
   await user.click(save())
   expect(await screen.findByRole('status')).toHaveTextContent('Esta opção não está mais disponível')
   expect(screen.queryByRole('button',{name:'Guardar preferência'})).not.toBeInTheDocument()
   expect(screen.getByRole('textbox',{name:'Rascunho'})).toHaveValue('texto preservado')
   expect(requests).toHaveBeenCalledTimes(3)
 } finally {
   vi.unstubAllGlobals()
 }
})
