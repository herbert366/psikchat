import assert from 'node:assert/strict'
import test from 'node:test'
import { selectWeeklyArchiveCandidates } from '../server/weeklyLocalAdapters.mjs'
const row=(id,text,status='local_archive')=>({id:'archive:safe:'+id,text,version:'fixture',status})
test('local archive requires two distinctive anchors and rejects missing or unclear matches',()=>{
 const entries=[
  row(1,'Atlas trabalho outras coisas'),
  row(2,'Atlas delivery checklist foi aprovado'),
  row(3,'Editor delivery checklist'),
  row(4,'Atlas delivery checklist','inactive'),
 ]
 const result=selectWeeklyArchiveCandidates(entries,['Atlas','delivery','checklist'],1)
 assert.deepEqual(result,[{id:'archive:safe:2',sourceId:'fixture',text:'Atlas delivery checklist foi aprovado'}])
 assert.deepEqual(selectWeeklyArchiveCandidates(entries,['Atlas']),[])
 assert.deepEqual(selectWeeklyArchiveCandidates(entries,['para','projeto']),[])
})
test('local archive recognizes latin anchors adjacent to Han and normalizes accents',()=>{
 const entries=[row(1,'\u8bb0\u5fc6Atlas \u8868\u8bb0revis\u00e3o'),row(2,'Atlas')]
 assert.equal(selectWeeklyArchiveCandidates(entries,['atlas','revisao'])[0]?.id,'archive:safe:1')
})
