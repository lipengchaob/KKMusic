# KKMusic

自己做的网络音乐播放器。白色简洁界面，参考 QQ 音乐布局，基于 Electron，支持可插拔音源与桌面歌词。

Windows 用户可直接在 [Releases](https://github.com/lipengchaob/KKMusic/releases) 下载 `KKMusic-Setup-1.0.0.exe` 安装包，双击安装即可。

## 功能

- 白色简洁主界面：发现音乐、搜索、自建折叠歌单、播放历史、设置
- 音源切换：左下角点击音源名称即可切换；支持网易云、QQ 音乐、酷我、咪咕、千千、5sing 等内置平台
- 自定义音源：在设置中粘贴 LX Music 格式的 `.js` 音源链接即可添加，脚本下载后缓存在本地沙箱运行
- 发现音乐：真实歌单，跟随当前音源变化；热门歌单 + 推荐歌单三页分页
- 搜索：记录搜索历史；播放前自动补种歌曲元信息，重启后历史歌曲仍能同源取链播放
- 歌词：自动匹配 / 音源自带歌词；软件内多行显示，桌面歌词双行错位、逐字覆盖、长句滚动、音频时钟同步
- 桌面歌词交互：锁定/解锁、鼠标穿透、拖动、拉伸、字号调整、小锁按钮悬停显示；尺寸、位置、锁定状态记忆
- 音量：小喇叭点击静音，音量下次打开自动恢复
- 桌面快捷方式：`launcher.vbs` 静默启动；Windows 下可将其发送到桌面快捷方式，图标使用 `build/icon.ico`

## 运行

需要 Node.js 18+。

```bash
npm install
npm start
```

Windows 也可以直接运行 `start.bat` 或 `launcher.vbs`（需先 `npm install`）。

图标和预览图以 `.base64` 文本形式保存在仓库中，`npm install` 时会自动还原为 `build/icon.ico`、`build/icon.png` 和 `preview.png`；也可以手动运行 `node scripts/restore-assets.js`。

## 自定义音源

音源脚本遵循 LX Music 的 `globalThis.lx` 协议（`EVENT_NAMES.request` / `on` / `send` / `request`）。在「设置 → 自定义音源」中粘贴脚本 URL 并命名，添加后即可在左下角音源列表中切换。本地保留已添加音源的 URL 和名称，下次启动自动恢复。

## 项目结构

```text
main.js                 Electron 主进程、窗口、IPC、歌词窗口管理
preload.js              主窗口 contextBridge API
lyric-preload.js        桌面歌词窗口桥接
src/index.html          主界面结构
src/style.css           界面样式
src/renderer.js         主界面逻辑、播放、歌词、歌单、历史
src/lyric.html/js       桌面歌词窗口与逐字渲染
src/audio/index.js      音源路由与管理
src/audio/custom-sources.js  LX 音源脚本加载与缓存
src/audio/script-host.js     vm 沙箱
src/audio/sources/       网易、QQ/酷我/咪咕等适配器、链接播放
build/                  应用图标
```

## 说明与免责声明

本项目仅用于个人学习和音乐播放技术实践。歌曲、封面与歌词版权归各权利人所有，项目不提供任何音源内容，也不破解或绕过任何平台的付费/版权限制；播放链接由用户自行添加的音源或公开接口返回。请遵守所在地区的法律法规，支持正版音乐。

## License

MIT
