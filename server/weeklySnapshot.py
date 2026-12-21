"""One-shot private weekly snapshot. The on-demand endpoint is unchanged."""
import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess

ROOT = Path(__file__).resolve().parents[1]
MIN_REFRESH = timedelta(hours=1)
FRESH_FOR = timedelta(hours=6)
MAX_BYTES = 131072
GOOD = {
    "focus": frozenset(("observed", "no_observed_activity")),
    "work_timer": frozenset(("observed", "no_confirmed_intervals")),
    "pyxis": frozenset(("observed",)),
}


def validate_report(report, window=None):
    if not isinstance(report, dict) or report.get("version") != 1:
        raise ValueError("Unknown report schema")
    actual = report["window"]
    end = datetime.fromisoformat(actual["to_exclusive"])
    start = datetime.fromisoformat(actual["from_inclusive"])
    if (actual["zone"] != "America/Recife" or start.utcoffset() != timedelta(hours=-3)
            or end.utcoffset() != timedelta(hours=-3)
            or start.time() != datetime.min.time() or end.time() != datetime.min.time()
            or end - start != timedelta(days=7) or window is not None and actual != window):
        raise ValueError("Invalid report window")
    sources = report["sources"]
    if sources.keys() != GOOD.keys():
        raise ValueError("Unexpected audit origins")
    for key, allowed in GOOD.items():
        if not isinstance(sources[key], dict) or sources[key].get("status") not in allowed | {"partial", "unavailable"}:
            raise ValueError("Unexpected source status")
    return all(sources[key]["status"] in allowed for key, allowed in GOOD.items())


def read_snapshot(path):
    try:
        with path.open("rb") as handle:
            encoded = handle.read(MAX_BYTES + 1)
    except FileNotFoundError:
        return None
    if len(encoded) > MAX_BYTES:
        raise ValueError("Snapshot exceeds limit")
    state = json.loads(encoded)
    if state.get("schema") != 1:
        raise ValueError("Unknown snapshot schema")
    for key in ("latest", "last_complete"):
        row = state[key]
        if row is None:
            if key == "latest":
                raise ValueError("Missing latest report")
            continue
        if datetime.fromisoformat(row["checked_at"]).utcoffset() != timedelta(0):
            raise ValueError("Invalid report observation time")
        good = validate_report(row["report"])
        if key == "last_complete" and not good:
            raise ValueError("Complete report has incomplete origins")
    return state


def write_snapshot(path, state):
    encoded = json.dumps(state, allow_nan=False, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_BYTES:
        raise ValueError("Snapshot exceeds limit")
    tmp = path.with_name(path.name + "." + secrets.token_hex(8))
    try:
        with tmp.open("xb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def refresh(path, window, now, collect):
    if now.utcoffset() != timedelta(0):
        raise ValueError("Use a UTC clock")
    previous = read_snapshot(path)
    if previous is not None:
        latest = previous["latest"]
        elapsed = now - datetime.fromisoformat(latest["checked_at"])
        if elapsed < timedelta(0):
            raise ValueError("Snapshot clock moved backwards")
        if elapsed < MIN_REFRESH and latest["report"]["window"] == window:
            return "reused"
    report = collect()
    complete = validate_report(report, window)
    latest = {"checked_at": now.isoformat(), "report": report}
    last = latest if complete else previous["last_complete"] if previous else None
    write_snapshot(path, {"schema": 1, "latest": latest, "last_complete": last})
    return "complete" if complete else "partial"


def freshness(state, now, window):
    if state is None:
        return "missing"
    latest = state["latest"]
    elapsed = now - datetime.fromisoformat(latest["checked_at"])
    if latest["report"]["window"] != window or not timedelta(0) <= elapsed < FRESH_FOR:
        return "stale"
    return "fresh" if validate_report(latest["report"]) else "partial"


def for_chat(path, now, window, collect):
    """Return one observation, never merge a prior source into a new report."""
    state = None
    if path is not None:
        try:
            state = read_snapshot(path)
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            pass
    if freshness(state, now, window) == "fresh":
        row = state["latest"]
        return {**row["report"], "observation": {"mode": "scheduled", "checked_at": row["checked_at"]}}
    last = state["last_complete"] if state else None
    # A backdated clock may not misrepresent a future observation as a previous one.
    if last and datetime.fromisoformat(last["checked_at"]) > now:
        last = None
    try:
        report = collect()
        validate_report(report, window)
    except Exception:
        if last is None:
            raise
        report = None
    if last and (report is None or all(s["status"] == "unavailable" for s in report["sources"].values())):
        return {**last["report"], "observation": {"mode": "previous", "checked_at": last["checked_at"]}}
    return {**report, "observation": {"mode": "live", "checked_at": now.isoformat()}}


def private_snapshot(local):
    expected = local / "PsykChat" / "weekly-audit"
    folder = expected.resolve(strict=True)
    if folder != expected:
        raise ValueError("Report folder must not redirect")
    maintenance = runpy.run_path(str(ROOT / "scripts" / "safe-maintenance-local-runtime.py"))
    maintenance["acl"](folder)
    path = folder / "snapshot.json"
    if path.is_symlink() or path.is_junction():
        raise ValueError("Snapshot may not be a link")
    return path, maintenance


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--status", action="store_true", help="Read snapshot status without accessing sources")
    modes.add_argument("--for-chat", action="store_true", help="Use a fresh snapshot, or read sources without writing")
    args = parser.parse_args()
    local = Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    try:
        path, maintenance = private_snapshot(local)
    except (OSError, ValueError, subprocess.SubprocessError):
        if not args.for_chat:
            raise
        path = None
    evidence = runpy.run_path(str(ROOT / "server" / "weeklyEvidence.py"))
    now = datetime.now(timezone.utc)
    end_date = now.astimezone(evidence["RECIFE"]).date()
    start, end = evidence["day_range"](end_date)
    window = {"from_inclusive": start.isoformat(), "to_exclusive": end.isoformat(), "zone": "America/Recife"}

    def collect():
        return evidence["collect"](end_date, local)

    if args.for_chat:
        print(json.dumps(for_chat(path, now, window, collect), allow_nan=False))
    elif args.status:
        print(json.dumps({"freshness": freshness(read_snapshot(path), now, window)}))
    else:
        with maintenance["exclusive"](path.parent) as held:
            if not held:
                raise RuntimeError("Snapshot already refreshing")
            print(json.dumps({"outcome": refresh(path, window, now, collect)}))


if __name__ == "__main__":
    main()
