import { useI18n } from "@/lib/i18n";

import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "@/lib/api";
import { assetChoices } from "@/lib/assetChoices";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

type Candidate = { id: string; name: string; code: string; summary?: string };
export type AssetMatch = {
  name: string;
  index?: number;
  kind?: string;
  manual?: boolean;
  saved_assets?: number;
  candidates: Candidate[];
};

export function assetMatch(error: Error): AssetMatch | null {
  const detail =
    error instanceof ApiError
      ? (error.detail as Partial<AssetMatch> | null)
      : null;
  return detail &&
    typeof detail.name === "string" &&
    Array.isArray(detail.candidates)
    ? {
        name: detail.name,
        candidates: detail.candidates,
        index: detail.index,
        kind: detail.kind,
        saved_assets: detail.saved_assets,
      }
    : null;
}

export function StoryAssetMatch({
  match,
  busy,
  choose,
  close,
  base,
}: {
  match: AssetMatch;
  busy: boolean;
  choose: (id: string | null) => void;
  close: () => void;
  base: string;
}) {
  const { t: uiText } = useI18n();
  const [text, setText] = useState("");
  const query = text.trim();
  const search = useQuery({
    queryKey: ["story-asset-search", base, match.kind, query],
    queryFn: () =>
      api.get<Candidate[]>(
        base +
          "/assets?" +
          new URLSearchParams({ type: match.kind!, q: query }),
      ),
    enabled: !!query && !!match.kind,
  });
  const candidates = query ? (search.data ?? []) : match.candidates;
  return (
    <Modal
      open
      title={uiText("writing:whichAssetDoesNameCorrespondTo", { name: match.name })}
      onClose={close}
      width={490}
    >
      <div className="space-y-3">
        {!!match.saved_assets && (
          <p className="text-sm text-muted-foreground">{uiText("writing:savedAssetsAssetsHaveBeenSavedPleaseConfirmThis", { saved_assets: match.saved_assets })}</p>
        )}
        {match.kind && (
          <Input
            value={text}
            aria-label={uiText("writing:searchForSimilarAssets")}
            placeholder={uiText("writing:searchForSimilarAssetNames")}
            onChange={(e) => setText(e.target.value)}
          />
        )}
        {query && search.isSuccess && !candidates.length && (
          <p className="text-sm text-muted-foreground">{uiText("writing:noMatchingAssetsFound")}</p>
        )}
        {search.error && <p role="alert">{search.error.message}</p>}
        {assetChoices(candidates).map(({ asset, label }) => (
          <button
            type="button"
            key={asset.id}
            disabled={busy}
            className="block w-full rounded-lg border px-3 py-2 text-left hover:bg-muted"
            onClick={() => choose(asset.id)}
          >
            <strong>{label}</strong>
            {asset.summary && (
              <p className="text-sm text-muted-foreground">{asset.summary}</p>
            )}
          </button>
        ))}
        <Button variant="outline" disabled={busy} onClick={() => choose(null)}>{uiText("writing:createdAsANewAssetSeparately")}</Button>
      </div>
    </Modal>
  );
}
