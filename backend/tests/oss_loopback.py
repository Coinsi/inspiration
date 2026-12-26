"""Offline OSS protocol fixture. Only serves synthetic test data on a random loopback port."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from types import SimpleNamespace
from urllib.parse import parse_qs, unquote, urlsplit
from xml.etree import ElementTree


@contextmanager
def serve_oss():
    state = SimpleNamespace(
        requests=[],
        objects={},
        parts={},
        completed=[],
        aborted=[],
        deny=False,
        fail_part=False,
        ignore_range=False,
        types={},
    )

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def reply(self, status, data=b"", **headers):
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("x-oss-request-id", "local-test")
            self.send_header("Connection", "close")
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        def error(self, status, code):
            self.reply(
                status,
                f"<Error><Code>{code}</Code><Message>private details</Message></Error>".encode(),
                **{"Content-Type": "application/xml"},
            )

        def handle_request(self):
            url = urlsplit(self.path)
            params = parse_qs(url.query, keep_blank_values=True)
            key = unquote(url.path).removeprefix("/qa-oss/").lstrip("/")
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            state.requests.append((self.command, url.path, params, self.headers))
            if (
                state.deny
                or not self.headers.get("Authorization", "").startswith("OSS4-HMAC-SHA256")
                or self.headers.get("x-oss-security-token") != "testing-only"
            ):
                return self.error(403, "AccessDenied")
            if url.path.rstrip("/") == "/qa-oss" and "bucketInfo" in params:
                return self.reply(
                    200, b"<BucketInfo><Bucket><Name>qa-oss</Name></Bucket></BucketInfo>"
                )
            if not url.path.startswith("/qa-oss/"):
                return self.error(404, "NoSuchBucket")
            if self.command == "POST" and "uploads" in params:
                state.parts[key] = {}
                state.types[key] = self.headers.get("Content-Type")
                return self.reply(
                    200,
                    (
                        f"<InitiateMultipartUploadResult><Bucket>qa-oss</Bucket><Key>{key}</Key>"
                        "<UploadId>test-upload</UploadId></InitiateMultipartUploadResult>"
                    ).encode(),
                )
            if "uploadId" in params:
                if self.command == "DELETE":
                    state.aborted.append(key)
                    state.parts.pop(key, None)
                    return self.reply(204)
                if self.command == "PUT":
                    part = int(params["partNumber"][0])
                    if state.fail_part:
                        return self.error(403, "AccessDenied")
                    state.parts[key][part] = body
                    return self.reply(200, ETag=f'"part-{part}"')
                if self.command == "POST":
                    parts = [
                        int(item.text) for item in ElementTree.fromstring(body).iter("PartNumber")
                    ]
                    state.objects[key] = b"".join(state.parts[key][i] for i in parts)
                    del state.parts[key]
                    state.completed.append(parts)
                    return self.reply(
                        200,
                        (
                            f"<CompleteMultipartUploadResult><Bucket>qa-oss</Bucket><Key>{key}</Key>"
                            "<ETag>completed</ETag></CompleteMultipartUploadResult>"
                        ).encode(),
                    )
            if self.command == "PUT":
                state.objects[key] = body
                state.types[key] = self.headers.get("Content-Type")
                return self.reply(200, ETag='"test"')
            if self.command == "DELETE":
                state.objects.pop(key, None)
                return self.reply(204)
            if key not in state.objects:
                return self.error(404, "NoSuchKey")
            data = state.objects[key]
            if self.headers.get("Range") and not state.ignore_range:
                first, last = self.headers["Range"].removeprefix("bytes=").split("-", 1)
                start, stop = int(first), min(int(last) + 1 if last else len(data), len(data))
                if start >= stop:
                    return self.error(416, "InvalidRange")
                return self.reply(
                    206,
                    data[start:stop],
                    **{"Content-Range": f"bytes {start}-{stop - 1}/{len(data)}"},
                )
            return self.reply(200, data)

        do_GET = do_POST = do_PUT = do_DELETE = handle_request

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        state.endpoint = f"http://127.0.0.1:{server.server_port}"
        try:
            yield state
        finally:
            server.shutdown()
            thread.join(timeout=5)
