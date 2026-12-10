import { message as uiText } from "./localization";
import { WORKSPACE_DESTINATIONS } from "./workspace-navigation";

// Full route catalog stays available to quick search. Sidebar shows stages and only related tools.
export const WORKSPACE_STAGES = [
  { id: "works", get label() { return uiText("nav.works"); }, routes: ["works"] },
  { id: "home", get label() { return uiText("interface:home"); }, routes: ["workbench"] },
  {
    id: "story",
    get label() { return uiText("nar.title"); },
    routes: ["narrative", "scripts", "bible"],
  },
  {
    id: "media",
    get label() { return uiText("interface:assets"); },
    routes: ["materials"],
  },
  {
    id: "shots",
    get label() { return uiText("interface:shot"); },
    routes: ["storyboard", "script-overview", "director"],
  },
  { id: "canvas", get label() { return uiText("interface:canvas"); }, routes: ["canvas"] },
  {
    id: "editing",
    get label() { return uiText("interface:editing"); },
    routes: ["cuts", "transcriptions"],
  },
  {
    id: "tools",
    get label() { return uiText("interface:creativeTools"); },
    routes: ["skills", "prompts"],
  },
].map((stage) => ({
  ...stage,
  get label() { return stage.label; },
  items: stage.routes.map((route) =>
    WORKSPACE_DESTINATIONS.find((item) => item.to === route)!,
  ),
}));
