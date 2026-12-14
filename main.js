// ---- 启动自愈 ----
// 若进程带有 ELECTRON_RUN_AS_NODE 环境变量，Electron 会以纯 Node 模式运行，
// require('electron') 此时返回的是可执行文件路径字符串（而非 API 对象），
// 导致 app.whenReady 报错、窗口无法打开。这里检测到后清除该变量并重启为正常 GUI 模式。
const _electronProbe = require('electron');
if (typeof _electronProbe === 'string') {
  const { spawn } = require('child_process');
  const cleanEnv = Object.assign({}, process.env);
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  // main.js 就在应用根目录，直接用 __dirname 作为 app 路径最可靠
  // （以前用 dirname(resolve(argv[1]))，在 `electron.exe .` 启动时会算成上一级目录，导致子进程找不到 app、窗口不出现）
  const appDir = __dirname;
  const child = spawn(_electronProbe, [appDir], {
    env: cleanEnv, cwd: appDir, detached: true,
    stdio: 'ignore', windowsHide: false
  });
  child.on('error', () => {});
  child.unref();
  // 立即退出父进程；后续 Electron API 在 node 模式下不可用，不能继续执行
  process.exit(0);
}

const { app, BrowserWindow, ipcMain, session, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const music = require('./src/audio');

let lyricWin = null;
let mainWin = null;
let lyricIgnore = true; // 鼠标穿透状态
let lyricBoundsTimer = 0;

// 桌面歌词窗口的尺寸/位置持久化，下次打开恢复上次调整后的状态
function lyricBoundsFile() {
  return path.join(app.getPath('userData'), 'lyric-bounds.json');
}
function loadLyricBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(lyricBoundsFile(), 'utf8'));
    if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite)) return b;
  } catch (_) {}
  return null;
}
function saveLyricBounds(immediate = false) {
  if (!lyricWin || lyricWin.isDestroyed()) return;
  const bounds = lyricWin.getBounds();
  clearTimeout(lyricBoundsTimer);
  const write = () => {
    try { fs.writeFileSync(lyricBoundsFile(), JSON.stringify(bounds), 'utf8'); } catch (_) {}
  };
  if (immediate) write();
  else lyricBoundsTimer = setTimeout(write, 250);
}

function createLyricWindow() {
  if (lyricWin && !lyricWin.isDestroyed()) return lyricWin;
  const display = screen.getPrimaryDisplay().workArea;
  const saved = loadLyricBounds();
  const w = saved ? Math.max(320, Math.round(saved.width)) : 860;
  const h = saved ? Math.max(56, Math.round(saved.height)) : 120;
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const x = saved ? Math.round(clamp(saved.x, display.x, display.x + display.width - w))
                  : Math.round(display.x + (display.width - w) / 2);
  const y = saved ? Math.round(clamp(saved.y, display.y, display.y + display.height - h))
                  : display.y + display.height - h - 80;
  lyricWin = new BrowserWindow({
    width: w,
    height: h,
    x, y,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    minWidth: 320,
    minHeight: 56,
    hasShadow: false,
    fullscreenable: false,
    opacity: 1,
    webPreferences: {
      preload: path.join(__dirname, 'lyric-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  lyricWin.loadFile(path.join(__dirname, 'src', 'lyric.html'));
  // 默认鼠标穿透：不遮挡桌面其它应用，但仍能收到 hover 事件用于临时启用交互
  lyricIgnore = true;
  lyricWin.setIgnoreMouseEvents(true, { forward: true });
  lyricWin.on('closed', () => { lyricWin = null; });
  lyricWin.on('resized', () => saveLyricBounds());
  lyricWin.on('moved', () => saveLyricBounds());
  return lyricWin;
}

function sendLyric(channel, payload) {
  if (lyricWin && !lyricWin.isDestroyed()) {
    lyricWin.webContents.send(channel, payload);
  }
}

// 主窗口关闭或应用退出时，必须一并关掉桌面歌词窗口，
// 否则歌词窗口会作为独立无任务栏窗口留在桌面上。
function closeLyricWindow() {
  if (!lyricWin || lyricWin.isDestroyed()) return;
  const win = lyricWin;
  saveLyricBounds(true);
  lyricWin = null;
  win.removeAllListeners('closed');
  if (!win.isDestroyed()) win.close();
}

function createWindow() {
  const iconPath = path.join(__dirname, 'build', 'icon.ico');
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 940,
    minHeight: 600,
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    title: 'KKMusic',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false
    }
  });
  mainWin = win;
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  // 保证窗口一定显示在最前面（个别环境会以隐藏/最小化状态起窗口）
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    startupLog(`did-fail-load ${code} ${desc} ${url}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    startupLog('render-process-gone ' + JSON.stringify(details));
  });
  win.on('closed', () => { if (mainWin === win) mainWin = null; closeLyricWindow(); });
  return win;
}

// 启动日志：排障用，写在用户配置目录，不影响正常使用
function startupLog(msg) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'startup.log'), `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {}
}

process.on('uncaughtException', e => {
  startupLog('uncaughtException: ' + ((e && e.stack) || e));
});
process.on('unhandledRejection', e => {
  startupLog('unhandledRejection: ' + ((e && e.stack) || e));
});

// 单实例：重复点图标时把已有窗口提到前面，而不是再开一个看不见的新窗口
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWin || mainWin.isDestroyed()) { createWindow(); return; }
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  });

  app.whenReady().then(() => {
    startupLog('app ready');
    try {
      // 网易云音乐外链需要带 Referer 才能播放
      session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
        if (details.url.includes('music.126.net') || details.url.includes('music.163.com')) {
          details.requestHeaders['Referer'] = 'https://music.163.com/';
        }
        callback({ requestHeaders: details.requestHeaders });
      });
      createWindow();
    } catch (e) {
      startupLog('createWindow failed: ' + ((e && e.stack) || e));
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch(e => {
    startupLog('whenReady failed: ' + ((e && e.stack) || e));
  });
}

app.on('window-all-closed', () => {
  closeLyricWindow();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', closeLyricWindow);

function wrap(fn) {
  return async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  };
}

ipcMain.handle('music:resolveLink', wrap(input => music.resolveLink(input)));
ipcMain.handle('music:search', wrap((kw, limit) => music.search(kw, limit)));
ipcMain.handle('music:searchSuggest', wrap((kw, limit) => music.searchSuggest(kw, limit)));
ipcMain.handle('music:url', wrap(id => music.getPlayUrl(id)));
ipcMain.handle('music:playUrl', wrap(song => music.playUrlFor(song)));
ipcMain.handle('music:lyric', wrap(id => music.getLyric(id)));
ipcMain.handle('music:matchLyric', wrap((name, artists) => music.matchLyric(name, artists)));
ipcMain.handle('music:matchLyricStrict', wrap(song => music.matchLyricStrict(song)));
ipcMain.handle('music:resolveLyric', wrap((song, opts) => music.resolveLyric(song, opts)));
ipcMain.handle('music:detail', wrap(id => music.getDetail(id)));
ipcMain.handle('music:recommend', wrap(() => music.recommend()));
ipcMain.handle('music:discoverPlaylists', wrap(() => music.discoverPlaylists()));
ipcMain.handle('music:discoverSections', wrap(() => music.discoverSections()));
ipcMain.handle('music:primeSong', wrap(song => ({ primed: music.primeSong(song) })));
ipcMain.handle('music:playlist', wrap(id => music.playlistDetail(id)));
ipcMain.handle('music:addCustomSource', wrap((url, name) => music.addCustomSource(url, name)));
ipcMain.handle('music:removeCustomSource', wrap(id => ({ success: music.removeCustomSource(id) })));
ipcMain.handle('music:listCustomSources', wrap(() => music.listCustomSources()));
ipcMain.handle('music:sources', wrap(() => ({ current: music.getSourceId(), list: music.listSources() })));
ipcMain.handle('music:setSource', wrap(id => ({ success: music.setSource(id) })));

/* ---------- 桌面歌词 IPC ---------- */
ipcMain.handle('lyric:show', wrap(() => {
  createLyricWindow();
  lyricWin.showInactive();
  lyricWin.setAlwaysOnTop(true);
  return true;
}));
ipcMain.handle('lyric:hide', wrap(() => {
  if (lyricWin && !lyricWin.isDestroyed()) lyricWin.hide();
  return true;
}));
ipcMain.handle('lyric:visible', wrap(() => !!(lyricWin && lyricWin.isVisible())));
// 主界面 -> 歌词窗口：歌词文本、当前行、样式、播放状态
ipcMain.handle('lyric:lines', wrap(lines => { sendLyric('lyric:lines', lines); return true; }));
ipcMain.handle('lyric:index', wrap(index => { sendLyric('lyric:index', index); return true; }));
// 音频时钟锚点：低频同步，歌词窗口自行插值渲染，避免每帧跨进程转发
ipcMain.on('lyric:clock', (_e, clock) => sendLyric('lyric:clock', clock));
ipcMain.handle('lyric:style', wrap(style => { sendLyric('lyric:style', style); return true; }));
ipcMain.handle('lyric:playing', wrap(playing => { sendLyric('lyric:playing', playing); return true; }));

// 歌词窗口 -> 主进程：悬停切换鼠标穿透、拖动、关闭
ipcMain.on('lyric:hover', (_e, hovering) => {
  if (!lyricWin || lyricWin.isDestroyed()) return;
  if (hovering && lyricIgnore) {
    lyricIgnore = false;
    lyricWin.setIgnoreMouseEvents(false);
  } else if (!hovering && !lyricIgnore) {
    lyricIgnore = true;
    lyricWin.setIgnoreMouseEvents(true, { forward: true });
  }
});
ipcMain.on('lyric:drag-move', (_e, dx, dy) => {
  if (!lyricWin || lyricWin.isDestroyed()) return;
  const b = lyricWin.getBounds();
  lyricWin.setPosition(Math.round(b.x + dx), Math.round(b.y + dy));
  saveLyricBounds();
});
// 歌词窗口边缘拉伸：上下改行数，左右改每行可显示长度
ipcMain.on('lyric:resize', (_e, dir, dx, dy) => {
  if (!lyricWin || lyricWin.isDestroyed()) return;
  const d = String(dir || '');
  const b = lyricWin.getBounds();
  let { x, y, width, height } = b;
  if (d.includes('e')) width += dx;
  if (d.includes('s')) height += dy;
  if (d.includes('w')) { width -= dx; x += dx; }
  if (d.includes('n')) { height -= dy; y += dy; }
  width = Math.max(320, Math.round(width));
  height = Math.max(56, Math.round(height));
  lyricWin.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
  saveLyricBounds();
});
ipcMain.on('lyric:close', () => {
  if (lyricWin && !lyricWin.isDestroyed()) {
    saveLyricBounds(true);
    lyricWin.hide();
  }
});

// 桌面歌词窗口上的字号/锁定操作 -> 同步给主界面保存
function broadcastToMain(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w !== lyricWin && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}
ipcMain.on('lyric:setSize', (_e, size) => {
  const s = Math.max(16, Math.min(56, Number(size) || 28));
  if (lyricWin && !lyricWin.isDestroyed()) lyricWin.webContents.send('lyric:sizeChanged', s);
  broadcastToMain('lyric:sizeChanged', s);
});
ipcMain.on('lyric:lock', (_e, locked) => {
  broadcastToMain('lyric:lockChanged', !!locked);
});
