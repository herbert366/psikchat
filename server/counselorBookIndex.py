"""Derived local-only FTS5 index. No network, no writes to the source corpus."""
from contextlib import closing
import hashlib
import heapq
import json
from pathlib import Path
import sqlite3
import sys
import unicodedata
from zipfile import BadZipFile

# -I keeps every external folder out; add only this checked-in source directory.
sys.path.insert(0,str(Path(__file__).resolve().parent))
from counselorBooks import iter_book, words, MAX_FILES, MAX_PASSAGES, ET

VERSION = 1
APP_ID = 0x5059424B
FILENAME = "counselor-books-v1.sqlite"
# Up to 64 MiB of DB pages, plus one rollback journal of at most that size.
MAX_PAGES = 16384
PAGE_SIZE = 4096
MAX_RESULTS = 140000
MAX_TERMS = 64
MAX_TEXT_BYTES = 40 * 1024 * 1024
UNREADABLE = (OSError,ValueError,KeyError,AttributeError,RuntimeError,ET.ParseError,
              UnicodeError,BadZipFile,NotImplementedError)

def sha(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()

def inventory(root):
    if not root.is_absolute() or root.resolve() != root or not root.is_dir():
        raise ValueError("invalid_root")
    entries = {}
    for entry in root.iterdir():
        if entry.suffix.casefold() != ".epub":
            continue
        if len(entries) >= MAX_FILES:
            raise ValueError("file_budget")
        st = entry.lstat()
        entries["epub-"+sha(entry.name)] = (entry, ":".join(str(x) for x in
            (st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns,st.st_mode)))
    return entries

def open_index(root, directory, writing):
    if not directory.is_absolute() or directory.resolve() != directory or not directory.is_dir():
        raise ValueError("invalid_index_directory")
    if directory == root or root in directory.parents:
        raise ValueError("refuse_writing_to_books")
    path=directory/FILENAME
    if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1)):
        raise ValueError("invalid_index_file")
    mode="rwc" if writing else "ro"
    db=sqlite3.connect(path.as_uri()+"?mode="+mode,uri=True,timeout=1.2)
    try:
        app_id=db.execute("PRAGMA application_id").fetchone()[0]
        version=db.execute("PRAGMA user_version").fetchone()[0]
        if writing and app_id == version == 0 and db.execute("SELECT count(*) FROM sqlite_master").fetchone()[0] == 0:
            db.execute(f"PRAGMA page_size={PAGE_SIZE}")
            db.execute("PRAGMA journal_mode=delete")
            db.execute(f"PRAGMA max_page_count={MAX_PAGES}")
            with db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TABLE books(id TEXT PRIMARY KEY, identity TEXT NOT NULL, info TEXT, sole_author TEXT, normalized_title TEXT, indexed_bytes INTEGER)")
                db.execute("CREATE VIRTUAL TABLE passages USING fts5(text,book_id UNINDEXED, page UNINDEXED, position UNINDEXED, locator UNINDEXED, tokenize='unicode61 remove_diacritics 2')")
                db.execute("CREATE TABLE index_root(fingerprint TEXT PRIMARY KEY)")
                db.execute("INSERT INTO index_root VALUES(?)",(sha(str(root)),))
                db.execute(f"PRAGMA application_id={APP_ID}")
                db.execute(f"PRAGMA user_version={VERSION}")
        elif app_id != APP_ID or version != VERSION:
            raise ValueError("foreign_index")
        if db.execute("SELECT fingerprint FROM index_root").fetchall()!=[(sha(str(root)),)]:
            raise ValueError("foreign_acervo")
        if writing:
            if db.execute("PRAGMA page_size").fetchone()[0]!=PAGE_SIZE or db.execute("PRAGMA journal_mode").fetchone()[0]!="delete":
                raise ValueError("foreign_storage_config")
            db.execute("PRAGMA secure_delete=ON")
            db.execute(f"PRAGMA max_page_count={MAX_PAGES}")
        else:
            db.execute("PRAGMA query_only=ON")
        return db
    except Exception:
        db.close()
        raise

def normalized_title(title):
    return unicodedata.normalize("NFC",title).casefold()

def refresh(root, directory):
    before=inventory(root)
    with closing(open_index(root,directory,True)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        prior=dict(db.execute("SELECT id,identity FROM books"))
        for source_id, stamp in prior.items():
            if source_id not in before or before[source_id][1]!=stamp:
                db.execute("DELETE FROM passages WHERE book_id=?",(source_id,))
                db.execute("DELETE FROM books WHERE id=?",(source_id,))
        used=db.execute("SELECT coalesce(sum(indexed_bytes),0) FROM books").fetchone()[0]
        counts={"parsed":0,"removed":len(set(prior)-set(before)),"reused":0,"unavailable":0}
        for source_id,(path,stamp) in before.items():
            if prior.get(source_id)==stamp:
                counts["reused"]+=1
                continue
            counts["parsed"]+=1
            db.execute("SAVEPOINT one_book")
            try:
                with closing(iter_book(path, source_id)) as stream:
                    meta, authors=next(stream)
                    bytes_indexed=0
                    def rows():
                        nonlocal bytes_indexed
                        for page, position, locator, text in stream:
                            bytes_indexed+=len(text.encode("utf-8"))+len((locator or "").encode("utf-8"))
                            if used+bytes_indexed>MAX_TEXT_BYTES:
                                raise OverflowError("whole_index_budget")
                            yield text,source_id,page,position,locator
                    db.executemany("INSERT INTO passages(text,book_id,page,position,locator) VALUES(?,?,?,?,?)",rows())
                db.execute("INSERT INTO books VALUES(?,?,?,?,?,?)",(source_id,stamp,json.dumps(meta),
                    unicodedata.normalize("NFC",authors[0]) if len(authors)==1 else None,
                    normalized_title(meta["title"]),bytes_indexed))
                used+=bytes_indexed
            except UNREADABLE:
                db.execute("ROLLBACK TO one_book")
                db.execute("INSERT INTO books(id,identity) VALUES(?,?)",(source_id,stamp))
                counts["unavailable"]+=1
            finally:
                db.execute("RELEASE one_book")
        if before!=inventory(root):
            raise ValueError("changed_during_index")
        counts["bytes"]=db.execute("PRAGMA page_count").fetchone()[0]*PAGE_SIZE
        return counts

def look_up(root,directory,request):
    expected={key:stamp for key,(_,stamp) in inventory(root).items()}
    with closing(open_index(root,directory,False)) as db, db:
        db.execute("BEGIN")
        info={}
        author_groups={}
        observed={}
        for i,stamp,data,author,title in db.execute("SELECT id,identity,info,sole_author,normalized_title FROM books ORDER BY id"):
            observed[i]=stamp
            info[i]=json.loads(data) if data else None
            if author:
                author_groups.setdefault(author,{}).setdefault(title,i)
        if expected!=observed:
            return {"needs_refresh":True}
        lens=request["lens"]
        allowed=set(info)
        if lens!="local-books":
            possible={"books-author-"+sha(author):set(works.values()) for author,works in author_groups.items() if len(works)>=2}
            if lens not in possible:
                return {"unknown":True}
            allowed=possible[lens]
        passages={source_id:[] for source_id in allowed}
        terms=set().union(*(words(term) for term in request["terms"]))
        if len(terms)>MAX_TERMS:
            return {"too_broad":True}
        if terms and allowed:
            # Exact Python reranking preserves distinct requested words, not term frequency.
            query=" OR ".join('"'+term+'"' for term in sorted(terms))
            keys=sorted(allowed)
            sql="SELECT text,book_id,page,position,locator FROM passages WHERE passages MATCH ? AND book_id IN ("+','.join('?' for _ in keys)+")"
            for count,(text,source_id,page,position,locator) in enumerate(db.execute(sql,(query,*keys)),1):
                if count>MAX_RESULTS:
                    return {"too_broad":True}
                score=len(terms&words(text))
                if not score:
                    continue
                heap=passages[source_id]
                pos=(score,-page,-position,text,locator)
                if len(heap)<MAX_PASSAGES:
                    heapq.heappush(heap,pos)
                elif pos>heap[0]:
                    heapq.heapreplace(heap,pos)
        sources={}
        for source_id in sorted(allowed):
            metadata=info[source_id]
            sources[source_id]=None if metadata is None else {**metadata,"passages":[
                {"id":f"{-page}.{ -position}","text":text,**({"locator":loc} if loc else {})}
                for _,page,position,text,loc in sorted(passages[source_id],key=lambda x:(-x[1],-x[2]))]}
        return {"sources":sources}

if __name__=="__main__":
    try:
        root,directory=map(Path,sys.argv[1:3])
        request=json.loads(sys.stdin.buffer.read(32000).decode("utf-8"))
        result=refresh(root,directory) if request["mode"]=="refresh" else look_up(root,directory,request)
    except Exception:
        print('{"error":"books_index_unavailable"}')
        sys.exit(2)
    print(json.dumps(result,ensure_ascii=True,separators=(",",":")))