import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, ApiError, isAccessError, type AssistMessage } from "@/lib/api";
import type { SkillUse } from "@/lib/skills";
import type { WritingFocus } from "@/lib/writing-focus";
import { watchSnapshots, watchVisibleConversation, type StreamState } from "../conversation/useConversationStream";

export type WritingPayload = {
  content: string;
  focus?: WritingFocus;
  read_only?: boolean;
  skills?: SkillUse[];
  model_provider?: string;
};

export type WritingTask = {
  id: string;
  target_id: string;
  request_key: string;
  created_at: string;
  updated_at: string;
  status: "queued" | "running" | "failed" | "cancelled" | "succeeded";
  payload: WritingPayload;
  // Display names selected in this tab, until the worker resolves the versions.
  selectedSkills?: AssistMessage["skills"];
  error?: string;
  result?: {
    live?: {
      phase: "reading" | "writing" | "preparing_changes";
      text?: string;
      part?: number;
      skills?: AssistMessage["skills"];
    };
    message_id?: string;
    output?: { message?: { id: string } };
  };
};

// Stream and stop receipts deliberately omit the request body and request key.
type WritingUpdate = Omit<WritingTask, "request_key" | "created_at" | "payload" | "selectedSkills">;

function active(task?: WritingUpdate | null) {
  return task?.status === "queued" || task?.status === "running";
}

export function writingTaskKey(project: string, chat: string) {
  return ["writing-task", project, chat];
}

function readWritingTask(project: string, chat: string, signal?: AbortSignal) {
  return api.get<WritingTask | null>(
    "/projects/" + project + "/creative-tool-tasks?operation=assist_message&target_id=" + chat + "&compact=true",
    { signal },
  );
}

/** A dropped response can still mean the worker accepted the request. Recover
 * only this exact receipt, never a teammate's or a different open tab's turn. */
export async function submitWritingTask(
  project: string, chat: string, key: string, payload: WritingPayload,
) {
  try {
    return await api.post<WritingTask>("/projects/" + project + "/creative-tool-tasks", {
      ...payload, operation: "assist_message", target_id: chat, request_key: key,
    });
  } catch (error) {
    if (error instanceof ApiError && error.status && error.status < 500) throw error;
    const receipt = await readWritingTask(project, chat).catch(() => null);
    if (receipt?.request_key === key && receipt.target_id === chat) return receipt;
    throw error;
  }
}

/** Ignore late polls and old connections. Keep the last readable fragment during
 * the one handoff from the terminal receipt to the verified proposal in history. */
export function mergeWritingTask(current: WritingTask | null | undefined, next: WritingTask) {
  if (!current) return next;
  if (current.id !== next.id) {
    return Date.parse(next.created_at) > Date.parse(current.created_at) ? next : current;
  }
  return applyWritingUpdate(current, next);
}

function applyWritingUpdate(current: WritingTask, next: WritingUpdate) {
  if (current.id !== next.id || next.target_id !== current.target_id) return current;
  if (!active(current) && next.status !== current.status) return current;
  if (active(next) && (Date.parse(current.updated_at) > Date.parse(next.updated_at) ||
      (current.status === "running" && next.status === "queued"))) return current;
  const result = !next.result?.live && current.result?.live && !active(next)
    ? { ...next.result, live: current.result.live } : next.result;
  return { ...current, ...next, result };
}

export function rememberWritingTask(client: QueryClient, project: string, task: WritingTask) {
  const queryKey = writingTaskKey(project, task.target_id);
  void client.cancelQueries({ queryKey, exact: true }, { silent: true });
  client.setQueryData<WritingTask>(queryKey, old => mergeWritingTask(old, task));
}

export function useWritingTask(project: string, chat: string) {
  const client = useQueryClient();
  const [stream, setStream] = useState<StreamState>("idle");
  const base = "/projects/" + project;
  const query = useQuery({
    queryKey: writingTaskKey(project, chat),
    enabled: !!chat,
    queryFn: ({ signal }) => readWritingTask(project, chat, signal),
    retry: (count, error) => !isAccessError(error) && count < 2,
    structuralSharing: (current, next) => {
      const saved = current as WritingTask | undefined;
      if (!next) return active(saved) ? saved : null;
      return mergeWritingTask(saved, next as WritingTask);
    },
    refetchInterval: q => !isAccessError(q.state.error) && active(q.state.data) && stream !== "connected" ? 2000 : false,
  });
  const task = isAccessError(query.error) ? undefined : query.data;
  const running = active(task);
  const id = running && task ? task.id : "";
  const tasks = base + "/assist/chats/" + chat + "/tasks/";
  useEffect(() => {
    setStream("idle");
    if (!id) return;
    return watchVisibleConversation(document, () => watchSnapshots<WritingTask, WritingUpdate>({
      client, key: writingTaskKey(project, chat), id, path: "/api/v1" + tasks + id + "/events",
      setState: setStream,
      reconcile: (old, next) => {
        if (!old || old.id !== id || next.target_id !== chat) return;
        return applyWritingUpdate(old, next);
      },
      finished: next => !active(next),
    }), setStream);
  }, [chat, client, project, id, tasks]);

  const cancel = useMutation({
    mutationFn: (taskId: string) => api.post<WritingUpdate>(tasks + taskId + "/cancel"),
    onSuccess: result => {
      // A stop receipt never creates a new cache entry or replaces a later task.
      client.setQueryData<WritingTask>(writingTaskKey(project, chat),
        old => old && applyWritingUpdate(old, result));
    },
    onError: () => void query.refetch(),
  });
  return { task, query, running, cancel, stream };
}
