# README 配图与样片

[中文首页](../../README.md) · [English](../../README.en.md) · [文档导航](../README.md)

两份 README 使用同一组演示材料《没有寄出的信》。三个镜头取自 Inspiration 自有的[横幅原画](../../frontend/public/images/cinema-triptych.webp)，素材来源见[放映室记录](../../frontend/public/films/CREDITS.txt)。

## 镜头与封面

| 画面 | 时间 | 设置 |
| --- | --- | --- |
| [书店外](../../frontend/public/films/train1.webp) | 0–4 秒 | 推近 |
| [夜车过江](../../frontend/public/films/train2.webp) | 4–10 秒 | 跟移，字幕「天亮后，我在渡口等你。」 |
| [雾散之前](../../frontend/public/films/train3.webp) | 10–14 秒 | 固定 |

镜头顺序和时长来自[样片目录](../../frontend/src/components/film/catalog.ts)的 `train` 条目。正文中的镜头名链接到对应的公开镜头。更换样片时同步更新两份 README 的图片、链接、替代文字和时长。

[桌面封面](letter-cover.webp)与[窄屏封面](letter-cover-mobile.webp)使用第二镜、品牌色和三段时间尺。播放头对应第 4 秒的切点。两版均为静态 WebP，网页宽度不超过 600 像素时优先使用窄屏版。

## 复现演示

1. 打开[夜车过江](https://coinisi.com/?study=train&shot=2)，选 **台词 / 旁白**，输入上表中的文字。用深色主题截取[分镜窗口](letter-study.webp)。保留原始时长与运镜。
2. 在独立的演示环境中把分镜带入同名项目。按[首页教程](../../README.md#第一次剪一段样片)创建副本，送入新时间线，保留静帧运镜并勾选添加字幕。
3. 在第 4 秒选中字幕片段。用深色主题截取[桌面剪辑](letter-timeline.webp)、[窄屏剪辑](letter-timeline-mobile.webp)和英文界面（[桌面](letter-timeline-en.webp)、[窄屏](letter-timeline-en-mobile.webp)）。英文界面保留项目本身的中文片名和字幕。
4. 从工作台导出 14 秒的无声样片，转成[首页循环短片](letter-film.webp)。确认第 4 秒字幕出现、第 10 秒字幕消失。建议在浏览器里看完一轮，确认结尾会回到书店。启用「减少动态效果」时，首页改用三镜横幅。

把导出的文件命名为 `letter.mp4`，在文件所在目录运行下面的命令。只把生成的 `letter-film.webp` 放到本目录，两份 README 共用它。

```bash
ffmpeg -i letter.mp4 -an -vf "fps=12,scale=928:-2:flags=lanczos,format=yuv420p" -c:v libwebp_anim -loop 0 -compression_level 6 -quality 68 letter-film.webp
```

暂停与调整的[桌面图](letter-revision.webp)和[窄屏图](letter-revision-mobile.webp)截自当前创作对话组件，沿用[浏览器演示场景](../../frontend/tests/director-workflow-browser.mjs)的运行方式，把示例数据换成这三镜。在「生成镜头视频」阶段暂停，点「调整本步」，输入第二镜的拍摄要求。对话和进度均为演示数据，未向模型服务商发起请求。

更新前请检查截图和视频中是否有私人素材、真实账号、密钥或非演示对话。更新后检查深浅主题、桌面和窄屏、三个镜头的直达链接以及样片下载。

## 历史配图

《雨夜归途》的[创作对话](creative-conversation.webp)和[剪辑成片](film-editing.webp)来自隔离的本地演示环境，画面取自[三帧氛围图](../../frontend/public/images/studio-scenes.webp)。对话比较三种开场光线，时间线依次放入「雨夜街头」「旧巷回声」「天光将明」，片长分别为 5、4、3 秒。

`brand-banner.svg`、`workbench.png`、`asset-library.png`、`skill-install.png`、`journal.png`、`story-bible.png` 和 `storyboard.png` 保留供较早文档引用。
