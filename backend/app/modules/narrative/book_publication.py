"""Write final chapters into one transaction. They become visible together on commit."""

import codecs
import io
import uuid
from contextlib import contextmanager
from pathlib import PurePosixPath

from psycopg import sql

from app.adapters.contracts import parser_registry
from app.adapters.parser.books import epub_rows
from app.adapters.parser.markdown import HEADING_RE
from app.adapters.parser.txt import CHAPTER_RE
from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.modules.narrative import service


def _encoding(file):
    bom = file.read(3)
    file.seek(0)
    if bom.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return "utf-16", "strict"
    for name in ("utf-8-sig", "gb18030", "gbk", "big5"):
        decoder = codecs.getincrementaldecoder(name)()
        try:
            while chunk := file.read(256 * 1024):
                decoder.decode(chunk)
            decoder.decode(b"", final=True)
            return name, "strict"
        except UnicodeDecodeError:
            continue
        finally:
            file.seek(0)
    return "utf-8", "replace"


def _text_rows(lines, markdown):
    title, body, ordinal = None, [], 0
    for line in lines:
        line = line.rstrip("\r\n")
        match = HEADING_RE.match(line) if markdown else CHAPTER_RE.match(line)
        if match:
            if title is not None or any(part.strip() for part in body):
                ordinal += 1
                yield str(ordinal), title, "\n".join(body).strip()
            title, body = (match[2] if markdown else line).strip(), []
        else:
            body.append(line)
    if title is not None or body:
        yield str(ordinal + 1), title, "\n".join(body).strip()


@contextmanager
def read_book(fmt, filename, file):
    if fmt == "epub":
        with epub_rows(file) as (title, rows):
            yield (title.strip() or PurePosixPath(filename).stem or "未命名小说")[:255], rows
    elif fmt in ("txt", "markdown"):
        from itertools import chain

        name, errors = _encoding(file)
        reader = io.TextIOWrapper(file, encoding=name, errors=errors)
        try:
            first = next((line for line in reader if line.strip()), "")
            heading = HEADING_RE.match(first) if fmt == "markdown" else None
            title = heading[2].strip() if heading and heading[1] == "#" else ""
            lines = reader if title else chain([first], reader)
            yield (
                (title or PurePosixPath(filename).stem or "未命名小说")[:255],
                _text_rows(lines, fmt == "markdown"),
            )
        finally:
            reader.detach()
    else:
        _, doc = service.parse_book_file(parser_registry.create(fmt), filename, file)
        yield doc.title, ((str(ch.ordinal), ch.title, ch.content) for ch in doc.chapters)


def write_chapters(db, novel_id, rows, progress):
    connection = db.connection()
    schema = (connection.get_execution_options().get("schema_translate_map") or {}).get(None)
    table = sql.Identifier(schema, "chapter") if schema else sql.Identifier("chapter")
    query = sql.SQL("COPY {} (id, novel_id, ordinal, title, content) FROM STDIN").format(table)
    count = 0
    readable = False
    with connection.connection.driver_connection.cursor() as cursor, cursor.copy(query) as copy:
        for count, (key, title, content) in enumerate(rows, 1):
            if count % 128 == 0:
                progress(count)
            if not readable and content.strip():
                readable = True
            copy.write_row(
                (
                    uuid.uuid5(novel_id, key),
                    novel_id,
                    count,
                    title[:255] if title else None,
                    content,
                )
            )
        if not readable:
            raise CapabilityUnsupported(msg('narrative.theFileContainsNoTextToImport'))
    return count
