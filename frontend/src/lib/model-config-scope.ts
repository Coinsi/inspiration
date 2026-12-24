import { message as uiText } from "./localization";
/** Admin configuration uses separate, platform-authorized endpoints. */
export function modelConfigRoot(projectId: string) {
  return projectId === "platform" ? "/admin/models" : `/projects/${projectId}`;
}

export function modelConfigQueryKey(key: string, projectId: string) {
  // Shared defaults/capabilities can affect every open project.
  return projectId === "platform" || key === "model-preferences" ? [key] : [key, projectId];
}

export type ModelVerification = { status: string; message?: string };

export function verificationLabel(value?: ModelVerification) {
  if (value?.status === "verified") return uiText("models:verifiedGeneration");
  if (value?.status === "failed") return uiText("models:lastCallFailed");
  return uiText("models:configuredToBeVerifiedForGeneration");
}
