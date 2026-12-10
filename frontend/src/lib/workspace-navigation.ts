import { message as uiText } from "./localization";
import {
  Activity,
  Camera,
  Captions,
  Bot,
  Workflow,
  BookMarked,
  BookOpen,
  Clapperboard,
  FileText,
  Film,
  Images,
  LayoutDashboard,
  ScrollText,
  Settings,
  Trash2,
  Import,
  ImagePlay,
  Type,
  Users,
} from "lucide-react";

// Sidebar and quick navigation share only routes that are implemented in App.tsx.
export const WORKSPACE_GROUPS = [
  {
    title: "nav.overview",
    items: [
      {
        to: "works",
        label: "nav.works",
        icon: Film,
        get keywords() { return uiText("navigation:search.works"); },
      },
      {
        to: "workbench",
        label: "nav.workbench",
        icon: LayoutDashboard,
        get keywords() { return uiText("navigation:search.workbench"); },
      },
    ],
  },
  {
    title: "nav.create",
    items: [
      {
        to: "narrative",
        label: "nav.narrative",
        icon: ScrollText,
        get keywords() { return uiText("navigation:search.narrative"); },
      },
      {
        to: "bible",
        label: "nav.bible",
        icon: BookMarked,
        get keywords() { return uiText("navigation:search.bible"); },
      },
      {
        to: "scripts",
        label: "nav.scripts",
        icon: FileText,
        get keywords() { return uiText("navigation:search.scripts"); },
      },
    ],
  },
  {
    title: "nav.assets",
    items: [
      {
        to: "materials",
        label: "nav.materials",
        icon: Images,
        get keywords() { return uiText("navigation:search.materials"); },
      },
      {
        to: "assets",
        label: "nav.assetLibrary",
        icon: Images,
        get keywords() { return uiText("navigation:search.assets"); },
      },
      {
        to: "generated",
        label: "nav.generatedLibrary",
        icon: ImagePlay,
        get keywords() { return uiText("navigation:search.generated"); },
      },
      {
        to: "assets/import",
        label: "nav.assetImport",
        icon: Import,
        get keywords() { return uiText("navigation:search.assets/import"); },
      },
      {
        to: "assets/trash",
        label: "nav.trash",
        icon: Trash2,
        get keywords() { return uiText("navigation:search.assets/trash"); },
      },
      {
        to: "skills",
        label: "nav.skills",
        icon: BookOpen,
        get keywords() { return uiText("navigation:search.skills"); },
      },
      {
        to: "prompts",
        label: "nav.prompts",
        icon: Type,
        get keywords() { return uiText("navigation:search.prompts"); },
      },
      {
        to: "library",
        label: "nav.videoLibrary",
        icon: Film,
        get keywords() { return uiText("navigation:search.library"); },
      },
      {
        to: "evidence",
        label: "nav.evidence",
        icon: Users,
        get keywords() { return uiText("navigation:search.evidence"); },
      },
    ],
  },
  {
    title: "nav.production",
    items: [
      {
        to: "storyboard",
        label: "nav.storyboard",
        icon: Clapperboard,
        get keywords() { return uiText("navigation:search.storyboard"); },
      },
      {
        to: "agent",
        label: "nav.agent",
        icon: Bot,
        get keywords() { return uiText("navigation:search.agent"); },
      },
      {
        to: "canvas",
        label: "nav.canvas",
        icon: Workflow,
        get keywords() { return uiText("navigation:search.canvas"); },
      },
      {
        to: "script-overview",
        label: "nav.scriptOverview",
        icon: BookOpen,
        get keywords() { return uiText("navigation:search.script-overview"); },
      },
      {
        to: "director",
        label: "nav.director",
        icon: Camera,
        get keywords() { return uiText("navigation:search.director"); },
      },
      {
        to: "cuts",
        label: "nav.cuts",
        icon: Film,
        get keywords() { return uiText("navigation:search.cuts"); },
      },
      {
        to: "transcriptions",
        label: "nav.transcriptions",
        icon: Captions,
        get keywords() { return uiText("navigation:search.transcriptions"); },
      },
      {
        to: "tasks",
        label: "nav.tasks",
        icon: Activity,
        get keywords() { return uiText("navigation:search.tasks"); },
      },
    ],
  },
  {
    title: "nav.admin",
    items: [
      {
        to: "members",
        label: "nav.members",
        icon: Users,
        get keywords() { return uiText("navigation:search.members"); },
      },
      {
        to: "settings",
        label: "nav.settings",
        icon: Settings,
        get keywords() { return uiText("navigation:search.settings"); },
      },
    ],
  },
];

export const WORKSPACE_DESTINATIONS = WORKSPACE_GROUPS.flatMap((group) => group.items);
