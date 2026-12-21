"""Project adapter for Safe Maintenance. No signal/kill and no router changes."""
import base64
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPConnection
import json
import msvcrt
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent.parent
HEX = re.compile(r"[0-9a-f]{64}")
TOKEN = re.compile(r"[0-9a-f]{32}")
SYSTEM = {"S-1-5-18", "S-1-5-32-544"}
NO_WINDOW = subprocess.CREATE_NO_WINDOW

def ps(command):
    encoded=base64.b64encode(command.encode("utf-16le")).decode("ascii")
    return subprocess.check_output(["powershell.exe","-NoProfile","-NonInteractive","-EncodedCommand",encoded],
                                   timeout=12,creationflags=NO_WINDOW).decode("ascii").strip()

def acl(path):
    # Paths passed as single-quoted literals to a fixed, encoded command.
    literal=str(path).replace("'","''")
    script=("$ErrorActionPreference='Stop';$u=[Security.Principal.WindowsIdentity]::GetCurrent().User;"
            f"$a=Get-Acl -LiteralPath '{literal}';"
            "$r=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|"
            "Where-Object{[int]$_.AccessControlType -eq 0 -and ([int]$_.FileSystemRights -band 0xD0156)}|"
            "ForEach-Object{$_.IdentityReference.Value});"
            "@{user=$u.Value;owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;writers=$r}|"
            "ConvertTo-Json -Compress")
    state=json.loads(ps(script))
    if state["owner"] != state["user"] or set(state["writers"])-({state["user"]}|SYSTEM):
        raise ValueError("Control state ACL must restrict writes to the profile owner, SYSTEM and Administrators")

def safe_path(path, base):
    resolved=Path(path).resolve(strict=True)
    if not resolved.is_relative_to(base):
        raise ValueError("Control data escaped its private profile")
    return resolved

def read(path):
    # Windows can deny a status read briefly while the owned Node process
    # atomically replaces the receipt. Retry the read, never the action.
    for delay in (.025, .05, .1, .2, .4, None):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except PermissionError:
            if path.name != "status.json" or delay is None:
                raise
            time.sleep(delay)

def atomic(path, value):
    tmp=path.with_name(path.name+"."+secrets.token_hex(8))
    try:
        tmp.write_text(json.dumps(value,ensure_ascii=True),encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(tmp,path)
                break
            except PermissionError:
                if attempt==4: raise
                time.sleep(.025*2**attempt)
    finally:
        tmp.unlink(missing_ok=True)

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream,"sha256").hexdigest()

def release_snapshot(release):
    project,dist,deps,node=(Path(release[k]).resolve(strict=True) for k in ("project","dist","deps","node"))
    candidates = {
        "node": node, "vite": deps/"vite/dist/node/index.js", "lock": project/"package-lock.json",
        "config": project/"src/config.ts", "owner": project/"scripts/local-runtime-owner.mjs",
        "gate": project/"scripts/local-runtime-admission.mjs",
    }
    candidates.update({"server/"+p.name:p for p in (project/"server").glob("*.mjs")})
    candidates.update({"frontend/"+p.relative_to(dist).as_posix():p for p in dist.rglob("*") if p.is_file()})
    if "frontend/index.html" not in candidates or "server/index.mjs" not in candidates:
        raise ValueError("Missing program or build")
    return {key:digest(p) for key,p in sorted(candidates.items())}

def verify_release(release):
    if not TOKEN.fullmatch(release.get("id","")) or release_snapshot(release)!=release["hashes"]:
        raise ValueError("Reviewed release pins changed")
    hashes=release["hashes"]
    asset=re.search(r'src="(/assets/[^"]+\.js)"', (Path(release["dist"])/"index.html").read_text(encoding="utf-8"))
    if not asset or "frontend"+asset[1] not in hashes:
        raise ValueError("Reviewed entry asset not pinned")
    return hashes["frontend/index.html"],hashes["frontend"+asset[1]]

@contextmanager
def exclusive(slot):
    with (slot/"promotion.lock").open("a+b") as stream:
        if stream.seek(0,os.SEEK_END)==0: stream.write(b"0");stream.flush()
        stream.seek(0)
        try: msvcrt.locking(stream.fileno(),msvcrt.LK_NBLCK,1)
        except OSError: yield False;return
        try: yield True
        finally:
            stream.seek(0);msvcrt.locking(stream.fileno(),msvcrt.LK_UNLCK,1)

def listening(port):
    with socket.socket() as sock:
        sock.settimeout(.4)
        return sock.connect_ex(("127.0.0.1",port))==0

def port_pid(port):
    return int(ps(f"(Get-NetTCPConnection -State Listen -LocalPort {port} | Where-Object LocalAddress -eq '127.0.0.1').OwningProcess"))

def get(host, port, route):
    conn=HTTPConnection("127.0.0.1",port,timeout=3)
    try:
        conn.request("GET",route,headers={"Host":host})
        with conn.getresponse() as res:
            if res.status!=200: raise RuntimeError("Local verification failed: "+str(res.status))
            return res.read(2_097_152)
    finally: conn.close()

def receipt(slot, current):
    folder=safe_path(slot/current["generation"],slot)
    state=read(folder/"status.json")
    if state["generation"]!=current["generation"] or state["pid"]!=current["pid"]:
        raise RuntimeError("Launcher receipt identity mismatch")
    return folder,state

def wait(check, seconds):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        try:
            result=check()
            if result:return result
        except FileNotFoundError: pass
        time.sleep(.1)
    raise TimeoutError("No authoritative generation receipt within the bounded wait")

def command(slot, current, verb, phase):
    folder,state=receipt(slot,current)
    ident=secrets.token_hex(16)
    atomic(folder/"command.json",{"generation":current["generation"],"id":ident,"op":verb,
                                 "sequence":state["sequence"]+1})
    wait(lambda: (s if s["id"]==ident and s["phase"]==phase else None)
         if (s:=receipt(slot,current)[1]) else None,15)

def prove(plan, slot, active, hashes):
    _,s=receipt(slot,active)
    port,host=plan["port"],plan["host"]
    if s["port"]!=port or s["host"]!=host or port_pid(port)!=active["pid"]:
        raise RuntimeError("Independent port ownership failed")
    if (s["index_sha256"],s["asset_sha256"])!=hashes: raise RuntimeError("Generation hash mismatch")
    if hashlib.sha256(get(host,port,"/")).hexdigest()!=hashes[0] or not json.loads(get(host,port,"/api/health"))["ok"]:
        raise RuntimeError("Runtime does not serve reviewed bytes")

def launch(plan, slot, release):
    hashes=verify_release(release)
    generation=secrets.token_hex(16)
    control=slot/generation
    control.mkdir()
    manifest=control/"manifest.json"
    atomic(manifest,{"generation":generation,"port":plan["port"],"host":plan["host"],"dist":release["dist"],
                     "db":plan["db"],"dependencies":release["deps"],"paused":True,
                     "index_sha256":hashes[0],"asset_sha256":hashes[1]})
    env={k:v for k,v in os.environ.items() if k.upper() not in {"NODE_PATH","NODE_OPTIONS"}}
    argv=[release["node"]]
    if plan["fixture"]:
        env.update(OPENROUTER_API_KEY="fixture-no-inference",OPENROUTER_BASE_URL="http://127.0.0.1:1")
    else:
        argv.append("--env-file="+str(Path(plan["env_file"]).resolve(strict=True)))
    argv += [str(Path(release["project"])/"scripts/local-runtime-owner.mjs"),str(manifest)]
    process=subprocess.Popen(argv,cwd=release["project"],env=env,stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                             creationflags=NO_WINDOW|subprocess.CREATE_NEW_PROCESS_GROUP)
    active={"generation":generation,"pid":process.pid,"release_id":release["id"]}
    try:
        wait(lambda: (s if s["phase"]=="held" else None) if (s:=receipt(slot,active)[1]) else None,20)
        if process.poll() is not None: raise RuntimeError("Candidate exited")
        prove(plan,slot,active,hashes)
        verify_release(release)
        return active
    except Exception:
        if process.poll() is not None and not listening(plan["port"]):
            raise NotStarted("Candidate exited and the port remains free") from None
        raise

class NotStarted(RuntimeError): pass

def plan_schema(plan):
    profile=Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    slot=safe_path(plan["slot"],profile)
    if slot==profile or (not plan["fixture"] and slot!=profile/"PsykChat"/"maintenance"):
        raise ValueError("Use a dedicated private maintenance directory")
    port,host=plan["port"],plan["host"]
    if type(port) is not int or not 1024<=port<=65535 or (plan["fixture"] and
            (port==18863 or host!="psikchat-fixture.localhost")) or (not plan["fixture"] and (port,host)!=(18863,"psikchat.localhost")):
        raise ValueError("Unsafe port or Host")
    if plan["fixture"]: safe_path(plan["db"],slot)
    Path(plan["db"]).resolve(strict=True)
    return slot


def prove_model(plan, key):
    expected = plan.get(key)
    if expected is None:
        return
    value = json.loads(get(plan["host"], plan["port"], "/api/model"))
    # Accept the owned response contract only; the expected projection cannot
    # contain arbitrary keys that accidentally match missing values.
    if not isinstance(value,dict) or not all(k in value and value[k]==v for k,v in expected.items()):
        raise RuntimeError("Reviewed model does not match the listener")

def validate_model_guard(plan):
    keys={"expected_generation","model_before","model_after"}
    if not keys.intersection(plan):
        return
    if not keys.issubset(plan) or not isinstance(plan["expected_generation"],str) or not TOKEN.fullmatch(plan["expected_generation"]) or not plan["previous"]:
        raise ValueError("Invalid guarded model transition")
    for key in ("model_before","model_after"):
        obj=plan[key]
        if not isinstance(obj,dict) or set(obj)!={"model","providers"} or not isinstance(obj["model"],str) or not re.fullmatch(
                r"[a-z0-9.-]+/[a-z0-9.-]+",obj["model"]) or not isinstance(obj["providers"],list) or len(obj["providers"])!=1 or not (
                isinstance(obj["providers"][0],str) and re.fullmatch(r"[a-z0-9./_-]+",obj["providers"][0])):
            raise ValueError("Invalid guarded model identity")

def deploy(manifest):
    plan=read(manifest)
    slot=plan_schema(plan)
    validate_model_guard(plan)
    candidate,previous=plan["candidate"],plan["previous"]
    try: acl(slot);verify_release(candidate)
    except (ValueError,KeyError,OSError) as exc: return 1,{"status":"failed","changed":False,"detail":str(exc)}
    if previous: verify_release(previous)
    pointer,ledger=slot/"active.json",slot/("transition-"+digest(manifest)+".json")
    with exclusive(slot) as acquired:
        if not acquired:return 75,{"status":"blocked","changed":False,"detail":"Another owner holds the local maintenance slot."}
        active=read(pointer) if pointer.exists() else None
        if active and active["release_id"]==candidate["id"]:
            prove(plan,slot,active,verify_release(candidate))
            prove_model(plan,'model_after')
            return 0,{"status":"succeeded","verified":True,"detail":"Already active; no replay.","evidence":active}
        if active and (not previous or active["release_id"]!=previous["id"]):
            # A terminal receipt describes a superseded plan, not a new uncertain effect.
            # A started or unrecognized receipt still needs reconciliation before replay.
            if not ledger.exists() or read(ledger).get("phase") in {"verified","restored"}:
                return 1,{"status":"failed","changed":False,"detail":"Active generation no longer matches reviewed rollback."}
        if 'expected_generation' in plan and (not active or active['generation']!=plan['expected_generation']):
            return 1,{'status':'failed','changed':False,'detail':'Active generation no longer matches the benchmark.'}
        if ledger.exists(): raise RuntimeError("This reviewed transition has already started; inspect its receipt before another attempt")
        if not active and listening(plan["port"]):
            return 75,{"status":"blocked","changed":False,"detail":"Legacy or unknown owner still listening; natural exit required."}
        if not previous and not plan["fixture"]:
            return 1,{"status":"failed","changed":False,"detail":"First activation needs a reviewed previous release."}
        verify_release(candidate)
        if 'model_before' in plan:
            try: prove_model(plan,'model_before')
            except (RuntimeError, ValueError, OSError):
                return 1,{'status':'failed','changed':False,'detail':'Incumbent model not independently verified.'}
        atomic(ledger,{"phase":"started","previous":active})
        if active and listening(plan["port"]):
            prove(plan,slot,active,verify_release(previous))
            command(slot,active,"freeze","held")
            command(slot,active,"stop","stopped")
            wait(lambda:not listening(plan["port"]),5)
        try:
            new=launch(plan,slot,candidate)
            try: prove_model(plan,'model_after')
            except (RuntimeError, ValueError, OSError):
                command(slot,new,'stop','stopped')
                wait(lambda:not listening(plan['port']),5)
                raise NotStarted('Candidate model proof failed before admission.') from None
        except NotStarted:
            if not previous:raise
            restored=launch(plan,slot,previous)
            prove_model(plan,'model_before')
            command(slot,restored,"resume","ready")
            prove(plan,slot,restored,verify_release(previous))
            atomic(pointer,restored);atomic(ledger,{"phase":"restored","active":restored})
            return 1,{"status":"failed","changed":False,"detail":"Candidate failed before admission; previous release restored and verified."}
        command(slot,new,"resume","ready")
        prove(plan,slot,new,verify_release(candidate))
        prove_model(plan,'model_after')
        atomic(pointer,new);atomic(ledger,{"phase":"verified","active":new})
        return 0,{"status":"succeeded","verified":True,"detail":"PsykChat generation activated and verified.","evidence":{**new,**plan.get("model_after",{})}}

def reconcile_held_first_activation(manifest, generation):
    """Adopt a proved late owner without relaunch or blind replay."""
    if not TOKEN.fullmatch(generation):
        raise ValueError("Invalid generation")
    plan=read(manifest)
    slot=plan_schema(plan)
    validate_model_guard(plan)
    acl(slot)
    old,candidate=plan["previous"],plan["candidate"]
    if not old:
        raise ValueError("Missing reviewed rollback")
    verify_release(old)
    hashes=verify_release(candidate)
    pointer=slot/"active.json"
    ledger=slot/("transition-"+digest(manifest)+".json")
    with exclusive(slot) as locked:
        if not locked:
            return 75,{"status":"blocked","changed":False,"detail":"Maintenance lock held"}
        if pointer.exists() or read(ledger)!={"phase":"started","previous":None}:
            raise ValueError("Expected interrupted first activation with no active pointer")
        control=safe_path(slot/generation,slot)
        owner_manifest=control/"manifest.json"
        expected={"generation":generation,"port":plan["port"],"host":plan["host"],"dist":candidate["dist"],
                  "db":plan["db"],"dependencies":candidate["deps"],"paused":True,
                  "index_sha256":hashes[0],"asset_sha256":hashes[1]}
        if read(owner_manifest)!=expected or (control/"command.json").exists():
            raise ValueError("Owner manifest or command history differs")
        s=read(control/"status.json")
        pid=s["pid"]
        if type(pid) is not int or pid<=0 or s["phase"]!="held" or s["sequence"]!=0 or s["id"] is not None:
            raise ValueError("Owner is not an untouched held generation")
        argv=[candidate["node"]]
        if not plan["fixture"]:
            argv.append("--env-file="+str(Path(plan["env_file"]).resolve(strict=True)))
        argv += [str(Path(candidate["project"])/"scripts/local-runtime-owner.mjs"),str(owner_manifest)]
        def identity():
            return json.loads(ps(
                f"$p=Get-CimInstance Win32_Process -Filter 'ProcessId={pid}';"
                "if(!$p){throw 'No owner process'};"
                "@{cmd=$p.CommandLine;created=$p.CreationDate.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress"))
        observed=identity()
        if not observed.get("cmd") or observed["cmd"].casefold()!=subprocess.list2cmdline(argv).casefold():
            raise ValueError("OS process command line does not match the reviewed owner")
        active={"generation":generation,"pid":pid,"release_id":candidate["id"]}
        prove(plan,slot,active,hashes)
        if identity()!=observed or receipt(slot,active)[1]!=s or (control/"command.json").exists():
            raise RuntimeError("Owner changed before reconciliation")
        atomic(ledger,{"phase":"recovering","active":active,"process_created":observed["created"]})
        command(slot,active,"resume","ready")
        prove(plan,slot,active,verify_release(candidate))
        if identity()!=observed:
            raise RuntimeError("Owner changed during reconciliation")
        atomic(pointer,active)
        atomic(ledger,{"phase":"verified","active":active})
        return 0,{"status":"succeeded","verified":True,"detail":"Late held generation adopted without relaunch.","evidence":active}



def require_reviewed_weekly_intent(root, key, intent):
    ledger = (root/"weekly.sqlite").resolve(strict=True)
    if ledger.parent!=root.resolve(strict=True):
        raise ValueError("Weekly ledger escaped its owned profile")
    acl(root)
    with closing(sqlite3.connect(ledger.as_uri()+"?mode=ro",uri=True,timeout=4)) as db:
        row=db.execute("SELECT i.intent_json FROM weekly_intent AS i JOIN weekly_run AS r "
                       "ON i.week=r.week WHERE i.id=? AND r.outcome IS NULL",(key,)).fetchone()
    if not row or json.loads(row[0])!=intent:
        raise ValueError("No admitted benchmark intent in the weekly ledger")


def configured_maintenance_entry():
    value = os.environ.get("PSYKCHAT_SAFE_MAINTENANCE_ENTRY", "").strip()
    entry = Path(value) if value else None
    if entry is None or not entry.is_absolute() or entry.name.lower() != "maintenance.py":
        raise ValueError("Configure an absolute PSYKCHAT_SAFE_MAINTENANCE_ENTRY")
    resolved = entry.resolve(strict=True)
    if not resolved.is_file() or resolved.name.lower() != "maintenance.py":
        raise ValueError("Invalid PSYKCHAT_SAFE_MAINTENANCE_ENTRY")
    return resolved


def stage_weekly(intent_path):
    """Stage an exact single-policy release, then hand it to the existing queue."""
    queue=configured_maintenance_entry()
    intent=read(intent_path)
    slot=(Path(os.environ["LOCALAPPDATA"])/"PsykChat"/"maintenance").resolve(strict=True)
    acl(slot)
    expected,desired=intent["expected"],intent["desired"]
    key=intent["idempotencyKey"]
    if intent["action"]!="request-safe-maintenance" or not isinstance(key,str) or not HEX.fullmatch(key):
        raise ValueError("Invalid weekly model intent")
    require_reviewed_weekly_intent(slot.parent/"model-ranking",key,intent)
    model_before={"model":expected["model"],"providers":[expected["endpointTag"]]}
    model_after={"model":desired["model"],"providers":[desired["endpointTag"]]}
    validate_model_guard({"previous": True, "expected_generation":expected["generation"],
                          "model_before":model_before,"model_after":model_after})
    previous_id=expected["releaseId"]
    if not isinstance(previous_id,str) or not TOKEN.fullmatch(previous_id) or model_before==model_after:
        raise ValueError("Invalid or unchanged weekly model transition")
    prices=intent["reviewedPrices"]
    if type(prices.get("prompt")) is not int or type(prices.get("completion")) is not int or not (
            0<prices["prompt"]<=1600 and 0<prices["completion"]<=8000):
        raise ValueError("Invalid reviewed weekly token price caps")
    pointer=slot/"active.json"
    active=read(pointer)
    if active.get("release_id")!=previous_id or active.get("generation")!=expected["generation"]:
        raise ValueError("Active release moved after the weekly benchmark")
    def matches(path):
        try:
            value=read(path)
            return value if value.get("fixture") is False and value.get("candidate",{}).get("id")==previous_id else None
        except (ValueError,OSError,AttributeError):return None
    baselines=[v for p in slot.glob("*.json") if (v:=matches(p))]
    if len(baselines)!=1:
        raise ValueError("Expected exactly one active reviewed release manifest")
    baseline=baselines[0]
    if slot!=plan_schema(baseline):raise ValueError("Unexpected weekly slot")
    previous=baseline["candidate"]
    prove(baseline,slot,active,verify_release(previous))
    prove_model({**baseline,"model_before":model_before},"model_before")

    releases=slot/"weekly-releases"
    releases.mkdir(exist_ok=True)
    if releases.resolve().parent!=slot:raise ValueError("Weekly release escaped slot")
    stage=releases/key
    stage.mkdir(exist_ok=False)
    previous_root=Path(previous["project"]).resolve(strict=True)
    for rel in ("server","scripts"):
        shutil.copytree(previous_root/rel,stage/rel,ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    (stage/"src").mkdir()
    shutil.copy2(previous_root/"src"/"config.ts",stage/"src"/"config.ts")
    for name in ("package-lock.json","package.json"):shutil.copy2(previous_root/name,stage/name)
    model_policy=stage/"server"/"modelPolicy.mjs"
    text=model_policy.read_text(encoding="utf-8")
    definition=re.compile(r"^export const ACTIVE_TEXT_MODEL = Object\.freeze\(\{\n[\s\S]*?^\}\)",re.MULTILINE)
    body=("\n  id: "+json.dumps(desired["model"])+",\n  providers: Object.freeze("+json.dumps([desired["endpointTag"]])+"),"
          "\n  maxPrice: Object.freeze("+json.dumps({k:v/1000 for k,v in prices.items()})+"),\n  maxTokens: 1200,\n")
    modified,n=definition.subn(lambda _:"export const ACTIVE_TEXT_MODEL = Object.freeze({"+body+"})",text)
    if n!=1 or modified==text:raise ValueError("Active model policy template changed")
    model_policy.write_text(modified,encoding="utf-8")
    candidate={**previous,"id":secrets.token_hex(16),"project":str(stage)}
    candidate["hashes"]=release_snapshot(candidate)
    model_key="server/modelPolicy.mjs"
    if ({k:v for k,v in candidate["hashes"].items() if k!=model_key} !=
            {k:v for k,v in previous["hashes"].items() if k!=model_key}):
        raise ValueError("Weekly staging changed bytes outside the reviewed text model policy")
    manifest=slot/("weekly-model-"+key+".json")
    request=slot/("weekly-request-"+key+".json")
    plan={**baseline,"previous":previous,"candidate":candidate,"expected_generation":expected["generation"],
          "model_before":model_before,"model_after":model_after}
    atomic(manifest,plan)
    adapter=Path(__file__).resolve(strict=True)
    # Any project files outside release_snapshot that are used by the runtime
    # stay immutable in the submission, including the auditor's Python scripts.
    additional=sorted(str(p) for p in (stage/"server").glob("*.py"))
    atomic(request,{"project":str(Path(baseline["env_file"]).resolve(strict=True).parent),"adapter":str(adapter),"args":[str(manifest)],
                    "inputs":[str(manifest),str(model_policy),*additional],
                    "title":"PsykChat: troca semanal para "+desired["model"],
                    "reason":"O concorrente venceu o benchmark sintético pareado e passou os limites de custo, latência e qualidade.",
                    "resume":"Verificar nova geração e rota /api/model. Se não forem comprovadas, preservar ou restaurar o release anterior."})
    result=subprocess.run([sys.executable,"-B",str(queue),"enqueue",str(request)],timeout=30,
                          capture_output=True,encoding="utf-8",creationflags=NO_WINDOW)
    if result.returncode!=0:raise RuntimeError("Safe Maintenance queue did not return a verified receipt")
    rid=json.loads(result.stdout)["id"]
    authority=subprocess.run([sys.executable,"-B",str(queue),"status",rid],timeout=20,
                             capture_output=True,encoding="utf-8",creationflags=NO_WINDOW)
    if authority.returncode!=0 or not any(r.get("id")==rid for r in json.loads(authority.stdout)):
        raise RuntimeError("Safe Maintenance receipt could not be read back")
    if not TOKEN.fullmatch(rid):raise ValueError("Unrecognized queue receipt")
    return 0,{"intentId":key,"requestId":rid}

if __name__=="__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        if len(sys.argv)==4 and sys.argv[1]=="reconcile-held-first":
            code,result=reconcile_held_first_activation(Path(sys.argv[2]).resolve(strict=True),sys.argv[3])
        elif len(sys.argv)==3 and sys.argv[1]=="stage-weekly":
            code,result=stage_weekly(Path(sys.argv[2]).resolve(strict=True))
        elif len(sys.argv)==2:
            code,result=deploy(Path(sys.argv[1]).resolve(strict=True))
        else:
            raise ValueError("Expected a manifest or a held-first recovery")
    except Exception as exc:
        code,result=2,{"status":"uncertain","detail":str(exc)}
    print(json.dumps(result,ensure_ascii=True))
    sys.exit(code)
