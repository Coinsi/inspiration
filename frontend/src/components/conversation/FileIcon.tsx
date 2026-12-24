import {
  BookOpen, Boxes, Captions, Clapperboard, ClipboardCheck, Film, FileText, GalleryHorizontalEnd,
  Image, Images, Layers, LibraryBig, ListVideo, MessageSquareText, NotebookPen, Package,
  Scissors, ScrollText, Sparkles, Palette, Video, WandSparkles, type LucideIcon,
} from "lucide-react";

const fileIcons: Record<string, [LucideIcon, string]> = {
  work: [LibraryBig, "accent"], novel: [BookOpen, "success"], chapter: [NotebookPen, "success"],
  script: [ScrollText, "info"], scene: [Clapperboard, "info"], shot: [Film, "info"],
  setting: [Boxes, "warning"], asset: [Package, "warning"], media: [Image, "info"],
  media_version: [Images, "info"], transcription: [Captions, "success"], canvas: [Palette, "accent"],
  director: [Video, "info"], timeline: [ListVideo, "warning"], timeline_item: [GalleryHorizontalEnd, "warning"],
  cut: [Scissors, "warning"], review: [ClipboardCheck, "success"], annotation: [MessageSquareText, "info"],
  prompt: [WandSparkles, "warning"], fragment: [Layers, "accent"], skill: [Sparkles, "warning"],
};
export function FileIcon({ kind, size = 17 }: { kind: string; size?: number }) {
  const [Icon, tone] = fileIcons[kind] || [FileText, "accent"];
  return <Icon size={size} aria-hidden className="library-type-icon" style={{ color: "hsl(var(--" + tone + "))" }} />;
}
