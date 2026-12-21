import {readFileSync} from 'node:fs'
import path from 'node:path'
import {recordHypothesis,readPersonalProfile} from '../server/personalProfile.mjs'

const [dbPath, payload, ...rest] = process.argv.slice(2)
if (!dbPath || !payload || rest.length || !path.isAbsolute(dbPath) || !path.isAbsolute(payload))
  throw Error('Usage: node scripts/seed-local-profile.mjs ABS_DB ABS_PRIVATE_AXES_JSON')
const spec=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(payload)))
const allowed=new Set(['work_style','decision','communication','learning','goals','routine'])
if(!Array.isArray(spec)||!spec.length||spec.length>allowed.size||new Set(spec.map(s=>s.axis)).size!==spec.length||
  !spec.every(s=>s!==null&&typeof s==='object'&&Object.keys(s).sort().join(',')==='axis,evidence,text'&&allowed.has(s.axis)&&
    typeof s.text==='string'&&s.text.trim().length>=8&&s.text.length<=1000&&Array.isArray(s.evidence)&&s.evidence.length>0&&
    s.evidence.length<=5&&s.evidence.every(e=>typeof e==='string'&&e.length>0&&e.length<=200)))
  throw Error('Invalid private axes input')
const existing=readPersonalProfile({dbPath})
const results=[]
for(const s of spec){
  const axis=existing.axes.find(x=>x.id===s.axis)
  if(!axis||axis.revision!==0){results.push({axis:s.axis,outcome:'preserved_existing'});continue}
  try{
    const r=recordHypothesis({dbPath,input:{axis:s.axis,expectedRevision:0,text:s.text,evidence:[...s.evidence]}})
    results.push({axis:s.axis,outcome:r.applied?'inferred':'preserved_existing'})
  }catch(e){
    if(e?.status!==409)throw e
    results.push({axis:s.axis,outcome:'preserved_concurrent'})
  }
}
const after=readPersonalProfile({dbPath})
if(results.some(x=>x.outcome==='inferred'&&!after.axes.some(a=>a.id===x.axis&&a.source==='inferred'&&a.revision>=1)))
  throw Error('Profile seed could not be verified')
console.log(JSON.stringify({axes:results,total:after.axes.length,explicitRatings:after.axes.filter(a=>a.rating!==null).length}))
