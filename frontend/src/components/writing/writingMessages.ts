import type { AssistMessage } from "@/lib/api";
import type { SkillUse } from "@/lib/skills";
import type { AssistantMessageSource } from "../conversation/AssistantConversation";
import type { WritingTask } from "./useWritingTask";

export type WritingMessage = AssistantMessageSource & Pick<AssistMessage, "proposal" | "scope_label" | "sources" | "skills"> & {
  pending?: "sending" | "saving" | "active" | "interrupted";
};

export function savedId(task?: WritingTask | null) {
  return task?.result?.message_id || task?.result?.output?.message?.id;
}

export function skillLabels(skills: SkillUse[]) {
  return skills.flatMap(({ id, name, revision }) => name ? [{ id, name, revision }] : []);
}

export function writingMessages(
  history: AssistMessage[],
  task?: WritingTask | null,
  submission?: string,
  submittedSkills?: AssistMessage["skills"],
): WritingMessage[] {
  const messages: WritingMessage[] = history.map(message => ({
    ...message, role: message.role === "assistant" ? "assistant" : "user",
    created_at: message.created_at || "", status: "succeeded",
  }));
  if (!submission && (!task || (task.status === "succeeded" &&
      (!savedId(task) || history.some(message => message.id === savedId(task)))))) return messages;
  const id = !submission && task ? task.id.replace(/-/g, "") : "sending";
  if (!submission && history.some(message => message.id === id)) return messages;
  const created_at = !submission && task?.created_at || "";
  messages.push({
    id: "request-" + id, role: "user", content: submission || task?.payload.content || "",
    skills: submission ? submittedSkills : task?.result?.live?.skills ?? task?.selectedSkills,
    status: "succeeded", created_at, proposal: null,
  });
  const interrupted = task?.status === "cancelled" || task?.status === "failed";
  messages.push({
    id, role: "assistant", proposal: null, created_at,
    status: submission || !interrupted ? "running" : task.status,
    content: submission ? "" : task?.result?.live?.text || "",
    pending: submission ? "sending" : interrupted ? "interrupted"
      : task?.status === "succeeded" ? "saving" : "active",
  });
  return messages;
}
