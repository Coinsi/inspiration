"""Read book text in document order. Embedded images and external links are never opened."""

import io
import multiprocessing
import posixpath
import re
from collections import deque
from concurrent.futures import ProcessPoolExecutor
from contextlib import contextmanager
from urllib.parse import unquote
from zipfile import BadZipFile, ZipFile

from defusedxml import ElementTree as XML
from defusedxml.common import DefusedXmlException

from app.adapters.contracts import Chapter, NovelDocument, NovelParser, parser_registry
from app.adapters.parser.txt import CHAPTER_RE, TxtParser
from app.core.errors import CapabilityUnsupported
from app.core.localization import msg

MAX_XML = 32 * 1024 * 1024
MAX_BOOK = 128 * 1024 * 1024


def _xml(book, path):
    entry = book.getinfo(path)
    if entry.file_size > MAX_XML or entry.flag_bits & 1:
        raise CapabilityUnsupported(msg('adapters.theFileIsTooLargeOrEncryptedPleaseExportAn'))
    return XML.fromstring(book.read(entry))


def _tag(node):
    return node.tag.rsplit("}", 1)[-1]


def _chapters(rows):
    chapters, lines, heading = [], [], None
    for title, text in rows:
        if title:
            if heading or lines:
                chapters.append(
                    Chapter(ordinal=len(chapters) + 1, title=heading, content="\n\n".join(lines))
                )
            heading, lines = text, []
        elif text:
            lines.append(text)
    if heading or lines:
        chapters.append(
            Chapter(ordinal=len(chapters) + 1, title=heading, content="\n\n".join(lines))
        )
    return chapters


def _check_archive(book):
    entries = book.infolist()
    if len(entries) > 20000 or sum(i.file_size for i in entries) > MAX_BOOK:
        raise CapabilityUnsupported(msg('adapters.theUncompressedBookIsTooLargePleaseImportIt'))


class ZippedBook(NovelParser):
    def parse(self, file):
        return self.parse_with_progress(file, None)

    def parse_with_progress(self, file, progress):
        try:
            with ZipFile(file) as book:
                _check_archive(book)
                doc = self.document(book, progress)
                if not any(c.content.strip() for c in doc.chapters):
                    raise CapabilityUnsupported(
                        msg("adapters.theFileContainsNoReadableTextPleaseExportIt")
                    )
                return doc
        except (
            BadZipFile,
            KeyError,
            XML.ParseError,
            DefusedXmlException,
            ValueError,
            RuntimeError,
            OSError,
            NotImplementedError,
        ) as exc:
            raise CapabilityUnsupported(
                msg("adapters.theBookFileIsDamagedEncryptedOrUnsupportedExport")
            ) from exc


@parser_registry.register("docx")
class WordBook(ZippedBook):
    name = "docx"

    def can_handle(self, filename, mime):
        return (
            filename.lower().endswith(".docx")
            or mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )

    def document(self, book, progress):
        root = _xml(book, "word/document.xml")
        styles = {}
        if "word/styles.xml" in book.namelist():
            for s in _xml(book, "word/styles.xml").findall("{*}style"):
                name = s.find("{*}name")
                if name is not None:
                    styles[next((v for k, v in s.attrib.items() if k.endswith("}styleId")), "")] = (
                        next(iter(name.attrib.values()), "")
                    )
        rows, book_title = [], ""
        for p in root.iterfind(".//{*}p"):
            text = "".join(
                n.text or "" if _tag(n) == "t" else "\n" if _tag(n) == "br" else "\t"
                for n in p.iter()
                if _tag(n) in ("t", "br", "tab")
            ).strip()
            if not text:
                continue
            node = p.find("{*}pPr/{*}pStyle")
            style_id = next(iter(node.attrib.values()), "") if node is not None else ""
            style = styles.get(style_id, style_id).lower()
            if not rows and not book_title and style in {"title", "标题"}:
                book_title = text
                continue
            rows.append(
                (
                    bool(CHAPTER_RE.match(text) or re.fullmatch(r"(?:heading|标题)\s*[12]", style)),
                    text,
                )
            )
        return NovelDocument(title=book_title, chapters=_chapters(rows))


def _epub_paragraphs(node):
    tag = _tag(node)
    if tag in ("style", "script", "nav"):
        return
    if tag in ("p", "h1", "h2", "h3", "li", "blockquote") or not len(node):
        text = "".join(node.itertext()).strip()
        if text:
            yield tag in ("h1", "h2") or bool(CHAPTER_RE.fullmatch(text)), text
        return
    if node.text and node.text.strip():
        yield False, node.text.strip()
    for child in node:
        yield from _epub_paragraphs(child)
        if child.tail and child.tail.strip():
            yield False, child.tail.strip()


@parser_registry.register("epub")
class EpubBook(ZippedBook):
    name = "epub"

    def can_handle(self, filename, mime):
        return filename.lower().endswith(".epub") or mime == "application/epub+zip"

    def document(self, book, progress):
        title, paths = _epub_spine(book)
        chapters = []
        for index, path in enumerate(paths):
            if progress:
                progress(index, len(paths))
            for chapter in _read_section(book, path):
                chapter.ordinal = len(chapters) + 1
                chapters.append(chapter)
        return NovelDocument(title=title, chapters=chapters)


def _epub_spine(book):
    container = _xml(book, "META-INF/container.xml")
    package = container.find(".//{*}rootfile")
    if package is None:
        raise ValueError("Missing EPUB package")
    path = package.attrib["full-path"]
    opf = _xml(book, path)
    entries = {i.attrib["id"]: i for i in opf.findall("./{*}manifest/{*}item")}
    paths, size = [], 0
    for item in opf.findall("./{*}spine/{*}itemref"):
        entry = entries[item.attrib["idref"]].attrib
        if item.get("linear") == "no" or "nav" in entry.get("properties", "").split():
            continue
        if entry.get("media-type") not in ("application/xhtml+xml", "text/html"):
            continue
        href = unquote(entry["href"].split("#", 1)[0])
        member = posixpath.normpath(posixpath.join(posixpath.dirname(path), href))
        size += book.getinfo(member).file_size
        if size > MAX_BOOK or len(paths) >= 20000:
            raise CapabilityUnsupported(msg('adapters.theUncompressedBookIsTooLargePleaseImportIt'))
        paths.append(member)
    return opf.findtext("./{*}metadata/{*}title") or "", paths


def _read_section(book, path):
    body = _xml(book, path).find(".//{*}body")
    return _chapters(_epub_paragraphs(body)) if body is not None else []


def _read_epub_group(sections):
    result = []
    for section, data in sections:
        body = XML.fromstring(data).find(".//{*}body")
        if body is not None:
            for part, ch in enumerate(_chapters(_epub_paragraphs(body)), 1):
                result.append((f"{section}.{part}", ch.title, ch.content))
    return result


def _section_groups(book, paths):
    group, size = [], 0
    for section, member in enumerate(paths, 1):
        entry = book.getinfo(member)
        if entry.file_size > MAX_XML or entry.flag_bits & 1:
            raise CapabilityUnsupported(msg('adapters.theFileIsTooLargeOrEncryptedPleaseExportAn'))
        if group and (size + entry.file_size > 1024**2 or len(group) >= 64):
            yield group
            group, size = [], 0
        group.append((section, book.read(entry)))
        size += entry.file_size
    if group:
        yield group


def _epub_rows(book, paths):
    if len(paths) < 256:
        for section, path in enumerate(paths, 1):
            for part, chapter in enumerate(_read_section(book, path), 1):
                yield f"{section}.{part}", chapter.title, chapter.content
        return
    # Keep at most two independent XHTML batches in flight and emit in spine order.
    with ProcessPoolExecutor(
        max_workers=2, mp_context=multiprocessing.get_context("spawn")
    ) as pool:
        pending = deque()
        for batch in _section_groups(book, paths):
            pending.append(pool.submit(_read_epub_group, batch))
            if len(pending) == 2:
                yield from pending.popleft().result()
        for future in pending:
            yield from future.result()


@contextmanager
def epub_rows(file):
    try:
        with ZipFile(file) as book:
            _check_archive(book)
            title, paths = _epub_spine(book)
            rows = _epub_rows(book, paths)
            try:
                yield title, rows
            finally:
                rows.close()
    except (BadZipFile, KeyError, XML.ParseError, DefusedXmlException, NotImplementedError) as exc:
        raise CapabilityUnsupported(
            msg("adapters.theBookFileIsDamagedEncryptedOrUnsupportedExport")
        ) from exc


@parser_registry.register("pdf")
class PdfBook(NovelParser):
    name = "pdf"

    def can_handle(self, filename, mime):
        return filename.lower().endswith(".pdf") or mime == "application/pdf"

    def parse(self, file):
        from pypdf import PdfReader
        from pypdf.errors import PyPdfError

        try:
            reader = PdfReader(file)
            if reader.is_encrypted:
                raise CapabilityUnsupported(
                    msg("adapters.thePdfIsEncryptedPleaseExportTheUnencryptedText")
                )
            if len(reader.pages) > 2000:
                raise CapabilityUnsupported(msg('adapters.thePdfHasTooManyPagesPleaseImportIt'))
            pages, size = [], 0
            for page in reader.pages:
                text = page.extract_text() or ""
                size += len(text)
                if size > MAX_XML:
                    raise CapabilityUnsupported(msg('adapters.thePdfTextIsTooLongSplitTheDocument'))
                pages.append(text)
        except (PyPdfError, ValueError, KeyError, OSError) as exc:
            raise CapabilityUnsupported(
                msg("adapters.unableToReadThisPdfPleaseExportTheText")
            ) from exc
        text = "\n\n".join(pages).strip()
        if not text:
            raise CapabilityUnsupported(
                msg("adapters.thisPdfDoesNotContainExtractableTextPleaseIdentifyThe")
            )
        return TxtParser().parse(io.BytesIO(text.encode()))
