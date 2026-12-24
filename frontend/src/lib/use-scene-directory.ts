import { useQuery } from "@tanstack/react-query";
import { api, type SceneListItem } from "./api";

export function useSceneDirectory(projectId: string, enabled = true) {
  return useQuery({
    queryKey: ["scenes-all", projectId, "", ""],
    queryFn: ({ signal }) => api.get<SceneListItem[]>(`/projects/${projectId}/scenes`, { signal }),
    enabled,
    staleTime: 30_000,
  });
}
