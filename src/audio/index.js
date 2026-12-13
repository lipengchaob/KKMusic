/**
 * 音源管理器（可插拔）
 * 新增音源：在 sources/ 下实现相同接口，并在 REGISTRY 中注册即可。
 * 用户可在设置里通过 source:id 切换，配置保存到本地。
 */

const path = require('path');
const fs = require('fs');

const webapi = require('./sources/webapi');
const neteaseSource = require('./sources/netease');
const { matchLyric, matchLyricStrict } = require('./lyric-matcher');

const REGISTRY = {
  netease: require('./sources/netease')
};

// 从网上现成音源库接入的平台（QQ音乐 / 酷我 / 咪咕 / 千千 / 5sing）
webapi.platforms.forEach(p => {
  REGISTRY[p.id] = webapi.create(p.id, p.name);
});

// 自定义链接播放
const link = require('./sources/link');
REGISTRY[link.id] = link;

// 用户添加的自定义音源脚本（启动时恢复）
const custom = require('./custom-sources');
Object.assign(REGISTRY, custom.restoreAdapters());

const DEFAULT_SOURCE = 'netease';

function configPath() {
  return path.join(require('electron').app.getPath('userData'), 'music-config.json');
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return { source: DEFAULT_SOURCE };
  }
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

let currentId = loadConfig().source;
if (!REGISTRY[currentId]) currentId = DEFAULT_SOURCE;

function current() {
  return REGISTRY[currentId] || REGISTRY[DEFAULT_SOURCE];
}

function setSource(id) {
  if (!REGISTRY[id]) return false;
  currentId = id;
  saveConfig({ source: id });
  return true;
}

function listSources() {
  return Object.values(REGISTRY).map(s => ({ id: s.id, name: s.name }));
}

// 链接音源解析出的歌曲 id 带 link: 前缀，无论当前选中哪个音源都路由回链接音源
function sourceForId(id) {
  const s = String(id || '');
  if (s.startsWith('link:')) return link;
  if (s.startsWith('nid:')) return neteaseSource; // 发现页兜底歌单里的网易歌曲
  if (s.startsWith('csrc:')) {
    const customId = s.slice(5).split(':')[0];
    if (REGISTRY[customId]) return REGISTRY[customId];
  }
  return current();
}
// 路由到音源前去掉仅用于标记来源的前缀
function rawId(id) {
  const s = String(id || '');
  return s.startsWith('nid:') ? s.slice(4) : id;
}

module.exports = {
  resolveLink: input => link.resolveLink(input),
  search: (kw, limit) => current().search(kw, limit),
  getPlayUrl: id => sourceForId(id).getPlayUrl(rawId(id)),
  getLyric: id => sourceForId(id).getLyric(rawId(id)),
  // 全网歌词匹配：按歌名+歌手取歌词，不依赖当前音源
  matchLyric: (name, artists) => matchLyric(name, artists),
  // 严格匹配：先按同名同歌手同时长走酷我曲库，再用网易曲库兜底
  matchLyricStrict: async song => {
    const kw = await custom.findStrictLyric(song);
    if (kw && kw.lrc) return kw;
    return matchLyricStrict(song);
  },
  getDetail: id => sourceForId(id).getDetail(rawId(id)),
  // 发现页推荐：优先当前音源；自定义音源普遍不提供推荐，用网易歌单兜底，
  // 并给 id 打上 ns: 前缀，保证点开和播放都路由回网易，不与当前音源串台。
  discoverPlaylists: async () => {
    const WANT = 50; // 热门 5 + 推荐 45（3 页 × 15）
    let list = [];
    try { list = await current().recommend(WANT); } catch (_) {}
    if (Array.isArray(list) && list.length >= WANT) return list.slice(0, WANT);
    try {
      const fallback = await neteaseSource.recommend(100);
      const arr = Array.isArray(fallback) ? fallback : [];
      // 不同音源取歌单库的不同区段：切换音源时发现页内容会跟着变
      let seed = 0;
      for (const ch of currentId) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
      const maxStart = Math.max(0, arr.length - WANT);
      const start = maxStart ? seed % (maxStart + 1) : 0;
      const picked = arr.slice(start, start + WANT);
      // 当前音源自带一部分时用自带的排在前面，其余用兜底补齐
      const own = Array.isArray(list) ? list : [];
      const seen = new Set(own.map(p => String(p.id)));
      const rest = picked.filter(p => !seen.has(String(p.id))).map(p => ({ ...p, id: 'ns:' + p.id }));
      const combined = own.concat(rest).slice(0, WANT);
      return combined;
    } catch (_) { return list; }
  },
  recommend: () => current().recommend(),
  playlistDetail: id => {
    const s = String(id || '');
    if (s.startsWith('ns:')) {
      return neteaseSource.playlistDetail(s.slice(3)).then(data => ({
        ...data,
        songs: (data.songs || []).map(song => ({ ...song, id: 'nid:' + song.id }))
      }));
    }
    return sourceForId(id).playlistDetail(id);
  },
  // 重启后把历史歌曲的完整元信息补回对应音源缓存，保证能同源取链
  primeSong: song => {
    const m = String(song && song.id || '').match(/^csrc:([^:]+):/);
    if (m && REGISTRY[m[1]] && typeof REGISTRY[m[1]].prime === 'function') {
      REGISTRY[m[1]].prime(song);
      return true;
    }
    return false;
  },
  getSourceId: () => currentId,
  setSource,
  listSources,

  // 自定义音源管理
  addCustomSource: async (url, name) => {
    const result = await custom.addSource(url, name);
    REGISTRY[result.id] = custom.createAdapter(result.id);
    return result;
  },
  removeCustomSource: id => {
    const ok = custom.removeSource(id);
    delete REGISTRY[id];
    if (currentId === id) { currentId = DEFAULT_SOURCE; saveConfig({ source: currentId }); }
    return ok;
  },
  listCustomSources: () => custom.list()
};
