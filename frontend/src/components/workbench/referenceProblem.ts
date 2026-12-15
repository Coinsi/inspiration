import { message as uiText } from "@/lib/localization";
import { referenceItemLimit, type ReferenceRole } from "./referenceInput";

export type ReferenceCapabilities = {
  features: string[];
  max_reference_images: number;
  max_reference_only_images?: number | null;
  max_reference_videos?: number;
  max_reference_audios?: number;
  max_reference_files?: number;
  supports_frame_pair?: boolean | null;
  reference_unavailable_reason?: string | null;
  exclusive_frame_references?: boolean;
  standalone_last_frame?: boolean;
};

type MediaFacts = { duration_ms?: number | null; size_bytes?: number; width?: number | null; height?: number | null; filename?: string };
type ReferenceItem = MediaFacts & { role: string; kind?: "image" | "video" | "audio"; attachment?: MediaFacts };

export type ReferenceSelection = {
  mode: string;
  capabilities?: ReferenceCapabilities;
  capabilitiesLoading?: boolean;
  capabilitiesError?: string | null;
  references: ReferenceItem[];
  preferFrames?: boolean;
};

export function selectionLimit(mode: string, caps?: ReferenceCapabilities) {
  const limit = referenceItemLimit(mode);
  return mode === "text" ? limit : Math.min(limit, caps?.max_reference_files ?? limit);
}

export function omniProblem(references: ReferenceItem[]) {
  const lengths = { video: 0, audio: 0 };
  for (const item of references) {
    const { filename, size_bytes, duration_ms, width, height } = item.attachment ?? item;
    const kind = item.kind ?? "image";
    if (size_bytes && size_bytes > { image: 30, video: 50, audio: 15 }[kind] * 1024 ** 2)
      return uiText("workbench:omniSize");
    if (kind !== "audio" && width && height && (width < 256 || height < 256 || width > 5760 || height > 5760 || width / height < .4 || width / height > 2.5))
      return uiText("workbench:omniDimensions");
    if (kind === "image") continue;
    if (filename && !(kind === "video" ? /\.(mp4|mov)$/i : /\.(mp3|wav)$/i).test(filename))
      return uiText("workbench:omniFormat");
    if (duration_ms != null) {
      lengths[kind] += duration_ms;
      if (duration_ms < 2000 || lengths[kind] > 15000) return uiText("models:h3ReferenceLimits");
    }
  }
  return "";
}

export function referenceProblem(
  caps: ReferenceCapabilities | undefined,
  references: ReferenceItem[],
): string {
  if (!caps || !references.length) return "";
  if (caps.max_reference_files && references.length > caps.max_reference_files)
    return uiText("workbench:thisTimeYouCanAddUpToLimitItems", { limit: caps.max_reference_files });
  const audio = references.filter(r => r.kind === "audio");
  if (audio.length && (!caps.features.includes("audio_reference") || !caps.max_reference_audios))
    return caps.reference_unavailable_reason || uiText("workbench:theCurrentModelDoesNotSupportAudioReferencesYou");
  if (audio.length > (caps.max_reference_audios ?? 0))
    return uiText("workbench:audioReferenceLimit", { count: caps.max_reference_audios });
  if (audio.some(r => r.role !== "reference")) return uiText("workbench:onlyImageFrames");
  const images = references.filter(r => !r.kind || r.kind === "image");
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
  if (caps.features.includes("omni_reference"))
    return omniProblem(references);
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
  const limit = selectionLimit(selection.mode, selection.capabilities);
  if (selection.references.length >= limit) return { role: preferredRole, problem: uiText("workbench:thisTimeYouCanAddUpToLimitItems", { limit }) };
  if (selection.mode === "text") return { role: "reference", problem: "" };
  const unavailable = capabilityProblem(selection);
  if (unavailable) return { role: preferredRole, problem: unavailable };
  const caps = selection.capabilities!;
  if (selection.preferFrames && selection.mode === "video") {
    if (candidate.kind === "video" || candidate.kind === "audio")
      return { role: "reference", problem: uiText("workbench:onlyImageFrames") };
    const role = selection.references.some(r => r.role === "first_frame") ? "last_frame" : "first_frame";
    return { role, problem: referenceProblem(caps, [...selection.references, { ...candidate, role }]) };
  }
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
  if (candidate.kind === "audio") return {
    role, problem: sameKind.length >= (caps.max_reference_audios ?? 0)
      ? uiText("workbench:audioReferenceLimit", { count: caps.max_reference_audios }) : "",
  };
  const kindLimit = candidate.kind === "video" ? (caps.max_reference_videos || 0) : caps.max_reference_images;
  const unit = candidate.kind === "video" ? uiText("workbench:thisReferenceVideo") : uiText("workbench:referenceImage");
  return { role, problem: sameKind.length >= kindLimit ? uiText("workbench:theCurrentModelSupportsAMaximumOfKindlimitUnitItems", { kindLimit, unit, length: sameKind.length }) : "" };
}

export function referenceCapabilityDetails(mode: string, caps: ReferenceCapabilities) {
  const limit = selectionLimit(mode, caps);
  const features = caps.features ?? [];
  const images = Math.min(caps.max_reference_images ?? 0, limit);
  const videos = features.includes("video_reference") ? Math.min(caps.max_reference_videos ?? 0, limit) : 0;
  const audios = features.includes("audio_reference") ? Math.min(caps.max_reference_audios ?? 0, limit) : 0;
  const first = mode === "video" && images > 0 && features.includes("first_frame");
  const last = mode === "video" && images > 0 && features.includes("last_frame");
  const pair = first && last && images >= 2 && caps.supports_frame_pair !== false;
  const ordinary = features.includes("reference") || features.includes("img2img")
    ? Math.min(images, caps.max_reference_only_images ?? images) : 0;
  const frames = [];
  if (first) frames.push(pair || (last && caps.standalone_last_frame) ? uiText("models:capability.first") : uiText("models:capability.firstOnly"));
  if (last && caps.standalone_last_frame) frames.push(uiText("models:capability.lastOnly"));
  if (pair) frames.push(uiText("models:capability.both"));

  const references = [];
  if (ordinary) references.push(uiText("models:capability.imageReferences", { count: ordinary }));
  if (videos) references.push(uiText("models:capability.videoReferences", { count: videos }));
  if (audios) references.push(uiText("models:audioReferences", { count: audios }));
  if (ordinary + videos + audios > limit) references.push(uiText("models:capability.totalReferences", { count: limit }));
  if (references.length || frames.length) {
    if (!ordinary && mode === "video") references.push(uiText("models:capability.noReferenceImage"));
    if (!videos && mode === "video") references.push(uiText("models:capability.noReferenceVideo"));
  } else {
    references.push(caps.reference_unavailable_reason || (caps.max_reference_images == null
      ? uiText("models:capability.unspecifiedReferences") : uiText("models:capability.noReferences")));
  }
  const exclusive = frames.length > 0 && (ordinary || videos > 0 || audios > 0) && caps.exclusive_frame_references;
  return {
    frames: frames.join(" · "), references: references.join(" · "),
    usage: exclusive ? uiText("models:capability.exclusiveFrames") : "",
  };
}

export function referenceSelectionHint(selection: ReferenceSelection): string {
  if (selection.mode === "text") return uiText("workbench:youCanAddPicturesVideosAndAudioInTotal");
  const unavailable = capabilityProblem(selection);
  if (unavailable) return unavailable;
  const { frames, references, usage } = referenceCapabilityDetails(selection.mode, selection.capabilities!);
  return [frames, references, usage].filter(Boolean).join(uiText("models:capability.separator")) + uiText("models:capability.end");
}
