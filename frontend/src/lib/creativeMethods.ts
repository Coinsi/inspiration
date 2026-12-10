import { connectionClient } from "./agentClients";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export type MethodMode = "studio" | "external";
export type CreativeMethod = {
  id: string;
  name: string;
  description: string;
  input: string;
  output: string;
  target: "shot" | "asset" | null;
  minimum: number;
  revision: number;
  goal: string;
  instructions: string;
  required_tools: string[];
  example: {
    edit_row?: number;
    title: string;
    context: string;
    rows: [string, string][];
    result: string;
    before: string;
    after: string;
  };
};

export function useCreativeMethods(enabled = true) {
  return useQuery({
    queryKey: ["creative-methods"],
    queryFn: () => api.get<CreativeMethod[]>("/creative-methods"),
    enabled,
    staleTime: 60_000,
  });
}

export function methodIntent(search: URLSearchParams): { slug: string; mode: MethodMode } | null {
  const slug = search.get("method");
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return null;
  return { slug, mode: search.get("via") === "external" ? "external" : "studio" };
}

export function methodPicker(slug: string, mode: MethodMode) {
  return `/projects?${new URLSearchParams({ method: slug, via: mode })}`;
}

export function clientSuffix(value: string | null) {
  return value && connectionClient(value).id === value ? `&client=${value}` : "";
}

export function projectMethod(project: string, slug: string, mode: MethodMode = "studio", client: string | null = null) {
  return `/projects/${encodeURIComponent(project)}/methods/${encodeURIComponent(slug)}?via=${mode}${clientSuffix(client)}`;
}

export function handoffText(
  method: CreativeMethod,
  project: { id: string; name: string },
  goal: string,
  objects: { id: string; label: string }[],
  origin: string,
) {
  return [
    `在 Inspiration 项目「${project.name}」执行「${method.name}」v${method.revision}。`,
    `先调用 check_connection，核对项目 ID 为 ${project.id}。调用 read_creative_method(method_id="${method.id}", revision=${method.revision}) 读取完整步骤。`,
    objects.length
      ? "本次对象（仅限所列范围）\n" +
        objects.map((o) => `- ${method.target} ${o.id} · ${o.label}`).join("\n")
      : "本次只检索项目素材库。",
    `我的要求\n${goal.trim()}`,
    `使用 list_creative_tools 查看参数，再用 invoke_creative_tool 执行。请交回${method.output}。`,
    method.target
      ? `每条修改单独提交待审阅提议；同一条重试复用 request_key。把 ${origin} 和返回的 review_path 拼成审阅链接。等我批准，再用 read_creative_run 核实状态。`
      : "在回复中给出可核对的片段和时间码。",
  ].join("\n\n");
}
