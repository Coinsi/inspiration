export const beginnings = {
  text: {
    title: "今天，想创作些什么？", englishTitle: "What would you like to create?",
    starters: [
      {
        frame: "notebook", label: "梳理一个想法", englishLabel: "Shape an idea",
        prompt: "我有一个创作想法，请先和我讨论故事方向。",
        englishPrompt: "I have an idea for a story. Help me explore the direction it could take.",
      },
      {
        frame: "platform-dialogue", label: "打磨故事与人物", englishLabel: "Develop a character",
        prompt: "我想打磨故事和人物，请先帮我梳理值得改进的地方。",
        englishPrompt: "I want to refine my story and its characters. Help me identify where to start.",
      },
      {
        frame: "camera", label: "构思镜头画面", englishLabel: "Imagine a shot",
        prompt: "我想构思一组镜头，请先和我讨论画面、情绪与节奏。",
        englishPrompt: "Help me plan a sequence of shots, starting with its mood, imagery and rhythm.",
      },
    ],
  },
  image: {
    title: "想让什么画面成形？", englishTitle: "What picture do you have in mind?",
    starters: [
      {
        frame: "station", label: "场景概念图", englishLabel: "Set the scene",
        prompt: "生成一张场景概念图：清晨的露天车站，薄雾还未散去，第一束光落在长椅上。",
        englishPrompt: "Create a scene concept for an open-air station at dawn. Mist lingers as the first light falls on an empty bench.",
      },
      {
        frame: "projectionist", label: "人物肖像", englishLabel: "Explore a portrait",
        prompt: "生成一张人物肖像：一位夜班结束的年轻放映员，侧脸被银幕的反光照亮。",
        englishPrompt: "Create a portrait of a young projectionist at the end of a night shift, their profile lit by the screen.",
      },
      {
        frame: "rain", label: "探索色彩", englishLabel: "Build a palette",
        prompt: "生成一幅以靛蓝和琥珀色为主调的电影画面，用光影表现雨后街道的宁静。",
        englishPrompt: "Explore an indigo and amber palette for a quiet city street reflecting the light after rain.",
      },
    ],
  },
  audio: { title: "想创作什么声音？", englishTitle: "What would you like to hear?", starters: [] },
  video: {
    title: "想让哪个瞬间动起来？", englishTitle: "Which moment would you set in motion?",
    starters: [
      {
        frame: "theatre", label: "设计运镜", englishLabel: "Plan a camera move",
        prompt: "镜头沿着空荡的剧院缓缓推进，越过座椅，最终停在舞台中央的一盏灯上。",
        englishPrompt: "Track slowly through an empty theatre, past the seats and toward a single light at the centre of the stage.",
      },
      {
        frame: "curtain", label: "人物动作", englishLabel: "Choreograph a gesture",
        prompt: "固定中景，人物走到窗边停下，抬起手又轻轻放下，以自然光表现这个瞬间。",
        englishPrompt: "In a fixed medium shot, a person walks to the window, raises a hand, then lets it fall in natural light.",
      },
      {
        frame: "letter", label: "光影变化", englishLabel: "Study shifting light",
        prompt: "一个安静的长镜头，阳光穿过窗帘，云影缓缓扫过桌面上一封未拆的信。",
        englishPrompt: "Hold on an unopened letter on a table. Sunlight filters through the curtain as a cloud shadow passes.",
      },
    ],
  },
};
