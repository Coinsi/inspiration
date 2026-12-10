#!/usr/bin/env python3
"""Inspiration creative project CLI. Requires Python 3.8+, standard library only."""

import argparse
import getpass
import json
import os
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID


class NoRedirect(HTTPRedirectHandler):
    """A project token belongs to the exact endpoint supplied by its owner."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def web_url(value, project=False):
    parsed = urlsplit(value.strip())
    local = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if not parsed.hostname or not (parsed.scheme == "https" or (local and parsed.scheme == "http")):
        raise ValueError("请输入 HTTPS 地址。本机预览也支持 localhost 或回环地址的 HTTP。")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("请复制不含账号、查询参数或片段的站点或项目地址。")
    if project:
        parts = parsed.path.rstrip("/").split("/")
        if len(parts) != 6 or parts[1:4] != ["api", "v1", "projects"] or parts[-1] != "mcp":
            raise ValueError("请从项目连接页复制完整的 MCP 服务器地址。")
        UUID(parts[4])
    elif parsed.path.strip("/"):
        raise ValueError("--site 需要站点首页地址。")
    return parsed.geturl().rstrip("/")


def request_json(url, payload=None, token=None):
    headers = {"Accept": "application/json"}
    if token:
        headers.update(
            {
                "Authorization": "Bearer " + token,
                "MCP-Protocol-Version": "2025-11-25",
                "Accept": "application/json, text/event-stream",
            }
        )
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = Request(url, data=data, headers=headers)
    with build_opener(NoRedirect()).open(req, timeout=30) as response:
        return json.load(response)


def project_tool(args):
    raw_url = args.endpoint or os.getenv("INSPIRATION_MCP_URL")
    if not raw_url and sys.stdin.isatty():
        raw_url = input("项目 MCP 服务器地址：")
    if not raw_url:
        raise ValueError("请设置 INSPIRATION_MCP_URL 或使用 --endpoint 指定服务器地址。")
    endpoint = web_url(raw_url, project=True)
    token = os.getenv("INSPIRATION_MCP_TOKEN")
    if not token and sys.stdin.isatty():
        token = getpass.getpass("项目令牌（输入时隐藏）：")
    if not token:
        raise ValueError("请在本机设置 INSPIRATION_MCP_TOKEN，或在交互终端按提示输入令牌。")

    name, arguments = "invoke_creative_tool", {}
    if args.command == "check":
        name = "check_connection"
    elif args.command == "tools":
        name = "list_creative_tools"
    elif args.command == "run":
        name, arguments = "read_creative_run", {"run_id": str(args.run_id)}
    elif args.command == "call":
        values = json.loads(Path(args.args_file).read_text(encoding="utf-8-sig"))
        if not isinstance(values, dict):
            raise ValueError("参数文件必须是一个 JSON 对象。")
        arguments = {"tool": args.tool, "arguments": values}
        if args.request_key:
            arguments["request_key"] = str(args.request_key)
    elif args.command == "search":
        arguments = {
            "tool": "library.search",
            "arguments": {"query": args.query, "mode": args.mode},
        }
    else:
        arguments = {"tool": "project.overview", "arguments": {}}
    reply = request_json(
        endpoint,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        },
        token,
    )
    if "error" in reply:
        raise ValueError(reply["error"].get("message", "项目连接请求失败"))
    result = reply["result"]
    if result.get("isError"):
        message = next(
            (part["text"] for part in result.get("content", []) if part.get("type") == "text"),
            "项目操作失败",
        )
        raise ValueError(message)
    return result.get("structuredContent", result.get("content", []))


def main():
    parser = argparse.ArgumentParser(
        description="在终端读取 Inspiration 创作方法、查询项目和提交待审阅提议。"
    )
    parser.add_argument(
        "--site", default=os.getenv("INSPIRATION_URL"), help="Inspiration 站点首页地址"
    )
    parser.add_argument(
        "--endpoint", help="项目连接页提供的服务器地址，也可设置 INSPIRATION_MCP_URL"
    )
    parser.add_argument("--json", action="store_true", help="以 JSON 输出方法目录")
    subs = parser.add_subparsers(dest="command", required=True)
    methods = subs.add_parser("methods", help="查看公开创作方法或指定方法的完整步骤")
    methods.add_argument("slug", nargs="?")
    subs.add_parser("check", help="核对项目名称与编号")
    subs.add_parser("overview", help="读取角色、镜头和剧本概况")
    search = subs.add_parser("search", help="在项目素材库里检索片段")
    search.add_argument("query", help="想找的画面")
    search.add_argument("--mode", choices=["semantic", "annotated"], default="semantic")
    subs.add_parser("tools", help="列出可用项目工具和参数格式")
    call = subs.add_parser("call", help="运行项目工具，写入提议交由网页审阅")
    call.add_argument("tool")
    call.add_argument("--args-file", required=True, help="UTF-8 JSON 参数文件")
    call.add_argument("--request-key", type=UUID, help="写入时必填，同一提议重试沿用此 UUID")
    run = subs.add_parser("run", help="读取已提交提议的状态")
    run.add_argument("run_id", type=UUID)
    args = parser.parse_args()
    if args.command == "methods":
        if not args.site:
            parser.error("请使用 --site 或 INSPIRATION_URL 指定公开站点。")
        url = web_url(args.site) + "/api/v1/creative-methods"
        result = request_json(url + ("/" + quote(args.slug, safe="") if args.slug else ""))
        if not args.slug and not args.json:
            for item in result:
                print("{:<20} {}".format(item["id"], item["name"]))
            return
    else:
        result = project_tool(args)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    # Keep piped method names and JSON interoperable with other tools on Windows.
    if not sys.stdout.isatty() and not os.environ.get("PYTHONIOENCODING"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        main()
    except HTTPError as error:
        hints = {
            401: "项目令牌无效或已停用。",
            403: "当前连接无权访问这个项目。",
            404: "请核对地址和方法编号。",
        }
        sys.exit(
            "HTTP {} · {}".format(error.code, hints.get(error.code, "请核对站点或项目连接地址。"))
        )
    except (OSError, ValueError, KeyError, URLError, EOFError) as error:
        sys.exit("Inspiration CLI · " + str(error))
    except KeyboardInterrupt:
        sys.exit(130)
