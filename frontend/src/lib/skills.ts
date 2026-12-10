import { message as uiText } from "./localization";
export type SkillFile = {
  path: string;
  content: string;
  encoding: "utf-8" | "base64";
};
export type SkillUse = { id: string; revision: number; name?: string };
export type Skill = {
  method_id?: string;
  method_example?: { title: string; output: string };
  cover_image?: string;
  id?: string;
  revision?: number;
  archived?: boolean;
  name: string;
  description: string;
  instructions: string;
  required_tools: string[];
  source: string;
  category?: string;
  files?: SkillFile[];
  source_metadata?: {
    kind: string;
    url?: string;
    ref?: string;
    directory?: string;
    commit?: string;
    origin_id?: string;
  };
};
export type SkillCard = Skill & {
  project_id: string;
  file_count: number;
  favorite?: boolean;
};
export const categories: Record<string, string> = {
  get general() { return uiText("tasks:generalMethod"); },
  get story() { return uiText("tasks:storyAndScript"); },
  get character() { return uiText("tasks:charactersAndSettings"); },
  get shot() { return uiText("tasks:shotsAndVisuals"); },
  get edit() { return uiText("tasks:editingAndDelivery"); },
};
