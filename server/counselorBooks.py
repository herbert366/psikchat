"""Read the trusted local EPUB library without extracting archives or using a network."""
from contextlib import closing
import hashlib
import heapq
from html.parser import HTMLParser
import json
from pathlib import Path, PurePosixPath
import posixpath
import re
import stat
import sys
import unicodedata
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET
from zipfile import ZipFile

MAX_FILES = 64
MAX_ARCHIVE = 128 * 1024 * 1024
MAX_MEMBER = 4 * 1024 * 1024
MAX_CONTENT = 24 * 1024 * 1024
MAX_ENTRIES = 5000
MAX_CHAPTERS = 1024
MAX_PASSAGES = 32
MAX_PARAGRAPH = 640

def words(s):
    if not s.isascii():
        s = "".join(c for c in unicodedata.normalize("NFD", s)
                    if not unicodedata.category(c).startswith("M"))
    return set(re.findall(r"[^\W_]+", s.lower()))

def clean(s):
    return " ".join(s.split())

def member_name(base, href):
    target = urlsplit(href)
    name = unquote(target.path)
    if target.scheme or target.netloc or not name or "\\" in name or "\0" in name or name.startswith("/"):
        raise ValueError("invalid_member")
    joined = posixpath.normpath(posixpath.join(base, name))
    if joined == "." or ".." in PurePosixPath(joined).parts or ":" in joined:
        raise ValueError("invalid_member")
    return joined

def read_member(z, name, max_bytes):
    info = z.getinfo(name)
    if info.is_dir() or info.file_size > max_bytes:
        raise ValueError("member_budget")
    with z.open(info) as stream:
        data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("member_budget")
    # EPUB OPF and XHTML can explicitly use UTF-16. Never silently replace bytes.
    encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    return data.decode(encoding)

def xml(z, name):
    data = read_member(z, name, 512 * 1024)
    if re.search(r"<!\s*(DOCTYPE|ENTITY)", data, re.I):
        raise ValueError("unsafe_xml")
    return ET.fromstring(data)

class Chapter(HTMLParser):
    blocks = {"p", "blockquote", "li", "h1", "h2", "h3", "h4", "h5", "h6"}
    hidden = {"head", "script", "style", "svg", "math", "noscript", "iframe", "object", "template"}
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ignore = []
        self.active = None
        self.parts = []
        self.blocks_found = []
    def flush(self):
        if self.active:
            text = clean("".join(self.parts))
            if text:
                self.blocks_found.append((self.active, text))
        self.active = None
        self.parts.clear()
    def handle_starttag(self, tag, attrs):
        terminal = tag.split(":")[-1]
        if terminal in self.hidden:
            self.ignore.append(terminal)
        elif not self.ignore and terminal in self.blocks:
            self.flush()
            self.active = terminal
        elif self.active and not self.ignore and terminal in {"br", "hr"}:
            self.parts.append(" ")
    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)
    def handle_endtag(self, tag):
        terminal = tag.split(":")[-1]
        if self.ignore:
            if terminal == self.ignore[-1]:
                self.ignore.pop()
        elif terminal == self.active:
            self.flush()
    def handle_data(self, data):
        if self.active and not self.ignore:
            self.parts.append(data)

def local_file(path):
    st = path.lstat()
    return stat.S_ISREG(st.st_mode) and not (getattr(st, "st_file_attributes", 0) & 0x400)

def identity(z):
    infos = z.infolist()
    if len(infos) > MAX_ENTRIES or len(infos) != len({i.filename for i in infos}):
        raise ValueError("archive_layout")
    container = xml(z, "META-INF/container.xml")
    opf = member_name("", container.find(".//{*}rootfile").attrib["full-path"])
    book = xml(z, opf)
    meta = book.find("./{*}metadata")
    dc = "{http://purl.org/dc/elements/1.1/}"
    title = next((txt for entry in meta.findall("./" + dc + "title")
                if (txt := clean("".join(entry.itertext()))) and len(txt) <= 256), None)
    if not title:
        raise ValueError("missing_title")
    authors = []
    for creator in meta.findall("./" + dc + "creator"):
        name = clean("".join(creator.itertext()))
        identity_id = creator.get("id")
        direct = creator.get("{http://www.idpf.org/2007/opf}role")
        roles = [direct] if direct else []
        if identity_id:
            roles += [clean("".join(e.itertext())) for e in meta.findall("./{*}meta")
                      if e.get("refines") == "#" + identity_id and e.get("property") == "role"]
        if (not roles or set(roles) == {"aut"}) and name and len(name) <= 160 and name not in authors:
            authors.append(name)
    authors.sort()
    # A multi-author work can be cited, but never implies an individually authored lens.
    author = "; ".join(authors) if len("; ".join(authors)) <= 256 else None
    return opf, book, title, author, authors

def check_file(path):
    if not local_file(path) or path.stat().st_size > MAX_ARCHIVE:
        raise ValueError("archive_budget")

def iter_book(path, source_id):
    check_file(path)
    with ZipFile(path) as z:
        opf, book, title, author, authors = identity(z)
        yield {"id":source_id,"kind":"book","title":title,**({"author":author} if author else {})}, authors
        manifest = {}
        for item in book.findall("./{*}manifest/{*}item"):
            if item.get("media-type") in {"application/xhtml+xml", "text/html"}:
                manifest[item.attrib["id"]] = item.attrib["href"]
        refs = book.findall("./{*}spine/{*}itemref")
        if len(refs) > MAX_CHAPTERS:
            raise ValueError("chapter_budget")
        content_bytes = 0
        found_chapter = False
        seen = set()
        for page, ref in enumerate(refs, 1):
            href = manifest.get(ref.get("idref"))
            if not href or ref.get("linear") == "no":
                continue
            name = member_name(posixpath.dirname(opf), href)
            if name in seen:
                continue
            seen.add(name)
            content_bytes += z.getinfo(name).file_size
            if content_bytes > MAX_CONTENT:
                raise ValueError("book_budget")
            chapter = Chapter()
            chapter.feed(read_member(z, name, MAX_MEMBER))
            chapter.close()
            chapter.flush()
            locator = next((t for tag, t in chapter.blocks_found if tag in {"h1", "h2", "h3"} and len(t) <= 160), None)
            for index, (tag, text) in enumerate(chapter.blocks_found, 1):
                if tag not in {"p", "li", "blockquote"}:
                    continue
                found_chapter = True
                if len(text) > MAX_PARAGRAPH:
                    # Only quote complete paragraphs; do not cut a qualifier or invent one.
                    continue
                yield page, index, locator, text
        if not found_chapter:
            raise ValueError("no_text")

def source(path, source_id, terms):
    book = iter_book(path, source_id)
    with closing(book):
        metadata, _ = next(book)
        passages = []
        for page, index, locator, text in book:
            if not (score := len(terms & words(text))):
                continue
            passage = {"id": f"{page}.{index}", "text": text}
            if locator:
                passage["locator"] = locator
            quality = (score, -page, -index, passage)
            if len(passages) < MAX_PASSAGES:
                heapq.heappush(passages, quality)
            elif quality > passages[0]:
                heapq.heapreplace(passages, quality)
        return {**metadata,"passages":[p for _, _, _, p in sorted(passages, key=lambda item: (-item[1], -item[2]))]}

def read_library(root, request):
    if not root.is_absolute() or root.resolve() != root or not root.is_dir():
        raise ValueError("invalid_root")
    entries = []
    for entry in root.iterdir():
        if entry.suffix.casefold() == ".epub":
            entries.append(entry)
            if len(entries) > MAX_FILES:
                raise ValueError("library_budget")
    entries.sort(key=lambda x: (x.name.casefold(), x.name))
    from zipfile import BadZipFile
    unavailable = (OSError, ValueError, KeyError, AttributeError, RuntimeError,
                   ET.ParseError, UnicodeError, BadZipFile, NotImplementedError)
    mode = request.get("mode")
    selected = request.get("lens")
    if mode == "lenses" or (selected and selected != "local-books"):
        groups = {}
        for entry in entries:
            try:
                check_file(entry)
                with ZipFile(entry) as z:
                    _, _, title, _, authors = identity(z)
                if len(authors) == 1:
                    author = unicodedata.normalize("NFC", authors[0])
                    by_title = groups.setdefault(author, {})
                    by_title.setdefault(unicodedata.normalize("NFC", title).casefold(), entry)
            except unavailable:
                continue
        # Do not guess author aliases, merge coauthors, or count duplicate editions as more works.
        lenses = {"local-books": {"id":"local-books","kind":"curated_library","workCount":None}}
        author_entries = {}
        for author, works in sorted(groups.items()):
            if len(works) < 2:
                continue
            lens_id = "books-author-" + hashlib.sha256(author.encode("utf-8")).hexdigest()
            lenses[lens_id] = {"id":lens_id,"author":author,"kind":"works_inspired","workCount":len(works)}
            author_entries[lens_id] = list(works.values())
        if mode == "lenses":
            return {"lenses":list(lenses.values())}
        if selected not in author_entries:
            return {"unknown":True}
        entries = author_entries[selected]
    terms = set().union(*(words(term) for term in request["terms"]))
    sources = {}
    for entry in entries:
        source_id = "epub-" + hashlib.sha256(entry.name.encode("utf-8")).hexdigest()
        try:
            sources[source_id] = source(entry, source_id, terms)
        except unavailable:
            sources[source_id] = None
    return {"sources":sources}

if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.read(32000).decode("utf-8"))
        result = read_library(Path(sys.argv[1]), request)
    except Exception:
        # No raw path, query, text, parser exception or partial data on stderr.
        print('{"error":"library_unavailable"}')
        sys.exit(2)
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")))