import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createLocalBookCounselor, listLocalBookLenses, LOCAL_BOOKS_LENS} from '../server/counselorBooks.mjs'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'

const makeEpub = String.raw`from sys import argv
from zipfile import ZipFile
mode = argv[2]
title = 'Duas Decisões' if mode == 'second' else 'Memória e revisão'
owner = 'Outra Pessoa' if mode == 'other' else 'Íris Rocha'
with ZipFile(argv[1], 'w') as f:
    f.writestr('META-INF/container.xml','<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>')
    f.writestr('OPS/book.opf','''<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata>
<dc:title>'''+title+'''</dc:title>'''+('<dc:creator>'+owner+'</dc:creator>' if mode != 'anonymous' else '')+'''
</metadata><manifest><item id="ch" media-type="application/xhtml+xml" href="'''+('../../../bad.xhtml' if mode == 'escape' else 'chapter.xhtml')+'''"/></manifest><spine><itemref idref="ch"/></spine></package>''')
    f.writestr('OPS/chapter.xhtml','''<html><head><title>Não consta como capítulo</title></head><body>
<h1>Prática de revisão</h1><p>Comece sua revisão pela ação que realmente muda a decisão.</p>
<p>Uma ideia única de exercício.</p><script><p>tokenprivadoz</p></script>
</body></html>''')
`
const writeEpub = (file, mode) => execFileSync(process.platform === 'win32'?'python':'python3',
  ['-I','-B','-X','utf8','-c',makeEpub,file,mode],{windowsHide:true})

async function isolated(t, root, opts={}) {
  const work = await mkdtemp(join(tmpdir(),'psykchat-book-probe-'))
  if (!root) {root=join(work,'approved');await mkdir(root,{recursive:true})}
  await opts.seed?.(root)
  const indexDirectory=opts.index?await mkdir(join(work,'index')).then(()=>join(work,'index')):undefined
  const noModel = ()=>{throw new Error('unexpected_inference')}
  const consultCounselor = createLocalBookCounselor({root,indexDirectory})
  const {server,runtimeDb} = await createPsykChatRuntime({
    dbPath:join(work,'isolated.sqlite'),consultCounselor,weeklyCounselorLens:LOCAL_BOOKS_LENS,
    llmClient:{embed:noModel,chat:noModel,chatStream:noModel},
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));runtimeDb.close();await rm(work,{recursive:true,force:true})})
  const post = async (request,origin) => {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/counselor/consult',{
      method:'POST',headers:{'content-type':'application/json',...(origin?{origin}:{})},body:JSON.stringify(request)
    })
    return {http:response.status,payload:await response.json()}
  }
  return {work,root,post,consultCounselor,indexDirectory}
}
const request = terms=>({lensId:LOCAL_BOOKS_LENS,terms})
test('local HTTP reads only approved EPUBs and returns exact UTF-8 provenance',async t=>{
  const {work,root,post}=await isolated(t)
  writeEpub(join(root,'unrelated-filename.epub'),'named')
  writeEpub(join(root,'no-author.epub'),'anonymous')
  writeEpub(join(root,'illegal-member.epub'),'escape')
  await mkdir(join(root,'subdir'))
  writeEpub(join(root,'subdir','not-approved.epub'),'named')
  writeEpub(join(work,'unapproved.epub'),'named')
  await writeFile(join(root,'not-supported.pdf'),'not an EPUB')
  await writeFile(join(root,'broken.epub'),'truncated')
  const {http,payload}=await post(request(['revisao','decisão']))
  assert.equal(http,200);assert.equal(payload.status,'partial');assert.equal(payload.inspected,2)
  assert.equal(payload.gaps.length,2)
  assert.equal(payload.citations[0].title,'Memória e revisão')
  assert.equal(payload.citations.find(c=>c.author)?.author,'Íris Rocha')
  assert.ok(payload.citations.some(c=>!Object.hasOwn(c,'author')))
  assert.ok(payload.citations.every(c=>c.locator==='Prática de revisão' && c.quote==='Comece sua revisão pela ação que realmente muda a decisão.'))
  assert.doesNotMatch(JSON.stringify(payload), /unrelated-filename|not-approved|not-supported|illegal-member|approved[\\/]/)
  assert.equal((await post({...request(['revisão']),path:work})).http,400)
  assert.equal((await post(request(['revisão']),'https://other.example')).http,403)
  assert.equal((await post(request(['tokenprivadoz']))).payload.status,'incomplete')
  assert.equal((await post({lensId:'invalid',terms:['revisao']})).payload.status,'unknown_lens')
})
test('clear empty, no match, unsupported or missing collection states',async t=>{
  const {root,post,consultCounselor,work}=await isolated(t)
  assert.equal((await post(request(['revisão']))).payload.status,'no_curated_sources')
  writeEpub(join(root,'one.epub'),'named')
  assert.equal((await post(request([]))).payload.status,'no_terms')
  assert.equal((await post(request(['nonexistentword']))).payload.status,'no_match')
  assert.equal((await consultCounselor({...request(['revisão']),maxBytes:2})).status,'over_budget')
  await assert.rejects(()=>consultCounselor({...request(['revisão']),maxPassages:0}))
  assert.equal((await createLocalBookCounselor({root:join(work,'missing')})(request(['revisão']))).status,'unavailable')
})
test('lenses use an exact explicit author across different titles, not filename or repeated editions',async t=>{
  const {root,post}=await isolated(t)
  writeEpub(join(root,'copy-a.epub'),'named')
  writeEpub(join(root,'copy-b.epub'),'named')
  writeEpub(join(root,'iris-misleading-filename.epub'),'other')
  writeEpub(join(root,'anonymous.epub'),'anonymous')
  assert.equal((await listLocalBookLenses({root})).length,1)
  writeEpub(join(root,'second.epub'),'second')
  const lenses=await listLocalBookLenses({root})
  assert.equal(lenses.length,2)
  const lens=lenses.find(l=>l.kind==='works_inspired')
  assert.equal(lens.workCount,2);assert.equal(lens.author,'Íris Rocha')
  const {http,payload}=await post({lensId:lens.id,terms:['revisão']})
  assert.equal(http,200);assert.equal(payload.inspected,2)
  assert.ok(payload.citations.every(c=>c.author==='Íris Rocha'))
  assert.equal((await post({lensId:'books-author-'+'a'.repeat(64),terms:['revisão']})).payload.status,'unknown_lens')
})
test('query cache is invalidated for a new file or removed evidence; concurrent callers do not duplicate a cold scan',async t=>{
  const {root,post}=await isolated(t)
  const first=join(root,'first.epub')
  writeEpub(first,'named')
  const query=request(['revisão'])
  const [a,b]=await Promise.all([post(query),post(query)])
  assert.deepEqual(a,b);assert.equal(a.payload.inspected,1)
  writeEpub(join(root,'second.epub'),'second')
  assert.equal((await post(query)).payload.inspected,2)
  await rm(first)
  const {payload}=await post(query)
  assert.equal(payload.inspected,1);assert.ok(payload.citations.every(c=>c.title==='Duas Decisões'))
})
test('index prewarms off readiness, supports distinct queries, refreshes only changes, and never serves removed evidence',async t=>{
  const {root,post,consultCounselor,indexDirectory}=await isolated(t,undefined,{index:true,seed:root=>{
    writeEpub(join(root,'first.epub'),'named')
    writeEpub(join(root,'second.epub'),'second')
  }})
  const before=await post(request(['revisão']))
  assert.ok(['warming','found'].includes(before.payload.status))
  const prepared=await consultCounselor.refreshIndex()
  assert.equal(prepared.removed,0)
  assert.equal(prepared.parsed+prepared.reused,2)
  assert.ok(prepared.bytes>0 && prepared.bytes<=64*1024*1024)
  const x=await post(request(['revisão'])), y=await post(request(['exercício']))
  assert.equal(x.payload.status,'found');assert.equal(y.payload.status,'found')
  assert.notEqual(x.payload.citations[0].quote,y.payload.citations[0].quote)
  assert.equal((await post(request(['neverfound']))).payload.status,'no_match')
  await rm(join(root,'first.epub'))
  writeEpub(join(root,'second.epub'),'other')
  writeEpub(join(root,'new.epub'),'anonymous')
  const updating=await post(request(['revisão']))
  assert.equal(updating.payload.status,'warming');assert.deepEqual(updating.payload.citations,[])
  const changed=await consultCounselor.refreshIndex()
  assert.equal(changed.parsed,2);assert.equal(changed.removed,1);assert.equal(changed.reused,0)
  const after=await post(request(['revisão']))
  assert.equal(after.payload.inspected,2)
  assert.ok(after.payload.citations.every(c=>!c.author||c.author==='Outra Pessoa'))
  writeEpub(join(root,'new.epub'),'second')
  assert.equal((await post(request(['revisão']))).payload.status,'warming')
  const single=await consultCounselor.refreshIndex()
  assert.equal(single.parsed,1);assert.equal(single.reused,1)
  const last=await post(request(['revisão']))
  assert.ok(last.payload.citations.some(c=>c.title==='Duas Decisões'))
  const restarted=createLocalBookCounselor({root,indexDirectory})
  const rest=await restarted.refreshIndex()
  assert.equal(rest.parsed,0);assert.equal(rest.reused,2)
})
test('index refuses foreign storage and never creates a database in the approved book folder',async t=>{
  const {root,work}=await isolated(t,undefined,{seed:root=>writeEpub(join(root,'first.epub'),'named')})
  const inside=createLocalBookCounselor({root,indexDirectory:root})
  await assert.rejects(()=>inside.refreshIndex())
  const foreign=join(work,'private-existing')
  await mkdir(foreign)
  const sentinel=join(foreign,'counselor-books-v1.sqlite')
  await writeFile(sentinel,'do not replace')
  await assert.rejects(()=>createLocalBookCounselor({root,indexDirectory:foreign}).refreshIndex())
  const {readFile,stat}=await import('node:fs/promises')
  assert.equal(await readFile(sentinel,'utf8'),'do not replace')
  await assert.rejects(()=>stat(join(root,'counselor-books-v1.sqlite')))
})
test('authorized real corpus indexed: prewarm and new terms timings via local API only',{skip:!process.env.PSYKCHAT_AUTHORIZED_BOOKS_PROBE},async t=>{
  const start=performance.now()
  const {post,consultCounselor}=await isolated(t,process.env.PSYKCHAT_AUTHORIZED_BOOKS_PROBE,{index:true})
  const first=await post(request(['habits','practice','atenção','prioridade']))
  const prepared=await consultCounselor.refreshIndex()
  const preparedMs=Math.round(performance.now()-start)
  const times=[]
  for (const terms of [['habits','practice','atenção','prioridade'],['time','books','choices'],['decisions','work','choice']]) {
    const startQuery=performance.now()
    const {http,payload}=await post(request(terms))
    times.push(Math.round(performance.now()-startQuery))
    assert.equal(http,200);assert.ok(payload.citations.length>0)
    assert.equal(payload.inspected,33)
    assert.ok(payload.citations.every(x=>x.title&&x.quote.length<=640))
  }
  assert.ok(prepared.bytes<=64*1024*1024)
  console.log(JSON.stringify({indexed:true,firstStatus:first.payload.status,preparedMs,
    changedTermsMs:times,indexedFiles:prepared.parsed,indexedBytes:prepared.bytes,unavailable:prepared.unavailable}))
})
test('authorized real corpus: local HTTP evidence summary only',{skip:!process.env.PSYKCHAT_AUTHORIZED_BOOKS_PROBE},async t=>{
  const {post}=await isolated(t,process.env.PSYKCHAT_AUTHORIZED_BOOKS_PROBE)
  const start=performance.now()
  const query=request(['habits','practice','atenção','prioridade'])
  const {http,payload}=await post(query)
  const coldMs=Math.round(performance.now()-start)
  assert.equal(http,200)
  assert.ok(payload.inspected>=1 && payload.citations.length>=1)
  assert.ok(payload.citations.every(x=>x.kind==='book' && x.title && x.quote.length<=640))
  const startWarm=performance.now()
  assert.deepEqual((await post(query)).payload,payload)
  const warmMs=Math.round(performance.now()-startWarm)
  const lenses=await listLocalBookLenses({root:process.env.PSYKCHAT_AUTHORIZED_BOOKS_PROBE})
  const authors=lenses.filter(x=>x.kind==='works_inspired')
  let verifiedLens=null
  for (const lens of authors) {
    const result=await post({...query,lensId:lens.id})
    assert.ok(result.payload.citations.every(x=>x.author===lens.author))
    if(result.payload.citations.length){verifiedLens={inspected:result.payload.inspected,citations:result.payload.citations.length};break}
  }
  console.log(JSON.stringify({http,status:payload.status,inspected:payload.inspected,unavailable:payload.gaps.length,
    citations:payload.citations.length,withAuthor:payload.citations.filter(x=>x.author).length,
    withChapter:payload.citations.filter(x=>x.locator).length,bytes:payload.payloadBytes,coldMs,warmMs,
    authorLenses:authors.length,verifiedLens}))
})