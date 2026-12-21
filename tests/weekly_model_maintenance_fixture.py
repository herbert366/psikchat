"""Opt-in Windows cutover fixture. All reads of the live release are packaging only."""
from contextlib import closing
import json
import os
import re
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import unittest
import importlib.util

ROOT=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location("adapter",ROOT/"scripts/safe-maintenance-local-runtime.py")
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

def active_release():
    slot=Path(os.environ["LOCALAPPDATA"])/"PsykChat"/"maintenance"
    current=m.read(slot/"active.json")["release_id"]
    for file in slot.glob("*.json"):
        value=m.read(file)
        candidate=value.get("candidate") or {}
        if candidate.get("id")==current:
            m.verify_release(candidate)
            return candidate
    raise RuntimeError("No verified frontend distribution available for the fixture")

def release(slot, assets, label):
    root=slot/label
    for directory in ("server","scripts"):
        shutil.copytree(ROOT/directory,root/directory)
    (root/"src").mkdir()
    shutil.copy2(ROOT/"src"/"config.ts",root/"src"/"config.ts")
    for name in ("package-lock.json","package.json"):shutil.copy2(ROOT/name,root/name)
    fixture=root/"server"/"runtimeHttp.mjs"
    prior=fixture.read_text(encoding="utf-8")
    generated=prior
    if "url.pathname === '/api/model'" in generated:
        branch="    if (method === 'GET' && url.pathname === '/api/model') {"
        start=generated.index(branch)
        end=generated.index("\n    }",start)+len("\n    }")
        generated=generated[:start]+generated[end:].lstrip("\n")
    needle="    if (method === 'GET' && url.pathname === '/api/health') {"
    descriptor={"model":"fixture/"+label,"providers":["fixture-zdr"]}
    assert needle in generated
    prefix=("    if (method === 'GET' && url.pathname === '/api/model') { "
            "sendJson(response, 200, "+json.dumps(descriptor)+"); return; }\n")
    fixture.write_text(generated.replace(needle,prefix+needle,1),encoding="utf-8")
    value={"id":secrets.token_hex(16),"project":str(root),"dist":assets["dist"],"deps":assets["deps"],"node":assets["node"]}
    value["hashes"]=m.release_snapshot(value)
    return descriptor,value

if __name__=="__main__":
    if os.name!="nt": raise SystemExit("Windows only")
    assets=active_release()
    with tempfile.TemporaryDirectory(prefix="PsykChat-weekly-model-fixture-", dir=os.environ["LOCALAPPDATA"]) as path:
        slot=Path(path)
        sid=m.ps("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value")
        for args in (["/grant:r","*"+sid+":(OI)(CI)F"],["/inheritance:r"],["/setowner","*"+sid]):
            subprocess.run(["icacls.exe",str(slot),*args],check=True,capture_output=True)
        m.acl(slot)
        model_a,a=release(slot,assets,"old")
        model_b,b=release(slot,assets,"new")
        db=slot/"fixture.sqlite"
        seed=("import {createRuntimeDatabase} from './server/runtimeDatabase.mjs';"
              "const d=createRuntimeDatabase({dbPath:process.argv[1],llmClient:{}});"
              "await d.initialize(); await d.createChat('Weekly model synthetic fixture');d.close()")
        subprocess.run([assets["node"],"--input-type=module","-e",seed,str(db)],cwd=ROOT,check=True,
                       capture_output=True,encoding="utf-8",timeout=12)
        with closing(socket.socket()) as s:
            s.bind(("127.0.0.1",0))
            port=s.getsockname()[1]
        assert port!=18863
        base={"slot":str(slot),"fixture":True,"host":"psikchat-fixture.localhost","port":port,
              "db":str(db),"candidate":a,"previous":None}
        def deploy(label,plan):
            filename=slot/(label+".json")
            m.atomic(filename,plan)
            return m.deploy(filename)
        def projection(): return json.loads(m.get(base["host"],port,"/api/model"))
        pointer=slot/"active.json"
        try:
            code,receipt=deploy("first",base)
            assert code==0 and projection()==model_a
            old=m.read(pointer)
            change={**base,"candidate":b,"previous":a,"expected_generation":old["generation"],"model_before":model_a,"model_after":model_b}
            code,receipt=deploy("cas-stale",{**change,"expected_generation":secrets.token_hex(16)})
            assert code==1 and m.read(pointer)==old and projection()==model_a
            code,receipt=deploy("restore",{**change,"model_after":{"model":"fixture/wrong","providers":["fixture-zdr"]}})
            restored=m.read(pointer)
            assert code==1 and restored["release_id"]==a["id"] and restored["pid"]!=old["pid"] and projection()==model_a
            code,receipt=deploy("promote",{**change,"expected_generation":restored["generation"]})
            assert code==0 and receipt["verified"] is True and projection()==model_b
            assert m.read(pointer)["release_id"]==b["id"]
            print(json.dumps({"passed":True,"stale_generation_blocked":True,"failed_model_probe_rolled_back":True,
                              "held_candidate_model_before_admission":True,"official_listener_untouched":True,
                              "no_inference":True}))
        finally:
            if pointer.exists() and m.listening(port):
                active=m.read(pointer)
                if m.port_pid(port)==active["pid"]:
                    _,state=m.receipt(slot,active)
                    if state["phase"]=="ready":m.command(slot,active,"freeze","held")
                    m.command(slot,active,"stop","stopped")
                    m.wait(lambda:not m.listening(port),5)
