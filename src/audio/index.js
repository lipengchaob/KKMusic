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

/* ---------- 发现页“音源推荐歌单”：分类热门歌单池（多页） ---------- */
const MORE_MAX = 120;              // 推荐区最多 120 张，约 8 页
const MORE_TTL = 10 * 60 * 1000;   // 歌单池缓存 10 分钟，翻页/切页不重复请求
const MORE_CATS = ['抖音', '热歌', '华语', '流行', '民谣', '摇滚', '说唱', '电子'];
let morePoolCache = { at: 0, items: [] };

async function buildMorePool() {
  if (Date.now() - morePoolCache.at < MORE_TTL && morePoolCache.items.length) {
    return morePoolCache.items;
  }
  const batches = await Promise.all(
    MORE_CATS.map(cat => neteaseSource.categoryPlaylists(cat, 40, 0).catch(() => []))
  );
  const seen = new Set();
  const out = [];
  for (const arr of batches) {
    for (const p of Array.isArray(arr) ? arr : []) {
      if (!p || !p.id) continue;
      const k = String(p.id);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(p);
    }
  }
  if (out.length) morePoolCache = { at: Date.now(), items: out };
  return out;
}

module.exports = {
  resolveLink: input => link.resolveLink(input),
  search: (kw, limit) => current().search(kw, limit),
  // 搜索联想：当前音源（真正能播的曲库）与网易搜索结果合并，
  // 按热度打分排序（音源排位越靠前热度越高，网易结果用 pop），同名去重
  searchSuggest: async (kw, limit = 8) => {
    const key = String(kw || '').trim();
    if (!key) return [];
    const n = Math.max(1, Math.min(12, Number(limit) || 8));
    const jobs = [];
    const cur = current();
    if (cur && cur.id !== 'link') {
      jobs.push(cur.search(key, n + 4).then(list =>
        (list || []).map((s, i) => ({ name: s.name || '', artists: s.artists || '', score: 120 - i * 5 }))
      ).catch(() => []));
    }
    jobs.push(neteaseSource.suggestSongs(key, n + 4).then(list =>
      (list || []).map(s => ({ name: s.name, artists: s.artists, score: Number(s.pop) || 0 }))
    ).catch(() => []));

    const groups = await Promise.all(jobs);
    const nk = normText(key);
    const all = [].concat(...groups).filter(x => x.name);
    // 只留歌名或歌手真的含关键词的结果，避免联想里混进无关歌曲
    const hit = all.filter(x => normText(x.name).includes(nk) || normText(x.artists).includes(nk));
    const merged = (hit.length ? hit : all).sort((a, b) => b.score - a.score);
    const seen = new Set();
    const out = [];
    for (const it of merged) {
      const k = normText(it.name);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push({ name: it.name, artists: it.artists, pop: it.score });
      if (out.length >= n) break;
    }
    return out;
  },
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
    try { personalized = await current().recommend(60); } catch (_) {}
    if (!Array.isArray(personalized) || personalized.length < 8) {
      try { personalized = await neteaseSource.recommend(60); } catch (_) { personalized = []; }
    }

    const [douyinRaw, chartRaw, pool] = await Promise.all([
      // 2) 抖音 / 汽水热歌：直接搜曲库真实歌单，按播放量排序，太小的歌单不要
      neteaseSource.searchPlaylists('抖音汽水热歌', 30).catch(() => []),
      // 3) 官方排行榜（歌单热度）：整榜曲目，点进去就是完整榜单
      neteaseSource.toplists(40).catch(() => []),
      // 4) 分类热门歌单池：撑起多页推荐
      buildMorePool()
    ]);

    const NOISE = /儿歌|儿童|故事|胎教|白噪音/;
    const douyin = (Array.isArray(douyinRaw) ? douyinRaw : [])
      .filter(p => (p.trackCount || 0) >= 50 && !NOISE.test(p.name || ''))
      .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
      .slice(0, 12);

    // 榜单按常用榜单优先排序，一排 6 个
    const charts = (Array.isArray(chartRaw) ? chartRaw : [])
      .map(p => ({ p, rank: CHART_PREFER.indexOf(p.name) }))
      .sort((a, b) => (a.rank < 0 ? 99 : a.rank) - (b.rank < 0 ? 99 : b.rank))
      .map(x => x.p)
      .slice(0, 6);

    // 推荐区：个人推荐在前，分类热门补齐，去重后最多 120 张（分页约 8 页）
    const seen = new Set();
    const more = [];
    for (const p of (Array.isArray(personalized) ? personalized.slice(5) : []).concat(pool)) {
      if (!p || !p.id) continue;
      const k = String(p.id);
      if (seen.has(k)) continue;
      seen.add(k);
      more.push(nsItem(p));
      if (more.length >= MORE_MAX) break;
    }

    return [
      { key: 'hot', title: '热门歌单', items: personalized.slice(0, 5).map(nsItem) },
      { key: 'douyin', title: '抖音 · 汽水热歌', sub: '曲库真实歌单，曲目完整', items: douyin.map(nsItem) },
      { key: 'charts', title: '排行榜', sub: '官方榜单，整榜曲目', items: charts.map(nsItem) },
      { key: 'more', title: '音源推荐歌单', sub: `${more.length} 张`, items: more }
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
