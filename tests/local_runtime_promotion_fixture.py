"""Safe Maintenance queue + PsykChat adapter verification, no production writes."""
import _winapi
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from contextlib import contextmanager

ROOT=Path(__file__).resolve().parent.parent
A=ROOT/"scripts/safe-maintenance-local-runtime.py"
spec=importlib.util.spec_from_file_location("maintenance_adapter",A)
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

def run(argv,env=None,expected=0):
    result=subprocess.run([str(v) for v in argv],cwd=ROOT,env=env,
                          capture_output=True,encoding="utf-8",timeout=85)
    if result.returncode!=expected: raise RuntimeError(f"Expected {expected}, got {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result.stdout

@contextmanager
def promotion_slot(profile):
    """Delete a disposable slot only after the fixture and its cleanup passed."""
    slot=Path(tempfile.mkdtemp(prefix="PsykChat-promotion-fixture-",dir=profile))
    try:
        yield slot
    except BaseException:
        # The adapter can return before writing active.json. Do not erase the
        # private manifest/status needed to reconcile a late or uncertain owner.
        print(f"Promotion fixture slot retained after failure: {slot}",file=sys.stderr)
        raise
    else:
        shutil.rmtree(slot)


@contextmanager
def fixture_process_handle(pid, *, already_stopped=False):
    """Pin a Windows process object, without granting any terminate permission."""
    try:
        handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
    except OSError as error:
        # ERROR_INVALID_PARAMETER means that the numeric PID no longer exists.
        # Only a stopped receipt allows absence to count as exit evidence.
        if already_stopped and error.winerror == 87:
            yield None
            return
        raise
    try:
        yield handle
    finally:
        _winapi.CloseHandle(handle)


def stop_verified_fixture_owner(slot, port, current):
    """Keep fixture controls until both the owned process and listener are gone."""
    if port == 18863:
        raise RuntimeError("Fixture listener ownership could not be verified")
    listening = m.listening(port)
    if current is None:
        # A launch can be in flight before it binds or writes active.json.
        if listening or any(p.is_dir() and len(p.name)==32 and
                            all(c in "0123456789abcdef" for c in p.name)
                            for p in slot.iterdir()):
            raise RuntimeError("Fixture has no verified owner receipt")
        return
    _,state=m.receipt(slot,current)
    if state["port"]!=port or state["host"]!="psikchat-fixture.localhost":
        raise RuntimeError("Fixture owner receipt does not match its endpoint")
    already_stopped = state["phase"]=="stopped" and not listening
    if not already_stopped and not listening:
        raise RuntimeError("Fixture listener ownership could not be verified")
    pid = current["pid"]
    if type(pid) is not int or pid <= 0:
        raise RuntimeError("Fixture process identity is invalid")
    with fixture_process_handle(pid, already_stopped=already_stopped) as handle:
        if not already_stopped:
            # Check listener identity while holding the process object, before any command.
            if m.port_pid(port)!=current["pid"] or _winapi.WaitForSingleObject(handle,0)!=_winapi.WAIT_TIMEOUT:
                raise RuntimeError("Fixture listener ownership could not be verified")
            if state["phase"]=="ready":
                m.command(slot,current,"freeze","held")
            elif state["phase"]!="held":
                raise RuntimeError("Fixture owner is not ready or held; retain its receipt")
            m.command(slot,current,"stop","stopped")
        if handle is not None and _winapi.WaitForSingleObject(handle,6000)!=_winapi.WAIT_OBJECT_0:
            raise TimeoutError("Fixture process exit not verified; retain its receipt")
        m.wait(lambda:not m.listening(port),6)


def main():
    node,dist,deps,queue,*(previous_paths)=(Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    if len(previous_paths) not in (0,2):
        raise ValueError("Pass both previous project and previous dist, or neither")
    previous_root,previous_dist=previous_paths or (ROOT,dist)
    python=sys.executable
    with promotion_slot(os.environ["LOCALAPPDATA"]) as slot:
        db=slot/"fixture.sqlite"
        sid=m.ps("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value")
        run(["icacls.exe",slot,"/grant:r","*"+sid+":(OI)(CI)F"])
        run(["icacls.exe",slot,"/inheritance:r"])
        run(["icacls.exe",slot,"/setowner","*"+sid])
        m.acl(slot)
        seed=("import {createRuntimeDatabase} from './server/runtimeDatabase.mjs';"
              "const d=createRuntimeDatabase({dbPath:process.argv[1],llmClient:{}});"
              "await d.initialize(); await d.createChat('Original synthetic fixture');d.close()")
        run([node,"--input-type=module","-e",seed,db])
        env={**os.environ,"PYTHONUTF8":"1","SAFE_MAINTENANCE_STATE":str(slot/"queue"),
             "SAFE_MAINTENANCE_TEST_NOTIFIER":str(slot/"fixture-notices.jsonl")}
        env.pop("SAFE_MAINTENANCE_TEST_PCODEX",None)
        def release(root=ROOT,assets=dist,dependencies=deps):
            value={"id":secrets.token_hex(16),"project":str(root),"dist":str(assets),"deps":str(dependencies),"node":str(node)}
            value["hashes"]=m.release_snapshot(value)
            return value
        baseline=release(previous_root,previous_dist)
        with socket.socket() as legacy:
            legacy.bind(("127.0.0.1",0));legacy.listen()
            port=legacy.getsockname()[1];assert port!=18863
            base={"slot":str(slot),"fixture":True,"host":"psikchat-fixture.localhost",
                  "port":port,"db":str(db),"candidate":baseline,"previous":None}
            p=slot/"initial.json";m.atomic(p,base)
            result=json.loads(run([python,A,p],expected=75))
            assert result["status"]=="blocked" and "Legacy" in result["detail"]
            assert m.listening(port)
        def direct(plan,name,expected):
            fn=slot/(name+".json");m.atomic(fn,plan)
            return json.loads(run([python,A,fn],expected=expected))
        def scheduled(plan,name,state):
            fn=slot/(name+".json");m.atomic(fn,plan)
            request=slot/(name+"-request.json")
            m.atomic(request,{"project":str(ROOT),"adapter":str(A),"args":[str(fn)],"inputs":[str(fn)],
                              "title":"Fixture lifecycle","reason":"Disposable instance; no official port.",
                              "resume":"Inspect fixture receipt; do not act on official listener."})
            rid=json.loads(run([python,queue,"enqueue",request],env))["id"]
            run([python,queue,"run"],env)
            row,=json.loads(run([python,queue,"status",rid],env))
            assert row["state"]==state,(row["state"],row["detail"])
            return rid
        try:
            with m.exclusive(slot) as held:
                assert held
                assert "holds" in direct(base,"parallel",75)["detail"]
            # A broad writer ACL is rejected before lock, even with the same input slot.
            run(["icacls.exe",slot,"/grant","*S-1-1-0:(W)"])
            try: assert "ACL" in direct(base,"unsafe-acl",1)["detail"]
            finally: run(["icacls.exe",slot,"/remove:g","*S-1-1-0"])
            ids=[scheduled(base,"activate-a","succeeded")]
            state_a=m.read(slot/"active.json")
            replay=direct(base,"dedupe",0)
            assert "no replay" in replay["detail"] and m.read(slot/"active.json")==state_a

            drift=release();drift["hashes"]["frontend/index.html"]="0"*64
            assert "pins" in direct({**base,"candidate":drift,"previous":baseline},"pin-drift",1)["detail"]
            assert m.read(slot/"active.json")==state_a

            # Pin a real installed entry but omit its sibling imports in a disposable dependency folder
            # to induce a deterministic child startup failure after A drained. The old release must return.
            broken_deps=slot/"broken-deps"
            broken_entry=broken_deps/"vite/dist/node/index.js";broken_entry.parent.mkdir(parents=True)
            broken_entry.write_bytes((deps/"vite/dist/node/index.js").read_bytes())
            broken=release(dependencies=broken_deps)
            ids.append(scheduled({**base,"candidate":broken,"previous":baseline},"restore-a","failed"))
            restored=m.read(slot/"active.json")
            assert restored["release_id"]==baseline["id"] and restored["pid"]!=state_a["pid"]
            assert m.port_pid(port)==restored["pid"]
            assert any(x["title"]=="Original synthetic fixture" for x in json.loads(m.get(base["host"],port,"/api/state"))["chats"])

            candidate=release()
            ids.append(scheduled({**base,"candidate":candidate,"previous":baseline},"activate-b","succeeded"))
            state_b=m.read(slot/"active.json")
            assert state_b["release_id"]==candidate["id"] and state_b["pid"]!=restored["pid"]
            assert m.port_pid(port)==state_b["pid"]
            completed_ledger=slot/("transition-"+m.digest(slot/"activate-a.json")+".json")
            assert m.read(completed_ledger)["phase"]=="verified"
            stale=direct(base,"stale-plan",1)
            assert stale["status"]=="failed" and stale["changed"] is False and "rollback" in stale["detail"]
            assert m.read(slot/"active.json")==state_b and m.port_pid(port)==state_b["pid"]

            pending={**base,"candidate":release()}
            pending_manifest=slot/"pending.json";m.atomic(pending_manifest,pending)
            pending_ledger=slot/("transition-"+m.digest(pending_manifest)+".json")
            pending_receipt={"phase":"started","previous":state_a}
            m.atomic(pending_ledger,pending_receipt)
            unresolved=json.loads(run([python,A,pending_manifest],expected=2))
            assert unresolved["status"]=="uncertain" and "already started" in unresolved["detail"]
            assert m.read(pending_ledger)==pending_receipt
            assert m.read(slot/"active.json")==state_b and m.port_pid(port)==state_b["pid"]
            # Launch a real child but inject a timeout before reading its first owner receipt.
            # Only a fresh private slot and a disposable port/database are used here.
            late=slot/"late";late.mkdir()
            late_db=late/"fixture.sqlite"
            run([node,"--input-type=module","-e",seed,late_db])
            with socket.socket() as sock:
                sock.bind(("127.0.0.1",0)); late_port=sock.getsockname()[1]
            plan={**base,"slot":str(late),"db":str(late_db),"port":late_port,"previous":baseline,"candidate":release()}
            lf=late/"plan.json";m.atomic(lf,plan)
            late_ledger=late/("transition-"+m.digest(lf)+".json")
            original_wait=m.wait
            launched=None
            def timeout(*_):
                raise TimeoutError("injected readiness timeout")
            try:
                m.wait=timeout
                try:
                    m.deploy(lf)
                except TimeoutError as e:
                    assert str(e)=="injected readiness timeout"
                else:
                    raise AssertionError("Expected injected timeout")
                finally:
                    m.wait=original_wait
                control,=list(p for p in late.iterdir() if p.is_dir())
                def wait_held():
                    raw=m.read(control/"status.json")
                    return raw if raw["phase"]=="held" else None
                held=m.wait(wait_held,25)
                launched={"generation":control.name,"pid":held["pid"]}
                assert m.read(late_ledger)=={"phase":"started","previous":None}
                assert not (late/"active.json").exists()
                # Reject a wrong generation without changing the held process or ledger.
                assert not (control/"command.json").exists()
                rejected=json.loads(run([python,A,"reconcile-held-first",lf,secrets.token_hex(16)],expected=2))
                assert rejected["status"]=="uncertain" and not (control/"command.json").exists()
                adopted=json.loads(run([python,A,"reconcile-held-first",lf,control.name]))
                assert adopted["evidence"]["pid"]==held["pid"]==m.port_pid(late_port)
                assert m.read(late_ledger)["phase"]=="verified"
                assert m.read(control/"status.json")["sequence"]==1
                assert len(json.loads(m.get(base["host"],late_port,"/api/state"))["chats"])==1
                json.loads(run([python,A,"reconcile-held-first",lf,control.name],expected=2))
                assert m.read(control/"status.json")["sequence"]==1
            finally:
                m.wait=original_wait
                stop_verified_fixture_owner(late,late_port,launched)
            proof={"passed":True,"late_owner_adopted_once":True,"fixture_queue_receipts":ids,"legacy_blocked":True,"unsafe_acl_blocked":True,
                   "parallel_owner_blocked":True,"pin_drift_blocked":True,"replay_unchanged":True,
                   "known_failure_restored":True,"terminal_stale_rejected":True,
                   "started_stale_stays_uncertain":True,"three_verified_owners":True,
                   "official_port_touched":False}
        finally:
            pointer=slot/"active.json"
            active=m.read(pointer) if pointer.exists() else None
            stop_verified_fixture_owner(slot,port,active)
    print(json.dumps(proof))

if __name__=="__main__":main()
