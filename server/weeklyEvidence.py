"""Local on-demand weekly evidence; no writes to any provider."""
import argparse
import base64
from datetime import date, datetime, time, timedelta, timezone
import gzip
from http.client import HTTPConnection, HTTPException
import io
import ipaddress
import json
import ntpath
import os
from pathlib import Path
import re
import runpy
import sys
from time import monotonic
from urllib.parse import urlsplit

RECIFE = timezone(timedelta(hours=-3), "America/Recife")
REPO = Path(__file__).resolve().parents[1]
FOCUS = REPO.parent / "focus-blocker" / "scripts"
KEYS = ("earn", "neutral", "spend")

def day_range(end):
    return (datetime.combine(end - timedelta(days=7), time.min, RECIFE),
            datetime.combine(end, time.min, RECIFE))

def parse_timestamp(value):
    t = datetime.fromisoformat(value)
    if t.tzinfo is None: raise ValueError("timezone_required")
    return t

def timer_evidence(payload, start, end):
    if type(payload.get("version")) is not int or payload["version"] != 1 or not isinstance(payload.get("intervals"), list):
        raise ValueError("timer_schema")
    intervals, omitted, invalid = [], 0, 0
    for row in payload["intervals"]:
        try:
            left = parse_timestamp(row["start"])
            if left >= end: continue
            status = row["status"]
            if status not in {"active", "interrupted", "closed"}: raise ValueError("invalid_status")
            if status != "closed":
                confirmed = parse_timestamp(row["lastConfirmed"])
                if confirmed < left: raise ValueError("invalid_checkpoint")
                if status == "active" or confirmed > start: omitted += 1
                continue
            right = parse_timestamp(row["end"])
            if right < left: raise ValueError("invalid_bounds")
            left, right = max(start,left), min(end,right)
            if left < right: intervals.append((left,right))
        except (ValueError, KeyError, TypeError, AttributeError):
            invalid += 1
    union = []
    for left,right in sorted(intervals):
        if union and left <= union[-1][1]:
            union[-1] = (union[-1][0], max(union[-1][1], right))
        else:
            union.append((left,right))
    return {
        "status": "partial" if omitted or invalid else "observed" if intervals else "no_confirmed_intervals",
        "closed_interval_count": len(intervals), "excluded_active_or_interrupted": omitted,
        "invalid_record_count": invalid,
        "confirmed_seconds": int(sum((b-a).total_seconds() for a,b in union)),
        "coverage": "confirmed closed intervals only; no record does not mean no work",
    }

FOCUS_PAGE_ROWS = 24576
FOCUS_MAX_PAGES = 16
# The Core transport can stop at its own row/byte limit. Extra reads may only
# use the existing pinned snapshot. Do not start another expensive range scan.
FOCUS_MAX_PACKED_OUTPUT = 25 * 1024 * 1024
SITE_PATTERN = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}")
APP_PATTERN = re.compile(r"[a-z0-9][a-z0-9_.+-]{0,59}\.exe", re.I)
CLASSIFIED_RULE_PATTERN = re.compile(r"(?:domain|activity|blacklist|channel|video):\S")


def focus_payload(response):
    if response.get("encoding") == "gzip-base64":
        packed = base64.b64decode(response["data"], validate=True)
        with gzip.GzipFile(fileobj=io.BytesIO(packed)) as stream:
            body = stream.read(FOCUS_MAX_PACKED_OUTPUT + 1)
        if len(body) > FOCUS_MAX_PACKED_OUTPUT:
            raise ValueError("focus_reply_too_large")
        return json.loads(body.decode("utf-8"))
    return response["value"]


def focus_totals(summary):
    values = summary["totals"]
    if any(type(values.get(k)) is not int or values[k] < 0 for k in KEYS):
        raise ValueError("focus_activity_totals")
    return {k: values[k] for k in KEYS}


def coarse_focus_subject(row):
    """Keep only a site hostname or executable name, never URL/title/profile."""
    url = row.get("url")
    if isinstance(url, str) and url.lower().startswith(("http://", "https://")):
        try:
            parts = urlsplit(url)
            host = parts.hostname.rstrip(".").lower() if parts.hostname else ""
        except ValueError:
            return "site", None
        # Do not return service addresses, embedded credentials, or local hostnames.
        if parts.username is not None or parts.password is not None or not SITE_PATTERN.fullmatch(host):
            return "site", None
        if host.rsplit(".", 1)[-1] in {"local", "localhost", "test", "invalid", "internal", "intranet",
                                      "lan", "home", "corp", "onion", "arpa", "example"}:
            return "site", None
        try:
            ipaddress.ip_address(host)
        except ValueError:
            return "site", host.removeprefix("www.")
        return "site", None
    raw = row.get("app")
    app = ntpath.basename(raw) if isinstance(raw, str) else ""
    return "app", app.lower() if APP_PATTERN.fullmatch(app) else None


def focus_attention_absent(status="unavailable", reason="source_unavailable"):
    return {"status": status, "reason": reason, "observed_ms": None,
            "classified_ms": None, "unclassified_ms": None, "signals": []}


def focus_attention(rows, totals, lower, upper):
    ordered = sorted(rows, key=lambda row: (row[0], row[1]))
    by_bucket = {}
    whole = dict.fromkeys(KEYS, 0)
    active = classified = unclassified = idle = unknown = 0
    last_end = lower
    for a, b, presence, economy, category, kind, subject in ordered:
        if a < last_end or a < lower or b <= a or b > upper:
            # Imported history or contradictory projections are not additive.
            return focus_attention_absent("partial", "overlapping_or_outside_intervals")
        last_end = b
        length = b - a
        whole[economy] += length
        if presence == "idle":
            idle += length
            continue
        if presence != "active":
            unknown += length
            continue
        active += length
        if category == "unclassified":
            unclassified += length
        else:
            classified += length
        if subject is None and category == "unclassified":
            kind = "unclassified"
        key = (kind, subject, category)
        by_bucket[key] = by_bucket.get(key, 0) + length
    if whole != totals:
        return focus_attention_absent("partial", "detail_summary_disagree")
    ranked = sorted(by_bucket.items(), key=lambda item: (-item[1], item[0][0], item[0][1] or "", item[0][2]))
    selected = ranked[:5]
    if unclassified and (unclassified >= 30 * 60 * 1000 or unclassified * 10 >= active) and \
            all(key[2] != "unclassified" for key, _ in selected):
        # An important unknown share should not vanish behind five named signals.
        # No displayed bucket already contains this group.
        selected = sorted(selected[:4] + [(("unclassified", None, "unclassified"), unclassified)],
                          key=lambda item: (-item[1], item[0][0], item[0][1] or "", item[0][2]))
    return {
        "status": "observed" if active else "no_observed_activity",
        "observed_ms": active, "classified_ms": classified, "unclassified_ms": unclassified,
        "excluded_idle_ms": idle, "excluded_unknown_presence_ms": unknown,
        "signals": [{"kind": kind, "subject": subject, "category": category, "duration_ms": duration}
                    for (kind, subject, category), duration in selected],
        "coverage": "confirmed active presence only; no Work Timer addition or productivity inference",
    }


def focus_budget_sample(projected, accounted, totals, lower, upper):
    incomplete = focus_attention_absent("partial", "detail_budget")
    sample = focus_attention(projected, accounted, lower, upper)
    if sample["status"] == "observed":
        # All sample signals are explicit lower bounds, not a weekly ranking.
        # Coverage is a fraction of this same Core history, never of wall time.
        incomplete["sample"] = {**sample, "status": "observed_sample",
                                "bounds": "lower_bound_not_weekly_ranking",
                                "history_rows_covered_ms": sum(accounted.values()),
                                "history_total_ms": sum(totals.values())}
    return incomplete


def focus_page_details(get_history, data, query, page, totals, cutoff):
    """Project one immutable read in memory; never return cursors, raw events, or labels."""
    lower, upper = query["from"], query["to"] + 1
    stamp, token = page.get("asOf"), page.get("snapshot")
    if type(stamp) is not int or stamp < upper:
        return focus_attention_absent("partial", "source_window_not_sealed")
    previous, projected = None, []
    accounted = dict.fromkeys(KEYS, 0)
    for index in range(FOCUS_MAX_PAGES):
        records = page.get("rows")
        if not isinstance(records, list) or len(records) > query["limit"] or "before" not in page:
            return focus_attention_absent("partial", "invalid_page")
        for row in records:
            if not isinstance(row, dict) or type(row.get("time")) is not int or type(row.get("id")) is not int:
                return focus_attention_absent("partial", "invalid_row")
            key = (row["time"], row["id"])
            if previous is not None and key >= previous:
                return focus_attention_absent("partial", "duplicate_or_misordered_page")
            previous = key
            if row.get("type") != "activity":
                continue
            a, b = row.get("start"), row.get("end")
            if type(a) is not int or type(b) is not int:
                return focus_attention_absent("partial", "invalid_activity_bounds")
            economy = row.get("economy")
            valid_economy = isinstance(economy, str) and economy in KEYS
            if not valid_economy:
                economy = "neutral"  # Core treats unknown economic values as neutral for its legacy total.
            rule = row.get("rule")
            activity = row.get("activityId")
            explicit = ((isinstance(activity, str) and bool(activity.strip())) or
                        (type(activity) is int and activity > 0) or
                        (isinstance(rule, str) and bool(CLASSIFIED_RULE_PATTERN.match(rule))))
            category = (economy if valid_economy and not row.get("browserRecovered") and
                        (economy != "neutral" or explicit) else "unclassified")
            kind, subject = coarse_focus_subject(row)
            projected.append((a, b, row.get("presence"), economy, category, kind, subject))
            if not lower <= a < b <= upper:
                return focus_attention_absent("partial", "overlapping_or_outside_intervals")
            accounted[economy] += b - a
        before = page["before"]
        if any(accounted[key] > totals[key] for key in KEYS):
            return focus_attention_absent("partial", "detail_summary_disagree")
        if before is not None and (not records or not isinstance(before, list) or len(before) != 2 or
                                   any(type(bit) is not int for bit in before) or tuple(before) != previous):
            return focus_attention_absent("partial", "unverified_continuation")
        if before is None or accounted == totals:
            # All positive activity durations are accounted for; do not page
            # the remaining unrelated wallet events merely to reach a null cursor.
            return focus_attention(projected, totals, lower, upper)
        if not isinstance(token, str) or not re.fullmatch(r"[-_A-Za-z0-9]{24}", token):
            return focus_attention_absent("partial", "unverified_continuation")
        if index + 1 >= FOCUS_MAX_PAGES or monotonic() >= cutoff:
            return focus_budget_sample(projected, accounted, totals, lower, upper)
        try:
            response = get_history(data, {"query": {**query, "snapshot": token, "before": before}})
            if response.get("status") != 200:
                return focus_attention_absent("partial", "snapshot_unavailable")
            page = focus_payload(response)
            if (page.get("snapshot") != token or page.get("asOf") != stamp or
                    focus_totals(page["summary"]) != totals):
                return focus_attention_absent("partial", "snapshot_changed")
        except (AttributeError, KeyError, TypeError, ValueError, OSError, HTTPException, EOFError):
            return focus_attention_absent("partial", "snapshot_unavailable")
    return focus_attention_absent("partial", "detail_budget")


def focus_evidence(get_history, data, start, end):
    bounds = {"from": int(start.timestamp()*1000), "to": int(end.timestamp()*1000)-1, "icons": 0}
    query = {**bounds, "includeSummary": 1, "series": 1, "limit": FOCUS_PAGE_ROWS}
    cutoff = monotonic() + 35
    try:
        response = get_history(data, {"query": query})
        code = response.get("status")
        if code == 200:
            page = focus_payload(response)
            totals = focus_totals(page["summary"])
            attention = focus_page_details(get_history, data, query, page, totals, cutoff)
        elif code in (400, 413):
            # One distinct compatibility fallback preserves the original summary.
            response = get_history(data, {"query": {**bounds, "summary": 1}})
            if response.get("status") != 200:
                return {"status": "unavailable", "attention": focus_attention_absent()}
            totals = focus_totals(focus_payload(response))
            attention = focus_attention_absent(reason="detail_source_unsupported")
        else:
            return {"status": "unavailable", "attention": focus_attention_absent()}
    except (AttributeError, KeyError, TypeError, ValueError, OSError, HTTPException, EOFError):
        return {"status": "unavailable", "attention": focus_attention_absent()}
    seen = sum(totals.values())
    return {"status": "observed" if seen else "no_observed_activity",
            "history_totals_ms": totals, "history_observed_ms": seen,
            "classified_activity_ms": attention["classified_ms"], "attention": attention,
            "coverage": "Core economic projection only; not continuous coverage, attendance, or credit-free screen time"}

PYXIS_HOST = "pyxis.localhost"
PYXIS_PORT = 18794  # Pyxis local API; do not go through the network or follow redirects.
PYXIS_FIELDS = {"events": list, "goals": list, "tasks": list, "done": list, "occurrences": dict}
PYXIS_MAX_BYTES = 8 * 1024 * 1024
PYXIS_MAX_REFERENCES = 24

def read_pyxis_state(field, port=PYXIS_PORT):
    if field not in PYXIS_FIELDS:
        raise ValueError("pyxis_field")
    conn = HTTPConnection("127.0.0.1", port, timeout=1.5)
    try:
        conn.request("GET", "/api/state/" + field, headers={"Host": PYXIS_HOST})
        with conn.getresponse() as response:
            if response.status != 200:
                raise ValueError("pyxis_http")
            data = response.read(PYXIS_MAX_BYTES + 1)
            if len(data) > PYXIS_MAX_BYTES:
                raise ValueError("pyxis_size")
            return json.loads(data.decode("utf-8"))
    finally:
        conn.close()

def pyxis_evidence(read, start, end, today):
    values, versions, state = {}, {}, {}
    for field, expected in PYXIS_FIELDS.items():
        try:
            payload = read(field)
            value, version = payload["value"], payload["version"]
            if type(version) is not int or version < 0:
                raise ValueError("pyxis_version")
            if version == 0 and value is None:
                state[field] = "not_initialized"
                continue
            if version == 0 or not isinstance(value, expected):
                raise ValueError("pyxis_shape")
            values[field], versions[field], state[field] = value, version, "observed"
        except (OSError, ValueError, TypeError, KeyError, HTTPException):
            state[field] = "unavailable"

    result = {"status": "observed" if len(values) == len(PYXIS_FIELDS) else "partial" if values else "unavailable",
              "source": "Pyxis local API", "collections": state, "versions": versions}
    if "events" in values:
        completions = {}
        invalid = 0
        for event in values["events"]:
            if not isinstance(event, dict):
                invalid += 1
                continue
            if event.get("type") != "task" or event.get("mutation") != "complete":
                continue
            try:
                event_id, task, when = event["id"], event["task"], parse_timestamp(event["createdAt"])
                if (not isinstance(event_id, str) or not re.fullmatch(r"[a-zA-Z0-9-]{1,100}", event_id)
                        or type(task) is not int or not 1 <= task <= 2**53 - 1):
                    raise ValueError("pyxis_event")
            except (KeyError, TypeError, ValueError):
                invalid += 1
                continue
            if start <= when < end:
                ref = {"task_id": task, "recorded_at": when.isoformat(), "event_id": event_id,
                       "url": "http://pyxis.localhost/?tela=caixa&atividade=" + event_id}
                if task not in completions or (when, event_id) > completions[task][0]:
                    completions[task] = ((when, event_id), ref)
        refs = [completions[id][1] for id in sorted(completions, key=lambda id: (completions[id][0], id), reverse=True)]
        result["completed_tasks_in_window"] = {"count": len(refs), "references": refs[:PYXIS_MAX_REFERENCES],
                                               "invalid_records": invalid}
        if invalid:
            result["status"] = "partial"

    if "goals" in values:
        goal_ids = [g["id"] for g in values["goals"] if isinstance(g, dict)
                    and isinstance(g.get("id"), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,100}", g["id"])]
        result["current_goals"] = {"count": len(goal_ids), "ids": sorted(goal_ids)[:PYXIS_MAX_REFERENCES],
                                   "invalid_records": len(values["goals"]) - len(goal_ids)}
        if len(goal_ids) != len(values["goals"]):
            result["status"] = "partial"

    if {"tasks", "done", "occurrences"} <= values.keys():
        done = {id for id in values["done"] if type(id) is int and 1 <= id <= 2**53 - 1}
        invalid = len(values["done"]) - len(done)
        overdue = []
        for task in values["tasks"]:
            try:
                task_id = task["id"]
                if type(task_id) is not int or not 1 <= task_id <= 2**53 - 1:
                    raise ValueError("pyxis_task")
                occurrence = values["occurrences"].get(str(task_id), {})
                if not isinstance(occurrence, dict):
                    raise ValueError("pyxis_occurrence")
                if task_id in done or occurrence.get("closed"):
                    continue
                due = task.get("date")
                if not due:
                    continue
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", due):
                    raise ValueError("pyxis_due")
                due = date.fromisoformat(due)
            except (AttributeError, KeyError, TypeError, ValueError):
                invalid += 1
                continue
            if start.date() <= due < min(end.date(), today):
                overdue.append({"task_id": task_id, "due_date": due.isoformat(),
                                "url": "http://pyxis.localhost/?tela=prioridades&tarefa=" + str(task_id)})
        overdue.sort(key=lambda ref: (ref["due_date"], ref["task_id"]))
        result["currently_open_overdue_tasks_due_in_window"] = {
            "as_of_recife_date": today.isoformat(), "count": len(overdue),
            "references": overdue[:PYXIS_MAX_REFERENCES], "invalid_records": invalid,
        }
        if invalid:
            result["status"] = "partial"
    return result

def collect(end_date, local, reader=None, pyxis_reader=read_pyxis_state):
    start, end = day_range(end_date)
    try:
        if reader is None:
            sys.path.insert(0, str(FOCUS))
            reader = runpy.run_path(str(FOCUS / "focus-core.py"))["read_dashboard_history"]
        focus = focus_evidence(reader, local / "FocusBlockerCore", start, end)
    except Exception:
        focus = {"status": "unavailable", "attention": focus_attention_absent()}
    try:
        timer = timer_evidence(json.loads((local / "WorkTimer" / "work-intervals.json").read_text(encoding="utf-8-sig")), start, end)
    except (OSError, ValueError, AttributeError, TypeError):
        timer = {"status": "unavailable"}
    return {"version": 1, "window": {"from_inclusive": start.isoformat(), "to_exclusive": end.isoformat(), "zone": "America/Recife"},
            "sources": {"focus": focus, "work_timer": timer,
                        "pyxis": pyxis_evidence(pyxis_reader, start, end, datetime.now(RECIFE).date())}}

def pyxis_open_task_context(ids, read=read_pyxis_state):
    """Latest, minimal label data for the Auditor's already-recorded references."""
    if not 0 < len(ids) <= 24 or any(type(i) is not int or not 1 <= i <= 2**53 - 1 for i in ids):
        raise ValueError("pyxis_context_ids")
    values = {k: read(k)["value"] for k in ("tasks", "done", "occurrences")}
    if not isinstance(values["tasks"], list) or not isinstance(values["done"], list) or not isinstance(values["occurrences"], dict):
        raise ValueError("pyxis_context_shape")
    wanted = set(ids)
    done = {i for i in values["done"] if type(i) is int}
    rows = []
    for task in values["tasks"]:
        if not isinstance(task, dict):
            continue
        key = task.get("id")
        if type(key) is not int or key not in wanted or key in done:
            continue
        occ = values["occurrences"].get(str(key), {})
        due = task.get("date")
        if not isinstance(occ, dict) or occ.get("closed") or not isinstance(due, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", due):
            continue
        try:
            if date.fromisoformat(due) >= datetime.now(RECIFE).date():
                continue
        except ValueError:
            continue
        title = task.get("title")
        importance = task.get("r")
        rows.append({"task_id": key, "due_date": due,
                     "title": " ".join(title.split())[:120] if isinstance(title, str) else "",
                     "importance": importance if type(importance) is int and 0 <= importance <= 10 else None})
    rows.sort(key=lambda r: (-(r["importance"] if r["importance"] is not None else -1), r["due_date"], r["task_id"]))
    return rows[:3]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--end", type=date.fromisoformat, help="Exclusive Recife date; default excludes today")
    parser.add_argument("--task-context", nargs="+", type=int, metavar="TASK_ID")
    args = parser.parse_args()
    if args.task_context is not None:
        print(json.dumps(pyxis_open_task_context(args.task_context), allow_nan=False))
        raise SystemExit(0)
    today = datetime.now(RECIFE).date()
    end = args.end or today
    if not date(2020, 1, 8) <= end <= today:
        parser.error("Choose seven completed days since 2020")
    print(json.dumps(collect(end, Path(os.environ["LOCALAPPDATA"])), allow_nan=False))
