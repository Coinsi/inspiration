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
        keywords: "作品 工程 候选 版本 works project review",
      },
      {
        to: "workbench",
        label: "nav.workbench",
        icon: LayoutDashboard,
        keywords: "工作台 对话 聊天 创作 发消息 助手 生成 chat conversation compose assistant overview home",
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
        keywords: "故事 小说 章节 导入 novel story import",
      },
      {
        to: "bible",
        label: "nav.bible",
        icon: BookMarked,
        keywords: "世界观 设定 人设 bible settings",
      },
      {
        to: "scripts",
        label: "nav.scripts",
        icon: FileText,
        keywords: "剧本 台词 改编 script dialogue",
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
        keywords: "AI 生成 图片 视频 素材 library generated results",
      },
      {
        to: "assets",
        label: "nav.assetLibrary",
        icon: Images,
        keywords:
          "素材 资产 角色 人物 场景 道具 图片 参考 asset character image reference",
      },
      {
        to: "generated",
        label: "nav.generatedLibrary",
        icon: ImagePlay,
        keywords: "AI 生成素材 历史 结果 generated media results",
      },
      {
        to: "assets/import",
        label: "nav.assetImport",
        icon: Import,
        keywords: "导入素材 角色 场景 导入 import assets",
      },
      {
        to: "assets/trash",
        label: "nav.trash",
        icon: Trash2,
        keywords: "回收站 删除 恢复 trash restore",
      },
      {
        to: "skills",
        label: "nav.skills",
        icon: BookOpen,
        keywords: "技能 来源 MCP skill source import",
      },
      {
        to: "prompts",
        label: "nav.prompts",
        icon: Type,
        keywords: "提示词 模板 prompt template",
      },
      {
        to: "library",
        label: "nav.videoLibrary",
        icon: Film,
        keywords:
          "视频 图片 音频 素材 原片 片段 引用 上传 library image audio footage clips upload",
      },
      {
        to: "evidence",
        label: "nav.evidence",
        icon: Users,
        keywords: "身份 证据 角色 关联 同框 evidence identity",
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
        keywords: "分镜 镜头 故事板 制作进度 storyboard shot production progress",
      },
      {
        to: "agent",
        label: "nav.agent",
        icon: Bot,
        keywords: "助理 创作 智能 agent assistant",
      },
      {
        to: "canvas",
        label: "nav.canvas",
        icon: Workflow,
        keywords: "画布 自由 节点 流程 canvas workflow",
      },
      {
        to: "script-overview",
        label: "nav.scriptOverview",
        icon: BookOpen,
        keywords: "剧本总览 场次 引用 素材 虚拟文件夹 镜头 script overview folders",
      },
      {
        to: "director",
        label: "nav.director",
        icon: Camera,
        keywords: "导演 3D 站位 运镜 相机 预演 director stage camera",
      },
      {
        to: "cuts",
        label: "nav.cuts",
        icon: Film,
        keywords: "剪辑 成片 导出 时间线 cut edit export timeline",
      },
      {
        to: "transcriptions",
        label: "nav.transcriptions",
        icon: Captions,
        keywords: "字幕 转写 语音 识别 ASR SRT transcript",
      },
      {
        to: "tasks",
        label: "nav.tasks",
        icon: Activity,
        keywords: "任务 进度 失败 重试 task job retry",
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
        keywords: "成员 权限 协作 member permission",
      },
      {
        to: "settings",
        label: "nav.settings",
        icon: Settings,
        keywords: "设置 模型 供应商 配额 settings model provider quota",
      },
    ],
  },
];

export const WORKSPACE_DESTINATIONS = WORKSPACE_GROUPS.flatMap((group) => group.items);
