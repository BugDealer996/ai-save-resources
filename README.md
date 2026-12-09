# AI Save Resources

> 任意 AI 聊天页本地重复拦截 + DeepSeek 响应缓存 + 上下文压缩 · Zero API calls

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Chrome Extension](https://img.shields.io/badge/Chrome-Manifest%20V3-4363f5.svg)](manifest.json)

🌐 **介绍网页 / Website:** https://bugdealer996.github.io/ai-save-resources/

---

## 它解决什么问题？

同一个 AI 同一对话里，反复发送相同或高度相似的内容，会白白消耗额度。AI Save Resources 在消息发出前做一次**纯本地**比对：

1. **重复拦截** — 文本在发送前、文件在选中时用相似度 ≥90% 的本地比对，命中就弹窗确认。**文件上传通道绝不拦截、绝不暂缓、绝不重派发事件**：站点像没装插件一样立即、同步收到原始 File 对象，所以「继续上传」永远成功、弹窗零延迟、适配任意 React/Vue/Shadow DOM 框架。点「取消上传」时只清空这一次选中的文件输入框（不动你已输入的问题、不动其他附件、不刷新页面、不删对话）；若该输入框里还有别的文件则一律不动，避免误删。一次上传只弹一个窗。
2. **范围隔离** — 只比较「当前 AI + 当前对话」。在 DeepSeek 问过 1+1，再去 ChatGPT 问同样的问题不会触发拦截。
3. **DeepSeek 缓存** — 精确命中的提问可直接复用本地回答，零网络请求。
4. **上下文压缩** — OpenAI 风格 messages 请求中，较早轮次用本地抽取式摘要替代，减少 token。

## 功能特性

- ✅ **任意当前 AI** — DeepSeek、ChatGPT、Claude、Gemini、Kimi、通义、豆包，或自定义 AI 页面
- ✅ **文件也能比对** — PDF / DOCX / XLSX / PPTX / TXT / Markdown / CSV / JSON / 代码文件，全部本地提取文字
- ✅ **轻量历史** — 只存时间、AI、对话 ID、相似度、类型和一小段预览，最多 100 条；不保存完整原文
- ✅ **极简玻璃卡** — 与 AI Tidy 同款单层平铺、蓝色气泡按钮，保留呼吸动画
- ✅ **中英双语自动检测** — 网页与插件运行时根据系统语言切换
- ✅ **隐私安全** — 数据只存在 `chrome.storage.local`，随时一键清空

## 工作原理

```
输入文本 / 上传文件
      │
      ▼
┌─────────────────────┐
│ 本地文本提取        │  ← fileParser.js（PDF / Office / 纯文本）
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│ 相似度 ≥90%？       │  ← similarity.js（本地算法）
└──────────┬──────────┘
     命中  │  未命中
     ┌─────┴─────┐
     ▼           ▼
 弹窗确认     正常发送
     │
 继续 / 取消 / 用缓存
```

- `src/inject.js` — MAIN world hook `fetch` / `XHR`，在用户决定前暂停请求
- `src/content.js` — 编排层：上传决策与发送拦截的调度
- `src/uploadGate.js` — 上传观察器：只读观察文件选择，绝不拦截/暂缓/重派发事件（高内聚，不依赖业务）
- `src/confirmDialog.js` — 确认弹窗 UI（上传/发送共用，按钮返回值由调用方指定，文案与行为严格一致）
- `src/decisionMemo.js` — 短期决策记忆：一次确认覆盖同一内容的整批重复事件（input+change、fetch+XHR），杜绝反复弹窗
- `src/background.js` — 缓存、统计、设置、轻量历史
- `src/similarity.js` — 纯本地相似度与紧凑指纹
- `src/sites.js` — AI 站点识别与「AI + 对话」范围键
- `src/fileParser.js` — 本地文件文字提取（PDF / DOCX / XLSX / PPTX / 任意文本）
- `src/summarizer.js` — 零依赖 TextRank + TF-IDF + MMR 摘要

## 安装

1. 从页面下载 `ai-save-resources-v9.zip` 并解压
2. 打开 Chrome，访问 `chrome://extensions`
3. 开启「开发者模式」
4. 点击「加载已解压的扩展程序」，选择含 `manifest.json` 的文件夹
5. 打开任意 AI 聊天页；已打开的页面需按 F5 刷新一次

## 本地开发

```bash
git clone https://github.com/BugDealer996/ai-save-resources.git
cd ai-save-resources
npm test
# 修改源码后，在 chrome://extensions 点击扩展的「重新加载」
```

## 项目结构

```
ai-save-resources/
├── manifest.json
├── src/
│   ├── background.js
│   ├── content.js
│   ├── fileParser.js
│   ├── i18n.js
│   ├── inject.js
│   ├── popup.css / popup.html / popup.js
│   ├── similarity.js
│   ├── sites.js
│   ├── styles.css
│   └── summarizer.js
├── vendor/             # pako + pdf.js，纯本地解析依赖
├── docs/               # GitHub Pages 介绍页
├── icons/
├── tests/
├── LICENSE
└── README.md
```

## License

[MIT](LICENSE) © BugDealer996
