const { contextBridge, ipcRenderer } = require('electron');

// 桌面歌词窗口专用桥：接收歌词/样式更新，上报悬停与拖动
contextBridge.exposeInMainWorld('lyricBridge', {
  onLines: cb => ipcRenderer.on('lyric:lines', (_, lines) => cb(lines)),
  onIndex: cb => ipcRenderer.on('lyric:index', (_, index) => cb(index)),
  onClock: cb => ipcRenderer.on('lyric:clock', (_, clock) => cb(clock)),
  onProgress: cb => ipcRenderer.on('lyric:progress', (_, pct) => cb(pct)),
  onStyle: cb => ipcRenderer.on('lyric:style', (_, style) => cb(style)),
  onPlaying: cb => ipcRenderer.on('lyric:playing', (_, playing) => cb(playing)),
  onSizeChanged: cb => ipcRenderer.on('lyric:sizeChanged', (_, size) => cb(size)),
  setSize: size => ipcRenderer.send('lyric:setSize', size),
  setLock: locked => ipcRenderer.send('lyric:lock', locked),
  hover: hovering => ipcRenderer.send('lyric:hover', hovering),
  dragMove: (dx, dy) => ipcRenderer.send('lyric:drag-move', dx, dy),
  resize: (dir, dx, dy) => ipcRenderer.send('lyric:resize', dir, dx, dy),
  close: () => ipcRenderer.send('lyric:close')
});
