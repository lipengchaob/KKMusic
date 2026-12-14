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

/* ---------- 网易云歌单/榜单歌曲：尽量用当前音源放完整版 ---------- */
// 网易云不登录基本只能拿到 30 秒试听，所以先拿歌名+歌手去当前音源找同款。
const altUrlCache = new Map(); // "歌名|歌手" -> { url, at }
const ALT_TTL = 30 * 60 * 1000;

function normText(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_·.,'’"“”()（）\[\]【】《》!！?？&+]/g, '');
}

async function findOnCurrentSource(song) {
  const name = String((song && song.name) || '').trim();
  if (!name) return null;
  const cur = current();
  if (!cur || cur.id === 'netease') return null;
  const artist = String((song && song.artists) || '').split('/')[0].trim();
  const cacheKey = normText(name) + '|' + normText(artist);
  const hit = altUrlCache.get(cacheKey);
  if (hit && Date.now() - hit.at < ALT_TTL) return hit.url;

  let list = [];
  try { list = await cur.search(artist ? `${name} ${artist}` : name, 8); } catch (_) { return null; }
  const target = normText(name);
  const scored = (list || []).map(s => {
    const n = normText(s.name);
    let sc = 0;
    if (n === target) sc = 3;
    else if (n && (n.includes(target) || target.includes(n))) sc = 2;
    return { s, sc };
  }).filter(x => x.sc > 0).sort((a, b) => b.sc - a.sc);

  for (const { s } of scored.slice(0, 3)) {
    try {
      const url = await cur.getPlayUrl(s.id);
      if (url) { altUrlCache.set(cacheKey, { url, at: Date.now() }); return url; }
    } catch (_) {}
  }
  return null;
}

module.exports = {
  resolveLink: input => link.resolveLink(input),
  search: (kw, limit) => current().search(kw, limit),
  getPlayUrl: id => sourceForId(id).getPlayUrl(rawId(id)),
  // 播放地址：网易云歌单/榜单的曲子先尝试用当前音源放完整版，失败再回落到网易试听
  playUrlFor: async song => {
    const id = String((song && song.id) || '');
    if (id.startsWith('nid:')) {
      const alt = await findOnCurrentSource(song);
      if (alt) return alt;
    }
    return module.exports.getPlayUrl(id);
  },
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
    const sections = await module.exports.discoverSections();
    return sections.reduce((acc, s) => acc.concat(s.items || []), []);
  },
  // 发现页分区：全部是曲库里的真实歌单，点进去就是完整曲目列表
  discoverSections: async () => {
    const nsItem = p => Object.assign({}, p, { id: 'ns:' + p.id });
    const CHART_PREFER = ['飙升榜', '热歌榜', '新歌榜', '原创榜', '网络热歌榜', '网易云中文说唱榜'];

    // 1) 推荐：优先当前音源自带的推荐，没有就用网易云推荐兜底
    let personalized = [];
    try { personalized = await current().recommend(30); } catch (_) {}
    if (!Array.isArray(personalized) || personalized.length < 8) {
      try { personalized = await neteaseSource.recommend(30); } catch (_) { personalized = []; }
    }

    // 2) 抖音 / 汽水热歌：直接搜曲库真实歌单，按曲目数排序，太小的歌单不要
    let douyin = [];
    try { douyin = await neteaseSource.searchPlaylists('抖音汽水热歌', 20); } catch (_) {}
    const NOISE = /儿歌|儿童|故事|胎教|白噪音/;
    douyin = douyin
      .filter(p => (p.trackCount || 0) >= 50 && !NOISE.test(p.name || ''))
      .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
      .slice(0, 8);

    // 3) 官方排行榜
    let charts = [];
    try { charts = await neteaseSource.toplists(40); } catch (_) {}
    charts = charts
      .map(p => ({ p, rank: CHART_PREFER.indexOf(p.name) }))
      .sort((a, b) => (a.rank < 0 ? 99 : a.rank) - (b.rank < 0 ? 99 : b.rank))
      .map(x => x.p)
      .slice(0, 6);

    return [
      { key: 'hot', title: '热门歌单', items: personalized.slice(0, 5).map(nsItem) },
      { key: 'douyin', title: '抖音 · 汽水热歌', sub: '曲库真实歌单，曲目完整', items: douyin.map(nsItem) },
      { key: 'charts', title: '排行榜', sub: '官方榜单，整榜曲目', items: charts.map(nsItem) },
      { key: 'more', title: '音源推荐歌单', items: personalized.slice(5).map(nsItem) }
    ];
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
