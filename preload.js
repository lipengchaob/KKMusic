const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('musicApi', {
  resolveLink: input => call('music:resolveLink', input),
  search: (kw, limit) => call('music:search', kw, limit),
  searchSuggest: (kw, limit) => call('music:searchSuggest', kw, limit),
  getUrl: id => call('music:url', id),
  playUrl: song => call('music:playUrl', song),
  getLyric: id => call('music:lyric', id),
  matchLyric: (name, artists) => call('music:matchLyric', name, artists),
  matchLyricStrict: song => call('music:matchLyricStrict', song),
  resolveLyric: (song, opts) => call('music:resolveLyric', song, opts),
  getDetail: id => call('music:detail', id),
  recommend: () => call('music:recommend'),
  discoverPlaylists: () => call('music:discoverPlaylists'),
  discoverSections: () => call('music:discoverSections'),
  primeSong: song => call('music:primeSong', song),
  playlist: id => call('music:playlist', id),
  sources: () => call('music:sources'),
  setSource: id => call('music:setSource', id),
  addCustomSource: (url, name) => call('music:addCustomSource', url, name),
  removeCustomSource: id => call('music:removeCustomSource', id),
  listCustomSources: () => call('music:listCustomSources'),
  // 桌面歌词
  lyricShow: () => call('lyric:show'),
  lyricHide: () => call('lyric:hide'),
  lyricVisible: () => call('lyric:visible'),
  lyricLines: lines => call('lyric:lines', lines),
  lyricIndex: index => call('lyric:index', index),
  lyricProgress: clock => ipcRenderer.send('lyric:clock', clock),
  lyricStyle: style => call('lyric:style', style),
  lyricPlaying: playing => call('lyric:playing', playing),
  // 桌面歌词窗口上直接调节字号/锁定后回传主界面
  onLyricSizeChanged: cb => ipcRenderer.on('lyric:sizeChanged', (_, size) => cb(size)),
  onLyricLockChanged: cb => ipcRenderer.on('lyric:lockChanged', (_, locked) => cb(locked))
});
