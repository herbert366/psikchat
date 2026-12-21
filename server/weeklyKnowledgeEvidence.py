"""Short weekly context, prepared locally. No inference or writes."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from http.client import HTTPException
from runpy import run_path
import json
import os
import sys

HERE = Path(__file__).resolve().parent

def read_window(start, end):
    a, b = datetime.fromisoformat(start), datetime.fromisoformat(end)
    if a.utcoffset() != timedelta(hours=-3) or b.utcoffset() != timedelta(hours=-3) or b-a != timedelta(days=7):
        raise ValueError("weekly_context_window")
    return a, b

def configured_vault_root():
    value = os.environ.get("PSYKCHAT_VAULT_ROOT", "").strip()
    path = Path(value) if value else None
    return path if path is not None and path.is_absolute() else None


def collect_knowledge(a, b, *, vault_root=None):
    def vault():
        try:
            selected = vault_root if vault_root is not None else configured_vault_root()
            if selected is None:
                return {"status":"unavailable"}
            collector = run_path(str(HERE/"weeklyVaultEvidence.py"))["collect_vault_evidence"]
            return collector(selected, a, b, include_titles=True, max_items=12)
        except (OSError,ValueError,TypeError,KeyError):
            return {"status":"unavailable"}
    def pyxis():
        try:
            pyxis_reader = run_path(str(HERE/"weeklyEvidence.py"))["read_pyxis_state"]
            fn = run_path(str(HERE/"weeklyPyxisKnowledge.py"))["pyxis_knowledge_from_state"]
            values = {}
            for field in ("events","goals","tasks"):
                try:
                    value = pyxis_reader(field)
                    if isinstance(value,dict) and type(value.get("version")) is int and value["version"]>0 and isinstance(value.get("value"),list):
                        values[field] = value["value"]
                except (OSError,ValueError,TypeError,KeyError,HTTPException):
                    pass
            return fn(values,a,b)
        except (OSError,ValueError,TypeError,KeyError):
            return {"status":"unavailable"}
    with ThreadPoolExecutor(max_workers=2,thread_name_prefix="weekly-metadata") as threads:
        v,p=threads.submit(vault),threads.submit(pyxis)
        return {"vault":v.result(),"pyxis":p.result()}

if __name__=="__main__":
    a,b=read_window(*sys.argv[1:])
    print(json.dumps(collect_knowledge(a,b),allow_nan=False))
