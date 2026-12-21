// PsykChat local runner with a generation-scoped control inbox.
// Bind and control are separate: there is NO management HTTP endpoint.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,realpathSync,renameSync,watch,writeFileSync} from 'node:fs'
import {registerHooks} from 'node:module'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {createLocalRuntimeAdmission} from './local-runtime-admission.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
process.chdir(root)
const appLocal=realpathSync(process.env.LOCALAPPDATA)
const manifest=realpathSync(process.argv[2])
const key=path.relative(appLocal,manifest)
assert(key && !path.isAbsolute(key) && !key.startsWith('..'+path.sep),'Control path must stay in this Windows profile')
const control=path.dirname(manifest)
const plan=JSON.parse(readFileSync(manifest,'utf8'))
const {generation,port,host,dist,db,dependencies,paused}=plan
assert(/^[0-9a-f]{32}$/.test(generation) && Number.isInteger(port) && port>1023 && port<65536)
assert(/^psikchat(?:-[a-z0-9]+)?\.localhost$/.test(host) && typeof paused==='boolean')
assert(path.isAbsolute(db) && path.isAbsolute(dist) && path.isAbsolute(dependencies))
if (host==='psikchat.localhost') assert.equal(port,18863,'Official listener port must be stable')
else assert.notEqual(port,18863,'Fixture may not occupy the official port')
const {preview}=await import(pathToFileURL(path.join(dependencies,'vite','dist','node','index.js')).href)

process.title='PsykChat - local web'
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const html=readFileSync(path.join(dist,'index.html'))
const asset=html.toString('utf8').match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
assert(asset && !asset.includes('..'))
const bytes=readFileSync(path.join(dist,asset))
assert(!bytes.includes('http://localhost:8787'),'Expected same-origin build')
assert.equal(hash(html),plan.index_sha256)
assert.equal(hash(bytes),plan.asset_sha256)

const before=new DatabaseSync(db,{readOnly:true})
try {assert(before.prepare('SELECT EXISTS (SELECT 1 FROM chats) OR EXISTS (SELECT 1 FROM memories) AS nonempty').get().nonempty)}
finally {before.close()}
process.env.APP_DB_PATH=db
// The Safe Maintenance slot owns local-only configuration. A fixture has its own
// slot and cannot inherit the official library through the process environment.
delete process.env.PSYKCHAT_COUNSELOR_BOOKS_ROOT
delete process.env.PSYKCHAT_COUNSELOR_INDEX_DIR
const slot=path.dirname(control)
const libraryConfig=path.join(slot,'counselor-books.json')
if (existsSync(libraryConfig)) {
  assert.equal(realpathSync(libraryConfig),libraryConfig,'Library settings must be a regular slot file')
  const stat=lstatSync(libraryConfig)
  assert(stat.isFile() && stat.size<=4096,'Invalid local library settings file')
  const settings=JSON.parse(readFileSync(libraryConfig,'utf8'))
  assert(settings && settings.version===1 && Object.keys(settings).length===2 &&
    typeof settings.root==='string' && path.isAbsolute(settings.root) &&
    !settings.root.startsWith('//') && !settings.root.startsWith('\\\\'),'Invalid local library settings')
  process.env.PSYKCHAT_COUNSELOR_BOOKS_ROOT=path.resolve(settings.root)
  const indexDir=path.join(slot,'counselor-index')
  assert.equal(realpathSync(indexDir),indexDir,'Library index must stay in its private slot')
  assert(lstatSync(indexDir).isDirectory(),'Library index requires a directory')
  process.env.PSYKCHAT_COUNSELOR_INDEX_DIR=indexDir
}
const entry=new URL('../server/index.mjs',import.meta.url)
const code=readFileSync(entry,'utf8').replaceAll('\r\n','\n')
const boundary='server.listen(port, () => {\n  console.log(`API pronta em http://localhost:${port}`)\n})'
assert.equal(code.split(boundary).length,2,'Unexpected API listener contract')
const hook=registerHooks({load(url,context,next){return url===entry.href
  ?{format:'module',shortCircuit:true,source:code.replace(boundary,'export {server as api, runtimeDb}')}:next(url,context)}})
const {api,runtimeDb}=await import(entry.href);hook.deregister()
const [listener,...other]=api.listeners('request')
assert(listener && !other.length && !api.listening)
const gate=createLocalRuntimeAdmission(listener.bind(api))
let lease=paused?gate.freeze():null
const allowed=new Set([host,host+':'+port])
const local=await preview({
  root,configFile:false,envFile:false,publicDir:false,clearScreen:false,build:{outDir:dist},
  preview:{host:'127.0.0.1',port,strictPort:true,cors:false,open:false,allowedHosts:[host]},
  plugins:[{name:'psikchat-local-api',configurePreviewServer(s){s.middlewares.use((req,res,next)=>{
    const target=req.headers.host,origin=req.headers.origin,route=req.url?.split('?')[0]||'/'
    const deny=()=>{res.writeHead(403,{'Cache-Control':'no-store'});res.end()}
    if(!allowed.has(target)||(origin&&origin!=='http://'+target))return deny()
    if(!route.startsWith('/api/'))return next()
    if(req.headers['sec-fetch-site']==='cross-site'||(!['GET','HEAD','OPTIONS'].includes(req.method)&&origin!=='http://'+target))return deny()
    // Health is read-only and may be checked before user traffic is admitted.
    if(route==='/api/health'&&req.method==='GET'){res.writeHead(200,{'Cache-Control':'no-store','Content-Type':'application/json'});res.end('{"ok":true}');return}
    const writeHead=res.writeHead
    res.writeHead=function(status,headers){const clean={...headers,'Cache-Control':'no-store'};for(const k of Object.keys(clean))if(k.toLowerCase().startsWith('access-control-'))delete clean[k];return writeHead.call(this,status,clean)}
    if(route==='/api/model'&&req.method==='GET'){listener.call(api,req,res);return}
    void gate.request(req,res)
  })}}]
})
assert.equal(local.httpServer.address().port,port)

let last=null, sequence=0, busy=false, stopped=false
const commandPath=path.join(control,'command.json')
const statusPath=path.join(control,'status.json')
function publish(phase,id=last) {
  const staging=statusPath+'.'+process.pid+'.tmp'
  writeFileSync(staging,JSON.stringify({generation,pid:process.pid,host,port,phase,id,sequence,state:gate.status(),index_sha256:hash(html),asset_sha256:hash(bytes)}),'utf8')
  renameSync(staging,statusPath)
}
publish(lease?'held':'ready')
const watcher=watch(control,(_,name)=>{if(!name||name==='command.json')void handleCommand()})
watcher.on('error',()=>{if(!lease)lease=gate.freeze();watcher.close()})
async function handleCommand(){
  if(busy||stopped)return
  let cmd
  try{cmd=JSON.parse(readFileSync(commandPath,'utf8'))}catch{return}
  if(cmd?.generation!==generation||!/^[0-9a-f]{32}$/.test(cmd.id)||!Number.isSafeInteger(cmd.sequence)
    ||cmd.sequence!==sequence+1||!['freeze','resume','stop'].includes(cmd.op))return
  sequence=cmd.sequence;busy=true
  try{
    if(cmd.op==='freeze'){
      if(!lease)lease=gate.freeze()
      publish('draining',cmd.id)
      await gate.waitForIdle(lease)
      last=cmd.id;publish('held')
    }else if(cmd.op==='resume'){
      if(!lease||gate.status().active)throw Error('Not held and drained')
      gate.resume(lease);lease=null
      last=cmd.id;publish('ready')
    }else{
      if(!lease||gate.status().active)throw Error('Stop requires held and fully drained admission')
      watcher.close()
      const closed=new Promise((resolve,reject)=>local.httpServer.close(error=>error?reject(error):resolve()))
      local.httpServer.closeIdleConnections()
      await closed
      runtimeDb.close()
      stopped=true;last=cmd.id;publish('stopped')
    }
  }catch{last=cmd.id;publish('uncertain')}
  finally{busy=false;if(!stopped)void handleCommand()}
}
void handleCommand()
