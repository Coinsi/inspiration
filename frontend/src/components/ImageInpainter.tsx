
import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, blobUrl, type Generation } from "@/lib/api";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { GenerationModelSelect } from "./GenerationModelSelect";
import { submitImageEdit } from "@/lib/image-edit-request";
import { useImageEditModel } from "./useImageEditModel";
import { useI18n } from "@/lib/i18n";

type Stroke = { points: [number, number][]; radius: number; erase: boolean };
export function ImageInpainter({
  projectId,
  generation,
  provider: initialProvider,
  onClose,
  onJob,
}: {
  projectId: string;
  generation: Generation;
  provider: string;
  onClose: () => void;
  onJob: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const model = useImageEditModel(projectId, initialProvider, "inpaint");
  const provider = model.provider;
  const [size, setSize] = useState<[number, number] | null>(null);
  const [failed, setFailed] = useState(false);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [redo, setRedo] = useState<Stroke[]>([]);
  const [radius, setRadius] = useState(0.04);
  const [erase, setErase] = useState(false);
  const [prompt, setPrompt] = useState("");
  const painting = useRef(false);
  const estimate = useQuery({
    queryKey: ["inpaint-estimate", projectId, generation.id, provider],
    enabled: model.supported,
    queryFn: () =>
      api.post<{ points: number }>(
        `/projects/${projectId}/${generation.target_type}s/${generation.target_id}/estimate`,
        {
          provider,
          count: 1,
          use_references: false,
          source_generation_id: generation.id,
        },
      ),
  });
  const save = useMutation({
    mutationFn: () => submitImageEdit(
      `/projects/${projectId}/generations/${generation.id}/inpaint`,
      { provider, prompt, strokes },
    ),
    onSuccess: (job) => {
      onJob(job.id);
      onClose();
    },
  });
  const point = (e: React.PointerEvent<SVGSVGElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    ];
  };
  const busy = save.isPending;
  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={uiText("assets:editSelectedRegion")}
      width={960}
    >
      <p className="mb-3 text-xs text-muted-foreground">
        {uiText("assets:paintTheRegionToChangeAiMayAlterNearbyDetails")}
      </p>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={erase ? "ghost" : "default"}
          disabled={busy}
          onClick={() => setErase(false)}
        >
          {uiText("assets:brush")}
        </Button>
        <Button
          size="sm"
          variant={erase ? "default" : "ghost"}
          disabled={busy}
          onClick={() => setErase(true)}
        >
          {uiText("assets:eraseSelection")}
        </Button>
        <label className="flex items-center gap-2 text-xs">
          {uiText("assets:brushSize")}
          <input
            aria-label={uiText("assets:brushSize")}
            type="range"
            min="0.005"
            max="0.15"
            step="0.005"
            value={radius}
            disabled={busy}
            onChange={(e) => setRadius(Number(e.target.value))}
          />
        </label>
        <Button
          size="sm"
          variant="ghost"
          disabled={!strokes.length || busy}
          onClick={() => {
            setRedo([...redo, strokes[strokes.length - 1]]);
            setStrokes(strokes.slice(0, -1));
          }}
        >
          {uiText("assets:undoStroke")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!redo.length || busy}
          onClick={() => {
            setStrokes([...strokes, redo[redo.length - 1]]);
            setRedo(redo.slice(0, -1));
          }}
        >
          {uiText("assets:redoStroke")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!strokes.length || busy}
          onClick={() => {
            setStrokes([]);
            setRedo([]);
          }}
        >
          {uiText("assets:clear")}
        </Button>
      </div>
      <div className="mx-auto max-w-[760px] overflow-hidden rounded-lg border bg-elevated">
        <div className="relative">
          <img
            src={blobUrl(projectId, generation.output_blob_hash!)}
            alt={uiText("assets:originalForMaskedEdit")}
            className="block w-full"
            draggable={false}
            onLoad={(e) =>
              setSize([
                e.currentTarget.naturalWidth,
                e.currentTarget.naturalHeight,
              ])
            }
            onError={() => setFailed(true)}
          />
          {size && (
            <svg
              aria-label={uiText("assets:paintEditRegion")}
              role="img"
              viewBox={`0 0 ${size[0]} ${size[1]}`}
              className="absolute inset-0 h-full w-full touch-none cursor-crosshair"
              onPointerDown={(e) => {
                if (busy || strokes.length >= 100 || e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                painting.current = true;
                setStrokes([...strokes, { points: [point(e)], radius, erase }]);
                setRedo([]);
              }}
              onPointerMove={(e) => {
                if (!painting.current) return;
                const p = point(e);
                setStrokes((s) =>
                  s.map((v, i) =>
                    i === s.length - 1 && v.points.length < 2000
                      ? { ...v, points: [...v.points, p] }
                      : v,
                  ),
                );
              }}
              onPointerUp={() => {
                painting.current = false;
              }}
              onPointerCancel={() => {
                painting.current = false;
              }}
              onLostPointerCapture={() => {
                painting.current = false;
              }}
            >
              <defs>
                <mask id="inpaint-selection">
                  <rect width="100%" height="100%" fill="black" />
                  {strokes.map((s, i) => (
                    <g
                      key={i}
                      fill={s.erase ? "black" : "white"}
                      stroke={s.erase ? "black" : "white"}
                      strokeWidth={s.radius * Math.min(...size) * 2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline
                        fill="none"
                        points={s.points
                          .map(
                            ([x, y]) =>
                              `${x * (size[0] - 1)},${y * (size[1] - 1)}`,
                          )
                          .join(" ")}
                      />
                      <circle
                        stroke="none"
                        cx={s.points[0][0] * (size[0] - 1)}
                        cy={s.points[0][1] * (size[1] - 1)}
                        r={s.radius * Math.min(...size)}
                      />
                    </g>
                  ))}
                </mask>
              </defs>
              <rect
                width="100%"
                height="100%"
                fill="#e6b85c"
                fillOpacity="0.6"
                mask="url(#inpaint-selection)"
              />
            </svg>
          )}
        </div>
      </div>
      <label className="mt-4 block text-sm">
        {uiText("assets:editInstruction")}
        <textarea
          aria-label={uiText("assets:editInstruction")}
          rows={3}
          maxLength={8000}
          value={prompt}
          disabled={busy}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={
            uiText("assets:describeTheChangeWithinTheSelection")
          }
          className="mt-1 w-full rounded-md border bg-bg p-2"
        />
      </label>
      {(failed || save.error || estimate.error) && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {failed
            ? uiText("assets:imageFailedToLoad")
            : (save.error || estimate.error)?.message}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground">
          {model.message || (uiText("assets:label1NewVariantEstimatedValuePoints", { value: estimate.data?.points ?? "…" }))}
        </span>
        <GenerationModelSelect models={model.models} value={model.value} onChange={model.select} defaultProvider={model.defaultProvider} disabled={busy}>
          <Button
            disabled={
              busy ||
              !model.supported ||
              !size ||
              failed ||
              !strokes.some((s) => !s.erase) ||
              !prompt.trim() ||
              !estimate.data
            }
            onClick={() => save.mutate()}
          >
            {busy
              ? uiText("assets:submitting")
              : uiText("assets:generateMaskedEdit")}
          </Button>
        </GenerationModelSelect>
      </div>
    </Modal>
  );
}
