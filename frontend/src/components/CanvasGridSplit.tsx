import { useI18n } from "@/lib/i18n";

import { StudioSelect } from "@/components/ui/studio-select";
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Grid2X2, Loader2, Check } from "lucide-react";
import { api, blobUrl, type Generation } from "@/lib/api";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";

export function CanvasGridSplit({
  projectId,
  source,
  label,
  available,
  onClose,
  onInsert,
}: {
  projectId: string;
  source: Generation;
  label: string;
  available: number;
  onClose: () => void;
  onInsert: (items: Generation[], columns: number) => void;
}) {
  const { t: uiText } = useI18n();
  const cache = useQueryClient();
  const [rows, setRows] = useState(2),
    [columns, setColumns] = useState(2);
  const [cells, setCells] = useState([0, 1, 2, 3]);
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [imageError, setImageError] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(""),
    [result, setResult] = useState<Generation[] | null>(null);
  const request = useRef({ signature: "", key: "" });
  const pending = useRef(false);
  function configure(r: number, c: number) {
    setRows(r);
    setColumns(c);
    setCells(Array.from({ length: r * c }, (_, i) => i));
    setError("");
  }
  const invalid =
    !size ||
    imageError ||
    rows * columns < 2 ||
    !cells.length ||
    cells.length > available ||
    size.width < columns ||
    size.height < rows ||
    size.width * size.height > 40_000_000 ||
    Math.max(size.width, size.height) > 8192;
  async function split() {
    if (pending.current || invalid) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const options = {
        rows,
        columns,
        cells: [...cells].sort((a, b) => a - b),
      };
      const signature = JSON.stringify(options);
      if (request.current.signature !== signature)
        request.current = { signature, key: crypto.randomUUID() };
      const items =
        result ||
        (await api.post<Generation[]>(
          `/projects/${projectId}/generations/${source.id}/grid-split`,
          { ...options, request_key: request.current.key },
        ));
      setResult(items);
      void cache.invalidateQueries({
        queryKey: ["gens", source.target_type, source.target_id],
      });
      onInsert(items, columns);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={uiText("canvas:splitTheImage")}
      width={1060}
      onClose={() => {
        if (!pending.current) onClose();
      }}
    >
      <div className="canvas-grid-tool">
        <section className="canvas-grid-preview">
          <div
            className="canvas-grid-stage"
            style={{
              aspectRatio: size ? `${size.width}/${size.height}` : "16/9",
              maxWidth: size
                ? `calc(56vh * ${size.width / size.height})`
                : undefined,
            }}
          >
            <img
              src={blobUrl(projectId, source.output_blob_hash!)}
              alt={uiText("canvas:splitTheOriginalImage")}
              draggable={false}
              onLoad={(e) => {
                setSize({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                });
                setImageError(false);
              }}
              onError={() => setImageError(true)}
            />
            {size && !imageError && (
              <div
                className="canvas-grid-overlay"
                style={{
                  gridTemplateColumns: `repeat(${columns},1fr)`,
                  gridTemplateRows: `repeat(${rows},1fr)`,
                }}
              >
                {Array.from({ length: rows * columns }, (_, i) => (
                  <button
                    key={i}
                    type="button"
                    aria-label={uiText("canvas:rowValueColumnValue2", { value: Math.floor(i / columns) + 1, value2: (i % columns) + 1 })}
                    aria-pressed={cells.includes(i)}
                    disabled={busy || !!result}
                    onClick={() =>
                      setCells((previous) =>
                        previous.includes(i)
                          ? previous.filter((v) => v !== i)
                          : [...previous, i],
                      )
                    }
                  >
                    <span>
                      {String(i + 1).padStart(2, "0")}
                      {cells.includes(i) && <Check size={12} />}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {!size && !imageError && (
              <div className="canvas-grid-loading" role="status">
                <Loader2 className="animate-spin" />{uiText("canvas:readingTheOriginalImage")}</div>
            )}
          </div>
          {imageError && <p role="alert">{uiText("canvas:theOriginalImageReadingFailedPleaseCloseTheApplication")}</p>}
          <p className="canvas-grid-caption">{uiText("canvas:clickOnTheScreenToSelectTheCellsYou")}</p>
        </section>
        <section className="canvas-grid-options">
          <div className="canvas-tool-eyebrow">
            <Grid2X2 size={16} />{uiText("canvas:splitIntoGrids")}</div>
          <h3>{uiText("canvas:oneImageMultipleCreativeStartingPoints")}</h3>
          <p>{uiText("canvas:suitableForStoryboardPuzzlesCharacterSettingsAndMultiAngle")}</p>
          <div className="canvas-grid-presets">
            {[
              [1, 2],
              [2, 2],
              [3, 3],
              [4, 4],
            ].map(([r, c]) => (
              <button
                key={`${r}-${c}`}
                disabled={busy || !!result}
                aria-pressed={rows === r && columns === c}
                onClick={() => configure(r, c)}
              >
                {r} × {c}
              </button>
            ))}
          </div>
          <div className="canvas-grid-dimensions">
            <label>{uiText("canvas:rows")}<StudioSelect
                aria-label={uiText("canvas:numberOfLinesToSplit")}
                value={rows}
                disabled={busy || !!result}
                onValueChange={(selectedValue) =>
                  configure(Number(selectedValue), columns)
                }
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </StudioSelect>
            </label>
            <label>{uiText("canvas:numberOfColumns")}<StudioSelect
                aria-label={uiText("canvas:splitTheNumberOfColumns")}
                value={columns}
                disabled={busy || !!result}
                onValueChange={(selectedValue) =>
                  configure(rows, Number(selectedValue))
                }
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </StudioSelect>
            </label>
          </div>
          <div className="canvas-grid-summary">
            <strong>{uiText("canvas:selectedLength", { length: cells.length })}{rows * columns}{uiText("canvas:panels")}</strong>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !!result}
              onClick={() =>
                setCells(
                  cells.length === rows * columns
                    ? []
                    : Array.from({ length: rows * columns }, (_, i) => i),
                )
              }
            >
              {cells.length === rows * columns ? uiText("assets.unselectAll") : uiText("canvas:selectAll")}
            </Button>
          </div>
          <p className="canvas-grid-source">{uiText("canvas:sourceLabel", { label })}{size && (
              <>
                <br />{uiText("canvas:originalImageWidthHeightApproximately1CellPerUnit", { width: size.width, height: size.height })}{Math.floor(size.width / columns)} ×{" "}
                {Math.floor(size.height / rows)}
              </>
            )}
          </p>
          <p>{uiText("canvas:theResultsWillBeSavedInTheOriginalObjectS")}</p>
          {rows * columns < 2 && <p role="alert">{uiText("canvas:splitIntoAtLeastTwoPanels")}</p>}
          {cells.length > available && (
            <p role="alert">{uiText("canvas:thereAreStillAvailableNodePositionsLeftOnTheCanvas", { available })}</p>
          )}
          {size &&
            (size.width * size.height > 40_000_000 ||
              Math.max(size.width, size.height) > 8192) && (
              <p role="alert">{uiText("canvas:supportsImagesWithAMaximumSizeOf8192Pixels")}</p>
            )}
          {error && (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
          <Button
            className="w-full"
            disabled={busy || invalid}
            onClick={() => void split()}
          >
            {busy ? (
              <>
                <Loader2 size={16} className="animate-spin" />{uiText("canvas:splittingAndSaving")}</>
            ) : result ? (
              uiText("canvas:replaceIntoTheCanvas")
            ) : (
              uiText("canvas:splitAndPlaceIntoLengthCanvasPieces", { length: cells.length })
            )}
          </Button>
        </section>
      </div>
    </Modal>
  );
}
