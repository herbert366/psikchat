"""Read-only Vault inventory. Local titles and descriptions must never enter a model projection."""
import errno
from collections import Counter
from urllib.parse import quote
import json
import re
import os
from datetime import date, datetime, timezone
from pathlib import Path
import stat


def _redirect(entry):
    return stat.S_ISLNK(entry.st_mode) or bool(
        getattr(entry, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _utc_timestamp(value):
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("A timezone-aware Vault range is required")
    return value.timestamp()


def _iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat()


def _tag(value):
    # Bounded taxonomy metadata only; no HTML, URLs, body, or tag inference.
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    value = value.removeprefix("#")
    if not value or len(value) > 60 or not re.fullmatch(r"[\w/-]+", value):
        return None
    return value


def _recent_frontmatter(file, expected):
    # The Mind templates define created and (optionally) description.
    # Deliberately support only bounded single-line scalars, never note body.
    fields = {"recorded_created_date": None, "description": None,
              "description_status": "no_structured_description", "tags": []}
    remaining = 8192
    try:
        current = file.lstat()
        if _redirect(current) or not stat.S_ISREG(current.st_mode) or (
            current.st_size != expected.st_size or current.st_mtime_ns != expected.st_mtime_ns
        ):
            raise OSError("Note metadata changed")
        with open(file, "rb") as stream:
            actual = os.fstat(stream.fileno())
            if not os.path.samestat(current, actual) or _redirect(actual):
                raise OSError("Note identity changed")
            marker = stream.read(8)
            if not marker.removeprefix(b"\xef\xbb\xbf").startswith((b"---\r\n", b"---\n")):
                return fields
            stream.seek(0)
            first = stream.readline(8)
            remaining -= len(first)
            kept, listed = {}, []
            in_tags = False
            while remaining:
                line = stream.readline(remaining)
                remaining -= len(line)
                if line.rstrip(b"\r\n") == b"---":
                    break
                if not line.endswith(b"\n"):
                    raise ValueError("Incomplete frontmatter")
                match = re.fullmatch(rb"(created|description|tags):[ \t]*(.*?)[ \t]*\r?\n", line)
                if match:
                    key, val = match.groups()
                    if key in kept:
                        raise ValueError("Duplicate structured field")
                    kept[key] = val.decode("utf-8")
                    in_tags = key == b"tags" and not val
                    continue
                member = re.fullmatch(rb"[ \t]*-[ \t]+(.*?)[ \t]*\r?\n", line) if in_tags else None
                if member and len(listed) < 16:
                    listed.append(member.group(1).decode("utf-8"))
                if not member and line.strip():
                    in_tags = False
            else:
                raise ValueError("Frontmatter exceeds read limit")
            def scalar(v):
                if not v or v in {"null", "~"}:
                    return None
                if v.startswith('"'):
                    v = json.loads(v)
                elif v.startswith("'"):
                    if not v.endswith("'") or len(v) < 2:
                        return None
                    v = v[1:-1].replace("''", "'")
                elif v[0] in "|>[{&*!#%@`" or " #" in v or ": " in v:
                    return None
                return v.strip() if isinstance(v, str) else None
            tags = kept.get(b"tags", "")
            if tags.startswith("[") and tags.endswith("]"):
                listed = tags[1:-1].split(",")[:16]
            elif tags:
                listed = [tags]
            unique = {}
            for raw in listed:
                tag = _tag(raw)
                if tag:
                    unique.setdefault(tag.casefold(), tag)
            fields["tags"] = list(unique.values())
            created = scalar(kept.get(b"created"))
            if created and re.fullmatch(r"\d{4}-\d{2}-\d{2}", created):
                try:
                    fields["recorded_created_date"] = date.fromisoformat(created).isoformat()
                except ValueError:
                    pass
            desc = scalar(kept.get(b"description"))
            if desc and len(desc) <= 280 and desc.isprintable():
                fields.update(description=desc, description_status="explicit_frontmatter")
    except (OSError, ValueError):
        fields["description_status"] = "frontmatter_unavailable"
    return fields


def collect_vault_evidence(root, start, end, *, include_titles=False, max_items=100):
    """Enumerate Mind without opening note bodies or unselected notes.

    Use filesystem creation and last-write metadata, not author dates or history.
    Titles, when opted in for local UI, are filename stems, not frontmatter.
    Each note may count once under each kind. The cap affects rows, not totals.
    """
    lower, upper = _utc_timestamp(start), _utc_timestamp(end)
    if lower >= upper or type(max_items) is not int or not 0 <= max_items <= 1000:
        raise ValueError("Invalid Vault range or item cap")
    out = {
        "status": "unavailable",
        "date_basis": {"created": "filesystem_birthtime", "modified": "filesystem_last_write"},
        "total_markdown": None, "created_count": None, "modified_count": None,
        "matched_count": None, "missing_birthtime": None, "read_errors": 0,
        "titles_included": bool(include_titles), "items_truncated": False, "items": [],
        "themes": {"status": "unavailable", "scanned_items": None, "tagged_count": None,
                   "description_count": None, "group_count": None, "references": []},
    }
    root = Path(root)
    try:
        if not root.is_absolute():
            return out
        identity = root.lstat()
        canonical = root.resolve(strict=True)
        marker = (root / ".obsidian").lstat()
        if canonical != root or _redirect(identity) or _redirect(marker) or not (
            stat.S_ISDIR(identity.st_mode) and stat.S_ISDIR(marker.st_mode)
        ):
            return out
        # Verify the root itself is readable before claiming an observed count.
        with os.scandir(root) as entries:
            first = sorted(entries, key=lambda e: (e.name.casefold(), e.name))
    except OSError:
        return out

    total = created = modified = matched = missing = errors = 0
    seen = set()
    selected = []
    stack = [(root, first)]
    while stack:
        folder, entries = stack.pop()
        try:
            # lstat immediately before enumeration: do not recurse into links or junctions.
            current = folder.lstat()
            if _redirect(current) or not stat.S_ISDIR(current.st_mode):
                raise OSError(errno.EINVAL, "Vault directory changed")
            identity = (current.st_dev, current.st_ino)
            if identity[1]:
                if identity in seen:
                    continue
                seen.add(identity)
            if entries is None:
                with os.scandir(folder) as iterator:
                    entries = sorted(iterator, key=lambda e: (e.name.casefold(), e.name))
        except OSError:
            errors += 1
            continue
        for entry in entries:
            if entry.name.startswith("."):
                continue
            try:
                # Skip non-Markdown regular files without reading bytes or metadata per file.
                if not (entry.is_dir(follow_symlinks=False) or entry.name.casefold().endswith(".md")):
                    continue
                metadata = entry.stat(follow_symlinks=False)
            except OSError:
                errors += 1
                continue
            if _redirect(metadata):
                continue
            if stat.S_ISDIR(metadata.st_mode):
                if entry.name != "Templates":
                    stack.append((Path(entry.path), None))
                continue
            if not stat.S_ISREG(metadata.st_mode) or not entry.name.casefold().endswith(".md"):
                continue
            total += 1
            born = getattr(metadata, "st_birthtime", None)
            changed = metadata.st_mtime
            if born is None or born <= 0:
                born = None
                missing += 1
            is_created = born is not None and lower <= born < upper
            is_modified = lower <= changed < upper
            created += is_created
            modified += is_modified
            if not (is_created or is_modified):
                continue
            matched += 1
            if include_titles:
                rel = Path(entry.path).relative_to(root).as_posix()
                row = {"title": entry.name[:-3], "created_in_period": is_created,
                       "modified_in_period": is_modified, "creation_time_utc": _iso(born) if born else None,
                       "modified_time_utc": _iso(changed), "description": None,
                       "description_status": "not_read", "recorded_created_date": None, "tags": [],
                       "url": "obsidian://open?vault="+quote(root.name, safe="")+"&file="+quote(rel[:-3], safe="")}
                selected.append((not is_created, rel, row, Path(entry.path), metadata))
    selected.sort(key=lambda item: (item[0], item[1].casefold(), item[1]))
    rows, buckets, labels = [], Counter(), {}
    tag_count = description_count = metadata_errors = 0
    for _, _, row, file, metadata in selected[:max_items]:
        row.update(_recent_frontmatter(file, metadata))
        metadata_errors += row["description_status"] == "frontmatter_unavailable"
        tag_count += bool(row["tags"])
        description_count += row["description_status"] == "explicit_frontmatter"
        for tag in row["tags"]:
            key = tag.casefold()
            buckets[key] += 1
            labels.setdefault(key, tag)
        rows.append(row)
    if include_titles:
        theme_status = "partial" if errors or missing or metadata_errors or matched > max_items else "observed"
        out["themes"] = {"status": theme_status, "scanned_items": len(rows), "tagged_count": tag_count,
                         "description_count": description_count, "group_count": len(buckets),
                         "references": [{"label": labels[key], "count": count}
                                        for key, count in sorted(buckets.items(), key=lambda row: (-row[1], row[0]))[:12]]}
    out.update(status="partial" if errors or missing else "observed",
               total_markdown=total, created_count=created if (not total or total != missing) else None,
               modified_count=modified, matched_count=matched, missing_birthtime=missing,
               read_errors=errors, items_truncated=bool(include_titles and matched > max_items),
               items=rows)
    return out
