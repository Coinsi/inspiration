# 多语言维护

产品界面的源语言是简体中文，现有英文资源与中文一起维护。网页使用 i18next 和 react-i18next。语言入口、文档方向、日期、数字、桌面菜单和 API 请求都读取同一个语种注册表。历史偏好中的 `en-US`、`zh_CN` 等值按区域逐级匹配，无法识别的值回退到简体中文。

新页面的顶栏复用 `AppearanceControls`（主题和语言）或 `AccountHeaderActions`（同时带头像）。独立登录页等没有顶栏的页面使用 `StandaloneAppearance`。网页和桌面断网恢复页的语言选项都从注册表生成。

## 更新产品文案

网页资源位于 `frontend/src/locales/<语言>/<模块>.json`。使用稳定的业务键，同一含义在模块内复用。翻译措辞改变时可以保留原键。组件通过 `useI18n()` 订阅语言变化，再调用 `t("模块:键")`。非 React 函数在调用时使用 `message()`，模块级菜单和状态表在读取标签时翻译。保留组件实例可以让用户在切换语言后继续编辑。

一句话使用一个键，数量、名称等动态内容用 `{{name}}` 命名插值。复数交给 i18next 的 `count` 和目标语言的 CLDR 类别。例如 `billing:durationWeeks` 在中文使用 `_other`，在英文使用 `_one` 和 `_other`。数字、时间和货币通过 `formatLocale()` 与 `Intl` 格式化。把状态、操作、路由、表单值和权限保存在稳定 ID 上，渲染时再取文案。

API 使用 `app.core.localization.msg` 记录系统错误的键和参数，HTTP 处理器按 `Accept-Language` 生成消息，并保留错误码、状态码与细节。后端错误资源位于 `backend/app/locales/<语言>/errors.json`。任务状态、支付设置、技能模板等接口展示文案位于同目录的 `labels.json`，在请求内通过 `display()` 获取。模块级内置目录通过 `label_ref()` 标记，在返回时调用 `render_labels()`。保存计划确认、预算或审阅提示时，使用 `reply_copy.assemble()` 标记系统片段。读取历史对话时只翻译这些片段，作品名、模型回复和用户输入保留原文。后台制作任务通过 `error_fields(msg(...))` 把系统错误的键和参数随回执保存。用户读取任务或对话时再翻译，供应商返回的诊断保留原文。明确的暂停、继续、取消和确认指令由同目录的 `commands.json` 提供。桌面原生菜单、离线页、升级窗口和浏览器授权完成页使用 `desktop/src/locales/<语言>.json`。

官网与博客编辑器中的「内容语言」管理各语言的草稿。保存后仍须发布，公开接口才会提供该版本。历史内容没有对应译稿时显示已发布的原文。作品名称、用户输入、模型创作内容和原始供应商诊断保留各自来源的语言。

## 新增一个语种

在 `frontend` 目录运行以下命令。例如新增日语时，第一条命令会创建网页、API、桌面端和 CLI 的翻译模板，并按照日语复数规则生成数量键。

```sh
npm run locales:new -- ja
```

1. 对照中文或英文目录填入翻译、具名插值和明确的操作指令。官网初始内容可以提供 `backend/app/modules/website/defaults.ja.json`，已有站点和博客可以在编辑器中制作本地化版本。
2. 在 `frontend/src/locales/languages.json` 中加入该语言。填写自称、短名称、用于 `Intl` 的区域标签、书写方向和句间分隔符。例如日语可使用 `{"name":"日本語","short":"日本語","tag":"ja-JP","dir":"ltr","sentenceSeparator":""}`。初次载入新语种时按需读取资源。
3. 运行下面的同步、校验与测试命令。同步会更新语言包入口、各端的注册表及独立 Python CLI 的内嵌译文，CI 会检查缺键、空值、意外键、插值、复数类别、新增的硬编码界面文案和无效引用。
4. 构建后在 `frontend` 运行 `node tests/header-preferences.mjs`，使用本机 Chrome 和 `desktop` 依赖中的 Playwright 自动检查顶栏位置、键盘选项、草稿与刷新行为。在 `desktop` 运行 `npm run test:smoke` 可验证断网切换与重连。新增语种时，再用该语言的长文本检查实际表单、弹窗和错误提示。

```sh
npm run locales:sync
npm run locales:check
npm run build
node --test tests/*.test.mjs
```

`frontend/tests/localization.test.mjs` 临时注册阿拉伯语，覆盖资源回退、双数和多种复数、从右到左、切换时保留输入，以及异步加载时后一次选择优先。API 与桌面端的对应回归测试分别在 `backend/tests/test_localization.py` 和 `desktop/tests/localization.test.cjs`。

## 命令行与离线目录

原生 CLI 支持 `inspiration --lang en methods`，独立 Python CLI 支持 `python inspiration.py --lang en --help`。两者依次读取显式选项、`INSPIRATION_LANG`、`LC_ALL`、`LC_MESSAGES` 和 `LANG`，并将选定语言随 API 请求发送。CLI 文案在 `cli/locales/<语言>.json` 中维护。内置创作方法的名称、步骤和示例来自后端 `labels.json`，方法编号与版本跨语言一致。

修改创作方法或 CLI 译文后，运行 `npm run locales:sync`，然后在仓库根目录使用后端 Python 环境和 Go 运行 `python cli/package.py`。这会同步离线目录、重建 Windows、macOS 和 Linux 的六个发行包并更新 SHA-256 清单。
