import test from 'node:test'
import assert from 'node:assert/strict'
import { knowledgeFacts, projectWeeklyKnowledge } from '../server/weeklyKnowledge.mjs'

const sample=()=>{
 const obsidianUrl='obsidian://open?vault=Mind&file=private%2Fpath'
 const eventUrl='http://pyxis.localhost/?tela=caixa&atividade=opaque-note-evt'
 const event={title:'PRIVATE_TITLE',recorded_at:'2026-12-18T14:00:00Z',url:eventUrl,actor_label:'PRIVATE_ACTOR',
  actorIdentity:{id:'PRIVATE_ID'},channel:'verified_agent',assignment_now:'owner_only'}
 return projectWeeklyKnowledge({
  vault:{status:'observed',created_count:1,modified_count:2,
   themes:{status:'observed',tagged_count:2,description_count:1,group_count:1,references:[{label:'PRIVATE_THEME',count:2}]},
   items:[{title:'PRIVATE_FILENAME',description:'PRIVATE_DESCRIPTION',description_status:'explicit_frontmatter',
    tags:['PRIVATE_THEME'],url:obsidianUrl},{title:'Invalid link',url:'https://example.invalid/?secret=private'}]},
  pyxis:{
   task_completion_evidence:{status:'observed',count:1,channels:{verified_agent:1,browser_channel:0,unverified:0},
    assignment_status:'observed',assignment:{dot_only:0,owner_only:1,shared:0,unassigned:0,unknown:0},actors:[{label:'PRIVATE_ACTOR',count:1}],references:[event]},
   goal_activity_in_window:{status:'observed',count:1,created:0,updated:1,deleted:0,references:[{...event,change:'updated'}]},
   current_goal_task_links:{status:'observed',goal_count:1,completed_with_current_link:0,excluded_later_goal_change:1,
    url:'http://pyxis.localhost/?tela=perfil&aba=progresso',
    references:[{goal_id:'PRIVATE_GOAL_ID',title:'PRIVATE_GOAL',linked_task_count:1,linked_completions_in_window:0,
     tasks:[{task_id:41110,title:'PRIVATE_TASK'}]}]}
  }
 })
}

test('collector metadata remains locally useful and the provider only sees explicit aggregate facts',()=>{
 const local=sample()
 assert.equal(local.vault.items[0].url,'obsidian://open?vault=Mind&file=private%2Fpath')
 assert.equal(local.vault.items[0].description,'PRIVATE_DESCRIPTION')
 assert.equal(local.vault.items[0].tags[0],'PRIVATE_THEME')
 assert.equal(local.vault.items[1].url,'')
 assert.equal(local.completions.items[0].actorLabel,'PRIVATE_ACTOR')
 assert.deepEqual(local.completions.actors,[{label:'PRIVATE_ACTOR',count:1}])
 assert.equal(local.goalActivity.items[0].change,'updated')
 assert.equal(local.goals.items[0].goalId,'PRIVATE_GOAL_ID')
 assert.equal(local.goals.items[0].movements.completed,0)
 const projection=knowledgeFacts(local,{completed_tasks_in_window:{references:[{task_id:41110}]}},[{task_id:41110}])
 assert.equal(projection.goals_with_links[0].completed_links_observed,0)
 assert.equal(projection.excluded_later_goal_change,1)
 assert.equal(projection.completion_channels.verified_agent,1)
 assert.equal(projection.completion_assignees.owner_only,1)
 assert.equal(projection.vault.explicit_theme_groups,1)
 assert.equal(projection.goal_activity.updated,1)
 assert.doesNotMatch(JSON.stringify(projection),/PRIVATE_|private%2Fpath|opaque-note-evt|example\.invalid|obsidian:|pyxis\.localhost|41110/)
})
test('unavailable collections never turn into observed zero on the provider projection',()=>{
 const k=projectWeeklyKnowledge({})
 const facts=knowledgeFacts(k,{},[])
 assert.equal(facts.completion_channels.status,'unavailable')
 assert.equal(facts.completion_channels.verified_agent,null)
 assert.equal(facts.completion_assignees.dot_only,null)
 assert.equal(facts.goal_activity.created,null)
 assert.equal(facts.linked_completions,null)
 assert.equal(facts.vault.tagged_notes,null)
})
