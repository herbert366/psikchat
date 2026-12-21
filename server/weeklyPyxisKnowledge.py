"""Compact Pyxis evidence derived from versioned collections read by weeklyEvidence."""
import re
from collections import Counter
from datetime import datetime

MAX_REFERENCES = 12
MAX_TITLE = 140
MAX_ID = 2**53 - 1
EVENT_ID = re.compile(r"[A-Za-z0-9-]{1,100}")
GOAL_ID = re.compile(r"[A-Za-z0-9_-]{1,100}")
KINDS = ("note", "idea")


def _safe_entity(value):
    return type(value) is int and 0 < value <= MAX_ID


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _title(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return value if len(value) <= MAX_TITLE else value[:MAX_TITLE - 1] + "\u2026"


def _timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        ts = datetime.fromisoformat(value)
    except ValueError:
        return None
    return ts if ts.utcoffset() is not None else None


def _creation_cards(events, start, end):
    convention = "Pyxis creation events in [start,end), not imports or file timestamps"
    if not isinstance(events, list):
        return {
            kind: {"status": "unavailable", "count": None, "references": [], "basis": convention}
            for kind in KINDS
        }
    matches = {kind: {} for kind in KINDS}
    invalid = dict.fromkeys(KINDS, 0)
    for event in events:
        if not isinstance(event, dict):
            for kind in KINDS:
                invalid[kind] += 1
            continue
        kind = event.get("type")
        if kind not in KINDS or event.get("mutation") != "create":
            continue
        when = _timestamp(event.get("createdAt"))
        entity_id, event_id = event.get("entityId"), event.get("id")
        if when is None:
            invalid[kind] += 1
            continue
        if not (start <= when < end):
            continue
        if not _safe_entity(entity_id) or not _matches(EVENT_ID, event_id):
            invalid[kind] += 1
            continue
        record_title = _title(event.get("title"))
        if record_title is None:
            invalid[kind] += 1
        card = {"entity_id": entity_id, "title": record_title,
                "created_at": when.isoformat(), "event_id": event_id,
                "url": "http://pyxis.localhost/?tela=caixa&atividade=" + event_id}
        # Count creations once per entity. Store the earliest valid creation
        # observation when a duplicated journal row is encountered.
        seen = matches[kind].get(entity_id)
        if seen is not None and seen[1] != card:
            invalid[kind] += 1
        if seen is None or (when, event_id, record_title or "") < seen[0]:
            matches[kind][entity_id] = ((when, event_id, record_title or ""), card)
    summaries = {}
    for kind in KINDS:
        keyed_cards = sorted(matches[kind].values(), key=lambda x: x[0], reverse=True)
        count = len(keyed_cards)
        summaries[kind] = {"status": "partial" if invalid[kind] else "observed",
                           "count": count, "invalid_records": invalid[kind],
                           "references_truncated": count > MAX_REFERENCES,
                           "references": [card for _, card in keyed_cards[:MAX_REFERENCES]],
                           "basis": convention}
    return summaries



def _event_ref(event_id):
    return "http://pyxis.localhost/?tela=caixa&atividade=" + event_id


def _recorded_actor(event):
    identity = event.get("actorIdentity")
    if (event.get("actor") == "agent" and isinstance(identity, dict)
            and identity.get("evidence") == "desktop_local_transport"
            and isinstance(identity.get("id"), str) and 0 < len(identity["id"]) < 80):
        label = _title(identity.get("label"))
        if label and len(label) < 80:
            return "verified_agent", label, identity["id"]
    if event.get("actor") == "me":
        return "browser_channel", None, None
    return "unverified", None, None


def _current_assignment(task):
    if task is None:
        return "unknown"
    raw = task.get("assignees")
    if not isinstance(raw, list):
        return "shared" if task.get("requiresOwner") is True else "unassigned"
    dot, owner = "dot" in raw, "owner" in raw
    return "shared" if dot and owner else "dot_only" if dot else "owner_only" if owner else "unassigned"


def _weekly_activity(events, tasks, start, end):
    completion_basis = "Latest recorded completion per task in [start,end); channel is not assignment or independent proof of work"
    goal_basis = "Goal journal changes in [start,end); current Pyxis goal events do not include goal ID"
    if not isinstance(events, list):
        return {}, {"status": "unavailable", "count": None, "basis": completion_basis}, {
            "status": "unavailable", "count": None, "basis": goal_basis}
    index = {task["id"]: task for task in tasks if isinstance(task, dict) and _safe_entity(task.get("id"))} if isinstance(tasks, list) else {}
    goal_changes = {"created": 0, "updated": 0, "deleted": 0}
    goal_kinds = {"create": "created", "update": "updated", "delete": "deleted"}
    latest, goals = {}, {}
    invalid_completions = invalid_goals = 0
    for event in events:
        if not isinstance(event, dict):
            invalid_completions += 1
            invalid_goals += 1
            continue
        typ, mutation = event.get("type"), event.get("mutation")
        completion = typ == "task" and mutation == "complete"
        if not completion and not (typ == "goal" and isinstance(mutation, str) and mutation in goal_kinds):
            continue
        when, event_id = _timestamp(event.get("createdAt")), event.get("id")
        task_id = event.get("task")
        if when is not None and not start <= when < end:
            continue
        if when is None or not _matches(EVENT_ID, event_id) or (completion and not _safe_entity(task_id)):
            if completion:
                invalid_completions += 1
            else:
                invalid_goals += 1
            continue
        card = {"title": _title(event.get("title")), "event_id": event_id, "recorded_at": when.isoformat(), "url": _event_ref(event_id)}
        if completion:
            key = (when, event_id)
            if task_id not in latest or key > latest[task_id][0]:
                channel, label, actor_id = _recorded_actor(event)
                latest[task_id] = (key, {**card, "task_id": task_id, "channel": channel,
                                        "actor_label": label, "assignment_now": _current_assignment(index.get(task_id))}, actor_id)
        else:
            kind = goal_kinds[mutation]
            if event_id in goals:
                if goals[event_id][1] != {**card, "change": kind}:
                    invalid_goals += 1
                continue
            goal_changes[kind] += 1
            goals[event_id] = ((when, event_id), {**card, "change": kind})
    channels = dict.fromkeys(("verified_agent", "browser_channel", "unverified"), 0)
    assignment = dict.fromkeys(("dot_only", "owner_only", "shared", "unassigned", "unknown"), 0)
    ordered = sorted(latest.values(), key=lambda item: item[0], reverse=True)
    completion_rows, actor_counts, actor_labels = [], Counter(), {}
    for _, card, actor_id in ordered:
        completion_rows.append(card)
        channels[card["channel"]] += 1
        assignment[card["assignment_now"]] += 1
        if actor_id:
            actor_counts[actor_id] += 1
            actor_labels.setdefault(actor_id, card["actor_label"])
    result = {"status": "partial" if invalid_completions else "observed", "count": len(latest),
              "basis": completion_basis, "channels": channels, "assignment": assignment,
              "actors": [{"label": actor_labels[actor_id], "count": count}
                         for actor_id, count in actor_counts.most_common(MAX_REFERENCES)],
              "assignment_status": ("unavailable" if not isinstance(tasks, list) else "partial" if assignment["unknown"] else "observed"),
              "invalid_records": invalid_completions, "references_truncated": len(latest) > MAX_REFERENCES,
              "references": completion_rows[:MAX_REFERENCES]}
    goal_result = {"status": "partial" if invalid_goals else "observed", "count": len(goals),
                   **goal_changes, "basis": goal_basis, "invalid_records": invalid_goals,
                   "references_truncated": len(goals) > MAX_REFERENCES,
                   "references": [card for _, card in sorted(goals.values(), key=lambda item: item[0], reverse=True)[:MAX_REFERENCES]]}
    return {key: card for key, (_, card, _) in latest.items()}, result, goal_result


def _post_completion_goal_changes(events, completed):
    # Pyxis journals the goal field change but not its previous/new IDs.
    # Never apply today's goal to an old completion if a later change is known.
    if not isinstance(events, list):
        return set()
    excluded = set()
    for event in events:
        if not isinstance(event, dict) or event.get("type") != "task":
            continue
        key = event.get("task")
        if not _safe_entity(key) or key not in completed:
            continue
        changes = event.get("changes")
        if not isinstance(changes, list) or not any(isinstance(change, dict) and change.get("field") == "goal" for change in changes):
            continue
        when = _timestamp(event.get("createdAt"))
        if when is None or when >= _timestamp(completed[key]["recorded_at"]):
            excluded.add(key)
    return excluded


def _goal_context(goals, tasks, completed=None, changed_after=frozenset()):
    basis = "Current task.goal -> goal.id, excluding documented later goal changes; not a historical link or proof of progress"
    if not isinstance(goals, list) or not isinstance(tasks, list):
        return {"status": "unavailable", "count": None, "references": [], "basis": basis}
    goal_rows, links, task_ids, invalid, dangling = {}, {}, set(), 0, 0
    for row in goals:
        if (not isinstance(row, dict) or not _matches(GOAL_ID, row.get("id"))
                or row["id"] in goal_rows):
            invalid += 1
            continue
        title = _title(row.get("title"))
        if title is None:
            invalid += 1
        goal_rows[row["id"]] = title
        links[row["id"]] = []
    for row in tasks:
        if not isinstance(row, dict) or not _safe_entity(row.get("id")) or row["id"] in task_ids:
            invalid += 1
            continue
        task_ids.add(row["id"])
        goal_id = row.get("goal")
        if goal_id is None or goal_id == "":
            continue
        if not _matches(GOAL_ID, goal_id):
            invalid += 1
            continue
        if goal_id not in goal_rows:
            dangling += 1
            continue
        links[goal_id].append({"task_id": row["id"], "title": _title(row.get("title"))})
    keys = sorted(goal_rows, key=lambda key: (-len(links[key]), key))
    linked_moves = {key: [completed[task["task_id"]] for task in links[key] if task["task_id"] in completed and task["task_id"] not in changed_after]
                    for key in keys} if completed is not None else None
    return {"status": "partial" if invalid or dangling else "observed",
            "count": sum(map(len, links.values())), "goal_count": len(keys),
            "invalid_records": invalid, "dangling_links": dangling, "basis": basis,
            "completed_with_current_link": sum(map(len, linked_moves.values())) if linked_moves is not None else None,
            "excluded_later_goal_change": len(changed_after), "url": "http://pyxis.localhost/?tela=perfil&aba=progresso",
            "references_truncated": len(keys) > MAX_REFERENCES,
            "references": [{"goal_id": key, "title": goal_rows[key],
                            "linked_task_count": len(links[key]),
                            "linked_completions_in_window": len(linked_moves[key]) if linked_moves is not None else None,
                            "linked_completion_refs": sorted(linked_moves[key], key=lambda row: row["recorded_at"], reverse=True)[:MAX_REFERENCES] if linked_moves is not None else [],
                            "tasks": sorted(links[key], key=lambda task: task["task_id"], reverse=True)[:MAX_REFERENCES],
                            "tasks_truncated": len(links[key]) > MAX_REFERENCES}
                           for key in keys[:MAX_REFERENCES]]}


def pyxis_knowledge_from_state(values, start, end):
    """Return metadata only; do not use items.details or events.capture bodies.

    Date authority is the creation event recorded by Pyxis, not arbitrary
    timestamp-like fields in an item. The event alone supplies title metadata,
    so the caller need not fetch /api/state/items (which contains private bodies).
    """
    if (not isinstance(start, datetime) or start.utcoffset() is None
            or not isinstance(end, datetime) or end.utcoffset() is None or start >= end):
        raise ValueError("Expected a nonempty timezone-aware window")
    cards = _creation_cards(values.get("events"), start, end)
    completed, completions, goal_activity = _weekly_activity(values.get("events"), values.get("tasks"), start, end)
    changed_after = _post_completion_goal_changes(values.get("events"), completed)
    goal_context = _goal_context(values.get("goals"), values.get("tasks"), completed if completions["count"] is not None else None, changed_after)
    statuses = {summary["status"] for summary in (*cards.values(), goal_context, completions, goal_activity)}
    return {"status": "observed" if statuses == {"observed"} else
                      "unavailable" if statuses == {"unavailable"} else "partial",
            "drafts_and_ideas_created_in_window": cards,
            "current_goal_task_links": goal_context,
            "task_completion_evidence": completions, "goal_activity_in_window": goal_activity}
