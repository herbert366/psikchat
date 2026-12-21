const num = v => Number.isSafeInteger(v)&&v>=0?v:null
const text = (v,n=120) => typeof v==='string'?v.trim().replace(/\s+/g,' ').slice(0,n):''
const arr = (v,n) => Array.isArray(v)?v.slice(0,n):[]
const status = x => ['observed','partial','unavailable','not_configured','no_notes'].includes(x) ? x : 'unavailable'
function taskAlias(raw) {return typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>0?raw:null}
const localUrl=(v,domain)=>{
 if(typeof v!=='string'||v.length>1600)return ''
 try{
  const url=new URL(v)
  if(domain==='pyxis'){
   if(url.origin==='http://pyxis.localhost'&&!url.username&&!url.password&&url.pathname==='/'&&
      url.searchParams.get('tela')==='caixa'&&/^[A-Za-z0-9-]{1,100}$/.test(url.searchParams.get('atividade')??''))
    return url.href
  }else if(url.protocol==='obsidian:'&&url.hostname==='open'&&!url.username&&!url.password&&!url.pathname&&
           url.searchParams.get('vault')&&url.searchParams.get('file'))
   return url.href
 }catch{}
 return ''
}
const CHANNELS=['verified_agent','browser_channel','unverified']
const ASSIGNMENTS=['dot_only','owner_only','shared','unassigned','unknown']
const GOAL_CHANGES=['created','updated','deleted']
const countsFor=(keys,v)=>Object.fromEntries(keys.map(key=>[key,num(v?.[key])]))
const oneOf=(value,keys)=>keys.includes(value)?value:null
function eventSection(v,kind){
 const base={status:status(v?.status),count:num(v?.count),
  items:arr(v?.references,12).flatMap(row=>{
   const title=text(row?.title,140), url=localUrl(row?.url,'pyxis')
   if(!title||!url)return []
   const item={title,recordedAt:text(row.recorded_at,40),url}
   return [kind==='completion'?{...item,channel:oneOf(row.channel,CHANNELS),
    actorLabel:row.channel==='verified_agent'?text(row.actor_label,80):'',assignment:oneOf(row.assignment_now,ASSIGNMENTS)}:
    {...item,change:oneOf(row.change,GOAL_CHANGES)}]
  })}
 return kind==='completion'?{...base,channels:countsFor(CHANNELS,v?.channels),
  assignmentStatus:status(v?.assignment_status),assignment:countsFor(ASSIGNMENTS,v?.assignment),
  actors:arr(v?.actors,12).flatMap(r=>{const label=text(r?.label,80),count=num(r?.count);return label&&count!==null?[{label,count}]:[]})}:
  {...base,...countsFor(GOAL_CHANGES,v)}
}
function noteSection(s){
 const st=status(s?.status)
 return {status:st,count:num(s?.count),items:arr(s?.references,12).flatMap(r=>{
   const title=text(r?.title)
   return title?[{title,createdAt:text(r?.created_at,40),description:text(r?.description,180),url:localUrl(r?.url,'pyxis')}]:[]
 })}
}
export function projectWeeklyKnowledge(value){
 if(!value||typeof value!=='object')return undefined
 const v=value.vault,p=value.pyxis,group=p?.drafts_and_ideas_created_in_window
 const goalLinks=p?.current_goal_task_links, themes=v?.themes
 const completions=eventSection(p?.task_completion_evidence,'completion')
 return {
   vault:{status:status(v?.status),total:num(v?.total_markdown),created:num(v?.created_count),modified:num(v?.modified_count),
     themes:{status:status(themes?.status),taggedNotes:num(themes?.tagged_count),descriptionCount:num(themes?.description_count),
       groupCount:num(themes?.group_count),items:arr(themes?.references,12).flatMap(r=>{
        const label=text(r?.label,60), count=num(r?.count)
        return label&&count!==null?[{label,count}]:[]
       })},
     items:arr(v?.items,12).flatMap(row=>{
       const title=text(row?.title)
       return title?[{title,created:row.created_in_period===true,modified:row.modified_in_period===true,
         date:text(row.recorded_created_date,40),description:row.description_status==='explicit_frontmatter'?text(row.description,180):'',
         tags:arr(row.tags,16).map(tag=>text(tag,60)).filter(Boolean),url:localUrl(row.url,'vault')}]:[]
     })},
   notes:noteSection(group?.note),ideas:noteSection(group?.idea),completions,
   goalActivity:eventSection(p?.goal_activity_in_window,'goal'),
   goals:{status:status(goalLinks?.status),count:num(goalLinks?.goal_count),linkedCompletions:num(goalLinks?.completed_with_current_link),
     excludedLaterGoalChange:num(goalLinks?.excluded_later_goal_change),
     url:goalLinks?.url==='http://pyxis.localhost/?tela=perfil&aba=progresso'?goalLinks.url:'',
     items:arr(goalLinks?.references,12).flatMap(r=>{
      const title=text(r?.title)
      return title?[{title,goalId:typeof r.goal_id==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(r.goal_id)?r.goal_id:null,linked:num(r.linked_task_count),movements:{status:num(r.linked_completions_in_window)===null?'unavailable':
       completions.status==='partial'||goalLinks.status==='partial'?'partial':'observed',completed:num(r.linked_completions_in_window),
       items:eventSection({references:r.linked_completion_refs},'completion').items},taskIds:arr(r.tasks,50).map(t=>taskAlias(t?.task_id)).filter(x=>x!==null)}]:[]
     })}
 }
}
export function knowledgeFacts(k, pyxis, candidates){
 if(!k)return null
 const completed=new Set((pyxis.completed_tasks_in_window?.references??[]).map(t=>t.task_id))
 const late=new Set((pyxis.currently_open_overdue_tasks_due_in_window?.references??[]).map(t=>t.task_id))
 const counts=(ids,set)=>ids.filter(i=>set.has(i)).length
 return {
   vault:{status:k.vault.status,created:k.vault.created,modified:k.vault.modified,
    theme_status:status(k.vault.themes?.status),explicit_theme_groups:num(k.vault.themes?.groupCount),
    tagged_notes:num(k.vault.themes?.taggedNotes),described_notes:num(k.vault.themes?.descriptionCount)},
   pyxis_drafts:{status:k.notes.status,created:k.notes.count},
   pyxis_ideas:{status:k.ideas.status,created:k.ideas.count},
   completion_channels:{status:status(k.completions?.status),total:num(k.completions?.count),...countsFor(CHANNELS,k.completions?.channels)},
   completion_assignees:{status:status(k.completions?.assignmentStatus),...countsFor(ASSIGNMENTS,k.completions?.assignment)},
   goal_activity:{status:status(k.goalActivity?.status),...countsFor(GOAL_CHANGES,k.goalActivity)},
   linked_completions:num(k.goals.linkedCompletions),
   excluded_later_goal_change:num(k.goals.excludedLaterGoalChange),
   goals_with_links:k.goals.items.map((goal,index)=>({
     goal_option:index+1,linked_tasks:goal.linked,completed_links_observed:goal.movements?.completed??counts(goal.taskIds,completed),
     overdue_links_observed:counts(goal.taskIds,late),
     candidate_options:candidates.flatMap((t,i)=>goal.taskIds.includes(t.task_id)?[i+1]:[]),
   })),
   associations_partial:true,
 }
}
