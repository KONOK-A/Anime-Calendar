<div align="center">
  <img src="public/favicon.svg" alt="番时记图标" width="56" height="56" />
  <h1>番时记 · 日本新番日历</h1>
  <p>查看季度新番、每周常规网络配信排期与本地追番管理，支持浅深主题，适配桌面和手机。</p>
  <p>
    <a href="https://anime.starisle.cc"><strong>在线访问 anime.starisle.cc →</strong></a>
  </p>
  <p>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-24.19%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 24.19+" height="20" /></a>
    <a href="https://vuejs.org/"><img src="https://img.shields.io/badge/Vue-3-4FC08D?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3" height="20" /></a>
    <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 6" height="20" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" height="20" /></a>
  </p>
</div>

<p align="center">
  <img src="docs/images/weekly-light.webp" alt="番时记本周番表界面预览" width="100%" />
</p>

## 功能介绍

### 本周番表

- **常规网络配信排期**：优先采用已核实的常规网络配信时间（含跨季续播），缺少可信时刻的作品单独归入「排期待定」。
- **今日聚焦与多视图**：顶部展示「今日放送」轮播焦点，页面底部提供「今日片单」；支持**竖列**与**横排**布局切换、**只看追番**筛选，以及卡片快捷追番与复制片名。
- **双时区切换**：默认显示**北京时间（UTC+8）**，可随时切换为**日本时间（UTC+9）**。

---

### 季度目录与全站搜索

- **多维筛选与排序**：按年份与四季浏览 TV / Web 动画，支持本季关键词与别名筛选，以及**首播顺序**、**综合评分**排序。
- **全站跨季搜索**：支持按中文名、原名或别名在全站已收录作品中快速检索。
- **灵活浏览密度**：桌面端支持 **4 / 5 / 6 列**（舒展 / 标准 / 紧凑）卡片密度切换。

<p align="center">
  <img src="docs/images/season-light.webp" alt="番时记季度目录界面，展示综合评分排序、筛选栏与多列卡片" width="100%" />
</p>

---

### 作品详情与多站评分

- **多来源综合评分**：汇聚 **Bangumi**、**MyAnimeList**、**Filmarks**、**AniList** 四个站点的评分与评分人数，换算为 10 分制后按评分人数加权，并按首播季度校正各站评分尺度，并保留各站原始分数与跳转链接。
- **完整作品资料**：集中查看故事简介（支持展开原文）、默认网络配信与原放送参考、制作阵容、主要角色与 CV，以及直达作品官网和各播放平台的链接（标注对应地区信息）。

<p align="center">
  <img src="docs/images/detail-light.webp" alt="番时记作品详情界面，展示多站评分来源、故事简介与放送信息" width="100%" />
</p>

---

### 我的追番与本地备份

- **近期更新排期**：「近期排期」汇总已收藏作品未来七天的参考更新安排。
- **观看记录与清单整理**：支持记录观看状态（想看 / 在看 / 看完 / 搁置 / 弃番）、已看集数、计划观看日期、个人评分与备注；支持新建与置顶**自定义清单**，并提供「待整理」、归档与批量管理。
- **本地存储与备份**：收藏和追番记录保存在当前浏览器中，不依赖账号，也不同步到云端；支持导出与导入 **JSON 备份**（含完整追番记录或仅收藏），导入前可预览变更并合并保留本机已有记录。

<p align="center">
  <img src="docs/images/watchlist-dark.webp" alt="番时记我的追番深色界面，展示观看进度、个人评分、备注与自定义清单" width="100%" />
</p>

---

### 浅深主题与移动端适配

支持**浅色**、**深色**及**跟随系统**主题切换；移动端针对触控与安全区做了布局适配，提供按日点选番表与底部快捷导航栏。

<div align="center">
  <table>
    <tr>
      <td align="center">
        <img src="docs/images/mobile-weekly-light.webp" alt="移动端本周番表（浅色主题）" width="280" /><br />
        <sub>移动端 · 本周番表（浅色）</sub>
      </td>
      <td align="center">
        <img src="docs/images/mobile-detail-dark.webp" alt="移动端作品详情（深色主题）" width="280" /><br />
        <sub>移动端 · 作品详情（深色）</sub>
      </td>
    </tr>
  </table>
</div>

<details>
  <summary>查看桌面端浅色 / 深色主题对比</summary>
  <br />
  <table>
    <tr>
      <td align="center">
        <img src="docs/images/weekly-light.webp" alt="桌面端浅色主题" /><br />
        <sub>浅色主题</sub>
      </td>
      <td align="center">
        <img src="docs/images/weekly-dark.webp" alt="桌面端深色主题" /><br />
        <sub>深色主题</sub>
      </td>
    </tr>
  </table>
</details>

## 本地运行

先安装 **Node.js 24.19+**（24 系列，含 npm）。下载并解压源码，在包含 `package.json` 的项目目录打开终端，依次执行：

```sh
npm ci
npm run build
npm start
```

启动后在浏览器访问 `http://127.0.0.1:4317`，在终端按 `Ctrl+C` 停止服务。

- **首次启动**：网站自动创建本地 SQLite 数据库 `.local/anime-calendar.sqlite`。有旧版目录缓存时自动导入，首次使用且没有缓存时需要联网。之后启动优先展示已保存的目录，过期后在后台更新。
- **Windows 快捷启动**：完成首次依赖安装与构建后，后续可直接双击项目根目录的 `start.cmd` 启动。
- **数据迁移**：追番收藏按浏览器与访问地址隔离，如需在在线版与本地实例之间迁移，请在「我的追番」页面使用 JSON 导入 / 导出备份。
- **旧版数据导入**：首次启动会自动导入旧缓存。需要手动导入时，先关闭本机服务，运行 `npm run data:sqlite`。导入会校验数据库完整性并回读目录，失败时回滚事务。后续作品详情和评分只读写 SQLite。原始来源文件和海报仍保存在本地，浏览器里的追番记录独立保存。

## 数据与许可

- **排期说明**：排期采用已收录的常规网络配信时间，缺少可信时刻时列为待定；周期推算仅供参考，实际更新与地区限制以官方和播放平台为准。
- **数据来源**：
  - 基础目录来自 [bangumi-data](https://github.com/bangumi-data/bangumi-data)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)），经过筛选与人工修正。
  - 作品资料与当前放送名单来自 [Bangumi API](https://github.com/bangumi/api)。
  - 可通过 [Annict](https://annict.com/) 发现当季和下季新作，结合 Bangumi 条目及官网公告核对。未核实的排期和分集数不会直接替换本站记录。未配置 Annict 时仍可使用基础目录及已核实的补充作品。
  - [Bangumi Archive](https://github.com/bangumi/Archive) 提供历史动画的中文名、别名、简介和评分等资料。可在安装开发依赖并完成构建后运行 `npm run data:archive` 更新本地索引。首次下载约 474 MB，版本相同时跳过下载。启动或刷新目录时加载索引，未安装索引也能正常浏览。
  - 外站评分编号参考 [Rhilip / BangumiExtLinker](https://github.com/Rhilip/BangumiExtLinker)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)，经筛选与校对）和 [anime-and-manga / lists](https://github.com/anime-and-manga/lists)。服务每周在后台核对缺失的编号，保留人工校对结果。电影与电视动画分别关联 Filmarks 条目。
  - **番时记综合评分 V1.0** 保留各站原始分和人数。至少一站有 10 人评分才参与评分筛选和排名。没有有效人数的来源不参与计算，单站分按十分制展示并注明来源。
  - 各站按 `n² / (n² + 900)` 加权，`n` 为该站评分人数。Bangumi、MyAnimeList、Filmarks、AniList 的尺度校正值从 2010 年冬季的 `+0.2 / −0.1 / −0.3 / +0.2` 按季度平滑过渡到 2025 年冬季的 `+0.9 / −0.4 / −0.3 / −0.2`，区间外沿用最近端点。将校正值的加权平均限制在各站分数相对加权均分的加权平均绝对偏差的一半以内，再加回均分并保留一位小数。
  - 外部数据的使用遵循相应来源规则。
- **技术栈与开源许可**：使用 Vue 3、TypeScript、Vite 和 Express。代码采用 [MIT License](LICENSE)，霞鹜文楷字体遵循 [OFL](public/fonts/OFL-LXGWWenKai.txt)。
