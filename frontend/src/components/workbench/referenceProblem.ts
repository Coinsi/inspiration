import { message as uiText } from "@/lib/localization";
import { referenceItemLimit, type ReferenceRole } from "./referenceInput";

export type ReferenceCapabilities = {
  features: string[];
  max_reference_images: number;
  max_reference_videos?: number;
  reference_unavailable_reason?: string | null;
  exclusive_frame_references?: boolean;
  standalone_last_frame?: boolean;
};

type ReferenceItem = { role: string; kind?: "image" | "video" | "audio" };

export type ReferenceSelection = {
  mode: string;
  capabilities?: ReferenceCapabilities;
  capabilitiesLoading?: boolean;
  capabilitiesError?: string | null;
  references: ReferenceItem[];
};

export function referenceProblem(
  caps: ReferenceCapabilities | undefined,
  references: ReferenceItem[],
): string {
  if (!caps || !references.length) return "";
  if (references.some(r => r.kind === "audio")) return uiText("workbench:theCurrentModelDoesNotSupportAudioReferencesYou");
  const images = references.filter(r => r.kind !== "video");
  const videos = references.filter(r => r.kind === "video");
  if (videos.length && (!caps.features.includes("video_reference") || !caps.max_reference_videos))
    return caps.reference_unavailable_reason || uiText("workbench:theCurrentModelDoesNotSupportReferenceVideosPlease");
  if (videos.length > (caps.max_reference_videos || 0))
    return uiText("workbench:theCurrentModelSupportsUpToMaxReferenceVideos", { max_reference_videos: caps.max_reference_videos, length: videos.length });
  if (images.length && caps.max_reference_images === 0)
    return caps.reference_unavailable_reason ||
      uiText("workbench:theCurrentModelDoesNotEnableReferenceImageInput");
  if (images.length > caps.max_reference_images)
    return uiText("workbench:theCurrentModelSupportsUpToMaxReferenceImages", { max_reference_images: caps.max_reference_images, length: images.length });
  if (videos.some(r => r.role !== "reference")) return uiText("workbench:theVideoClipCannotBeUsedAsTheFirst");
  const unsupported = references.find(
    (r) => r.role !== "reference" && !caps.features.includes(r.role),
  );
  if (unsupported)
    return uiText("workbench:theCurrentModelDoesNotSupportValueInputPleaseAdjust", { value: unsupported.role === "last_frame" ? uiText("workbench:lastFrame") : uiText("workbench:firstFrame") });
  if (["first_frame", "last_frame"].some(role => images.filter(item => item.role === role).length > 1))
    return uiText("workbench:onlyOneFrameCanBeSelectedForTheBeginningReferenceproblem");
  if (caps.exclusive_frame_references && images.some(item => item.role !== "reference")) {
    if (references.some(item => item.role === "reference"))
      return uiText("workbench:normalReferenceMaterialsAndStartEndFramesNeedTo");
    if (!caps.standalone_last_frame && !images.some(item => item.role === "first_frame"))
      return uiText("workbench:forTheLastFramePairItWithTheFirst");
  }
  if (images.some(r => r.role === "reference") && !caps.features.some(feature => feature === "reference" || feature === "img2img"))
    return caps.reference_unavailable_reason || uiText("workbench:theCurrentModelDoesNotSupportTheUseOf");
  return "";
}

function capabilityProblem(selection: ReferenceSelection): string {
  if (selection.mode === "text") return "";
  if (selection.capabilitiesLoading) return uiText("workbench:readingTheReferenceCapabilitiesOfTheCurrentModelPlease");
  if (selection.capabilitiesError) return uiText("workbench:theReferenceCapabilityOfTheCurrentModelHasFailed");
  if (!selection.capabilities) return uiText("workbench:pleaseSelectAAvailableModelBeforeProceedingAsThe");
  return "";
}

/** Check a new item against every selected source, while allowing existing items to be removed. */
export function referencePickState(selection: ReferenceSelection, candidate: ReferenceItem): { role: ReferenceRole; problem: string } {
  const preferredRole = (selection.mode === "video" ? candidate.role : "reference") as ReferenceRole;
  const limit = referenceItemLimit(selection.mode);
  if (selection.references.length >= limit) return { role: preferredRole, problem: uiText("workbench:thisTimeYouCanAddUpToLimitItems", { limit }) };
  if (selection.mode === "text") return { role: "reference", problem: "" };
  const unavailable = capabilityProblem(selection);
  if (unavailable) return { role: preferredRole, problem: unavailable };
  const caps = selection.capabilities!;
  const roles: ReferenceRole[] = [preferredRole, "reference"];
  if (selection.mode === "video" && candidate.kind !== "video" && candidate.kind !== "audio") {
    const frames: ReferenceRole[] = ["first_frame", "last_frame"];
    // Prefer an unused frame slot when the model only accepts frame inputs.
    roles.push(...frames.filter(role => !selection.references.some(item => item.role === role)), ...frames);
  }
  if (caps.exclusive_frame_references) {
    const check = (role: ReferenceRole) => referenceProblem(caps, [...selection.references, { ...candidate, role }]);
    const available = roles.find(role => !check(role));
    return { role: available ?? preferredRole, problem: available ? "" : check(preferredRole) };
  }
  const supportedRoles = roles.filter(value => !referenceProblem(caps, [{ ...candidate, role: value }]));
  const role = supportedRoles.find(value => value === "reference" || !selection.references.some(item => item.role === value));
  if (!role) return {
    role: preferredRole,
    problem: supportedRoles.length ? uiText("workbench:onlyOneFrameCanBeSelectedForTheBeginning") : referenceProblem(caps, [{ ...candidate, role: preferredRole }]),
  };
  const sameKind = selection.references.filter(item => (item.kind || "image") === (candidate.kind || "image"));
  // Count existing inputs without rewriting their roles. Submission validates the entire
  // selection; old incompatible inputs remain removable/correctable in the composer.
  const kindLimit = candidate.kind === "video" ? (caps.max_reference_videos || 0) : caps.max_reference_images;
  const unit = candidate.kind === "video" ? uiText("workbench:thisReferenceVideo") : uiText("workbench:referenceImage");
  return { role, problem: sameKind.length >= kindLimit ? uiText("workbench:theCurrentModelSupportsAMaximumOfKindlimitUnitItems", { kindLimit, unit, length: sameKind.length }) : "" };
}

export function referenceSelectionHint(selection: ReferenceSelection): string {
  if (selection.mode === "text") return uiText("workbench:youCanAddPicturesVideosAndAudioInTotal");
  const unavailable = capabilityProblem(selection);
  if (unavailable) return unavailable;
  const caps = selection.capabilities!;
  const imageRoles = [
    ...(caps.features.some(feature => feature === "reference" || feature === "img2img") ? [uiText("detail.ref")] : []),
    ...(selection.mode === "video" && caps.features.includes("first_frame") ? [uiText("workbench:firstFrame")] : []),
    ...(selection.mode === "video" && caps.features.includes("last_frame") ? [uiText("workbench:lastFrame")] : []),
  ];
  const images = caps.max_reference_images > 0 && imageRoles.length ? uiText("workbench:thereAreAtMostMaxReferenceImagesImagesValue", { max_reference_images: caps.max_reference_images, value: imageRoles.join("、") }) : uiText("workbench:doesNotSupportImageReferences");
  const videos = caps.features.includes("video_reference") && caps.max_reference_videos ? uiText("workbench:thereAreAMaximumOfMaxReferenceVideosVideos", { max_reference_videos: caps.max_reference_videos }) : uiText("workbench:videoReferenceNotSupported");
  const total = Math.min(referenceItemLimit(selection.mode), caps.max_reference_images + (caps.max_reference_videos ?? 0));
  return [images, videos, total > 0 && uiText("workbench:inTotalUpToTotalItemsAreAllowed", { total }), caps.exclusive_frame_references && uiText("workbench:theStartAndEndFramesAreUsedSeparatelyFrom")].filter(Boolean).join("。") + "。";
}
