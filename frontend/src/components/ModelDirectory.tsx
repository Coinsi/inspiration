import { useState } from "react";
import { modalityNames } from "./ModelCapabilitySummary";
import { SelectField } from "./ui/select-field";
import { Modal } from "./ui/modal";
import { SearchField } from "./ui/search-field";
import { Button } from "./ui/button";
import type { ModelListItem } from "@/lib/model-connection";

// Suggestions make adding familiar IDs easier; they are not capability verification.
export function modelSuggestion(id: string) {
  const code = id.toLowerCase();
  if (/gpt-image|dall-e/.test(code))
    return { modality: "image", protocol: "gpt_image" };
  if (/seedream/.test(code))
    return { modality: "image", protocol: "ark_image" };
  if (/seedance/.test(code))
    return { modality: "video", protocol: "ark_video" };
  if (/^sora/.test(code))
    return { modality: "video", protocol: "openai_video" };
  if (/hailuo/.test(code))
    return { modality: "video", protocol: "minimax_video" };
  if (
    !/audio|image|embed|tts|realtime|whisper/.test(code) &&
    /^(gpt-|claude-|deepseek-|qwen|o[134](?:-|$))/.test(code)
  )
    return { modality: "text", protocol: "cloud_llm" };
  return { modality: "", protocol: "" };
}

const purposes = { text: "文字对话", image: "图片生成", video: "视频生成" };

export function ModelDirectory({
  open,
  name,
  models,
  added,
  truncated,
  close,
  select,
  manual,
  addMany,
  busy,
  error,
}: {
  open: boolean;
  name: string;
  models: ModelListItem[];
  added: { model: string; modality: string }[];
  truncated: boolean;
  close: () => void;
  select: (code: string, modality: string) => void;
  manual: () => void;
  addMany: (items: {code: string; modality: string}[]) => void;
  busy: boolean;
  error?: string;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const term = query.trim().toLowerCase();
  const matches = models.filter((model) =>
    (model.id + " " + (model.name ?? "")).toLowerCase().includes(term),
  );
  const documentedCount = matches.filter((model) => model.source === "documentation").length;
  return (
    <Modal open={open} title={`选择模型 · ${name}`} width={680} onClose={() => { if (!busy) close(); }}>
      <div className="service-model-picker">
        <p>勾选模型，选择要添加的用途。</p>
        <SearchField
          label="搜索服务模型"
          value={query}
          onValueChange={setQuery}
          placeholder="搜索模型名称或编号"
        />
        <div className="service-model-picker-count" role="status">
          {documentedCount
            ? `接口返回 ${matches.length - documentedCount} 个 · 官方文档 ${documentedCount} 个`
            : `${matches.length} 个模型`} · 此服务已添加{" "}
          {models.filter((model) => added.some(item => item.model === model.id)).length} 个
          {truncated ? " · 目录仅显示前1000项" : ""}
        </div>
        <div className="service-model-picker-list">
          {matches.map((model) => {
            const id = model.id;
            const supported = Object.entries(purposes).filter(([kind]) => !model.outputs?.length || model.outputs.includes(kind));
            const available = supported.filter(([kind]) => !added.some(item => item.model === id && item.modality === kind));
            const installed = supported.length > 0 && available.length === 0;
            const suggested = modelSuggestion(id).modality;
            const type = available.length === 1 ? available[0][0] : available.some(([kind]) => kind === suggested) ? suggested : "";
            const checked = Object.prototype.hasOwnProperty.call(selected, id);
            return (
              <div key={id} className="model-directory-row">
                <label className="flex items-center gap-3 min-w-0 flex-1">
                  <input type="checkbox" aria-label={`选择 ${id}`} disabled={!available.length || busy} checked={installed || checked} onChange={e => setSelected(current => { if (e.target.checked) return {...current, [id]: type}; const next = {...current}; delete next[id]; return next; })} />
                  <span className="min-w-0">
                    <strong className="break-all">{id}</strong>
                    <small>
                      {model.source === "documentation" && "官方文档 · "}
                      {model.inputs?.length ? "输入 " + model.inputs.map(k => modalityNames[k] ?? k).join("、") + " · " : ""}
                      {model.outputs?.length ? "输出 " + model.outputs.map(k => modalityNames[k] ?? k).join("、") : "输出类型待确认"}
                      {installed ? " · 已添加" : !supported.length ? " · 暂无可配置用途" : ""}
                    </small>
                    {model.note && <small>{model.note}</small>}
                  </span>
                </label>
                {checked && available.length > 0 && <SelectField disabled={busy} label={`${id} 用途`} value={selected[id]}
                  options={[{value: "", label: "选择用途", disabled: true}, ...available.map(([value, label]) => ({value, label}))]}
                  onChange={value => setSelected(current => ({...current, [id]: value}))} />}
                {available.length > 0 && <button type="button" disabled={busy} onClick={() => select(id, type)}>单独配置</button>}
              </div>
            );
          })}
          {!matches.length && (
            <p className="service-model-picker-empty">
              {models.length
                ? "没有匹配的模型，试试其他名称。"
                : "服务没有返回模型，可手动填写已开通的模型编号。"}
            </p>
          )}
        </div>
        {error && <p role="alert" className="text-danger">{error}</p>}
        <footer>
          <span>目录中的模型不一定都已开通，实际可用性以服务返回为准。</span>
          <Button disabled={busy} variant="outline" onClick={manual}>
            手动添加
          </Button>
          <Button disabled={busy || !Object.keys(selected).length || Object.values(selected).some(value => !value) || Object.keys(selected).length > 100} onClick={() => addMany(Object.entries(selected).map(([code, modality]) => ({code, modality})))}>{busy ? "添加中…" : `添加已选模型（${Object.keys(selected).length}）`}</Button>
        </footer>
      </div>
    </Modal>
  );
}
