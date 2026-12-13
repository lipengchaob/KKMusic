/**
 * 用户自定义音源管理（LX Music .js 音源脚本）
 * 用户添加脚本 URL -> 下载 -> 沙箱加载 -> 注册为音源。
 * 脚本提供 musicUrl/lyric/pic 能力；搜索仍由内置平台音源完成，
 * 播放时把歌曲信息交给脚本解析出播放直链。
 */

const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { loadScript } = require('./script-host');

const webapi = require('./sources/webapi');
const netease = require('./sources/netease');

// 搜索与取链共用的内置适配器实例（同一实例命中搜索缓存，保证同源取链）
const BUILTIN = {
  netease,
  qq: webapi.create('qq', 'QQ音乐'),
  kuwo: webapi.create('kuwo', '酷我音乐'),
  migu: webapi.create('migu', '咪咕音乐'),
  qianqian: webapi.create('qianqian', '千千音乐'),
  fivesing: webapi.create('fivesing', '5sing')
};

/**
 * 快速验证一个链接是否真的能返回音频（避免脚本返回 404/302/HTML 假链接）
 * 用 Range 只取前 1KB，不下载整首。
 */
function verifyAudioUrl(url) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    try {
      const mod = String(url).startsWith('https') ? https : http;
      const req = mod.get(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Range': 'bytes=0-1023' },
        timeout: 8000,
        rejectUnauthorized: false
      }, res => {
        const status = res.statusCode;
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        let bytes = 0;
        res.on('data', c => { bytes += c.length; if (bytes >= 1024) res.destroy(); });
        res.on('close', () => {
          const ok = (status === 200 || status === 206) && bytes > 0 &&
            !ct.includes('text/html') && !ct.includes('application/json');
          finish(ok);
        });
        res.on('error', () => finish(false));
      });
      req.on('error', () => finish(false));
      req.setTimeout(8000, () => { req.destroy(); finish(false); });
    } catch (_) { finish(false); }
  });
}

// 酷我内置直链适配器（最可靠的兜底，实测周杰伦/林俊杰等主流歌曲均可播）
let fallbackAdapter = null;
function getFallback() {
  if (!fallbackAdapter) fallbackAdapter = webapi.create('kuwo', '酷我音乐');
  return fallbackAdapter;
}

/** 兜底：按歌名+歌手用酷我内置直链搜索取链 */
async function fallbackPlayUrl(song) {
  try {
    const name = song && song.name ? String(song.name) : '';
    const artist = song && song.artists ? String(song.artists).split(/[\/、,]/)[0].trim() : '';
    if (!name) return null;
    const query = artist ? (name + ' ' + artist) : name;
    const list = await getFallback().search(query, 5);
    if (!list.length) return null;
    // 优先匹配歌手一致的结果
    let target = list[0];
    if (artist) {
      const hit = list.find(s => s.artists && s.artists.includes(artist)) ||
                  list.find(s => s.name && s.name.replace(/\s*\(.*\)/g, '') === name.replace(/\s*\(.*\)/g, ''));
      if (hit) target = hit;
    }
    const url = await getFallback().getPlayUrl(target.id);
    return url || null;
  } catch (_) { return null; }
}

let configPathFn = null;
function configPath() {
  if (configPathFn) return configPathFn();
  try {
    return path.join(require('electron').app.getPath('userData'), 'custom-sources.json');
  } catch {
    return path.join(require('os').tmpdir(), 'kkmusic-custom-sources.json');
  }
}

function loadConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return Array.isArray(data.sources) ? data.sources : [];
  } catch {
    return [];
  }
}

function saveConfig(list) {
  try {
    fs.writeFileSync(configPath(), JSON.stringify({ sources: list }, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function download(url) {
  return new Promise((resolve, reject) => {
    try {
      const mod = url.startsWith('https') ? https : http;
      const req = mod.get(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KKMusic/1.0' },
        timeout: 15000
      }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          resolve(download(new URL(res.headers.location, url).href));
          return;
        }
        if (res.statusCode !== 200) { reject(new Error('下载失败：HTTP ' + res.statusCode)); return; }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => { data += c; });
        res.on('end', () => resolve(data));
      });
      req.on('error', e => reject(new Error('下载失败：' + e.message)));
      req.setTimeout(15000, () => { req.destroy(); reject(new Error('下载超时')); });
    } catch (e) {
      reject(new Error('无效的 URL：' + e.message));
    }
  });
}

// 已加载的脚本宿主，key = 音源 id
const loaded = new Map();

/**
 * 添加自定义音源
 * @param {string} url 脚本 URL
 * @param {string} name 用户自定义名称（可选）
 */
async function addSource(url, name) {
  const target = String(url || '').trim();
  if (!target) throw new Error('请输入脚本链接');
  if (!/^https?:\/\//i.test(target)) throw new Error('链接需以 http:// 或 https:// 开头');

  const code = await download(target);
  if (code.length < 100) throw new Error('脚本内容太短，可能不是有效的音源脚本');

  const host = loadScript(code);
  const id = 'custom_' + require('crypto').createHash('md5').update(target).digest('hex').slice(0, 8);
  const displayName = String(name || '').trim() || host.meta.name || '自定义音源';

  const sources = loadConfig();
  const existing = sources.findIndex(s => s.id === id);
  const entry = { id, url: target, name: displayName, version: host.meta.version || '', addedAt: Date.now() };
  if (existing >= 0) sources[existing] = entry;
  else sources.push(entry);
  saveConfig(sources);

  loaded.set(id, { host, entry });
  return { id, name: displayName, version: host.meta.version || '', platforms: Object.keys(host.sources) };
}

function removeSource(id) {
  const sources = loadConfig().filter(s => s.id !== id);
  saveConfig(sources);
  loaded.delete(id);
  return true;
}

function list() {
  return loadConfig().map(s => ({ id: s.id, name: s.name, url: s.url, version: s.version }));
}

async function ensureLoaded(id) {
  if (loaded.has(id)) return loaded.get(id).host;
  const entry = loadConfig().find(s => s.id === id);
  if (!entry) throw new Error('音源不存在');
  const code = await download(entry.url);
  const host = loadScript(code);
  loaded.set(id, { host, entry });
  return host;
}

// 常见歌曲的原唱，避免纯歌名搜索时翻唱版排在前面
const ORIGINAL_ARTIST = {
  '晴天': '周杰伦', '七里香': '周杰伦', '稻香': '周杰伦', '青花瓷': '周杰伦',
  '夜曲': '周杰伦', '告白气球': '周杰伦', '搁浅': '周杰伦', '双截棍': '周杰伦',
  '简单爱': '周杰伦', '枫': '周杰伦', '彩虹': '周杰伦', '千里之外': '周杰伦',
  '起风了': '买辣椒也用券', '孤勇者': '陈奕迅', '富士山下': '陈奕迅'
};

/** 内置搜索适配器：搜索得到歌曲信息，并为每首歌打上来源平台标记 */
async function searchWithBuiltIn(keyword, limit) {
  const candidates = [];
  // 顺序即优先级：酷我在前，晴天等周杰伦歌曲可拿到正确 id（228908）
  const order = ['kuwo', 'migu', 'qq', 'netease'];
  for (const p of order) {
    try {
      const songs = await BUILTIN[p].search(keyword, limit);
      songs.forEach(s => candidates.push({ ...s, _platform: p }));
    } catch (_) {}
  }
  // QQ 官方搜索页排序更接近“原唱优先”，补一路候选，避免翻唱版排第一
  try {
    const url = `http://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(keyword)}&format=json&n=${limit}&p=1`;
    const json = await httpJson(url);
    const list = (json && json.data && json.data.song && json.data.song.list) || [];
    list.forEach(s => candidates.push({
      id: s.songmid,
      name: s.songname || s.name || '',
      artists: (s.singer || []).map(x => x.name).filter(Boolean).join(' / '),
      album: s.albumname || '',
      duration: (s.interval || 0) * 1000,
      pic: '',
      _platform: 'qq',
      _direct: true
    }));
  } catch (_) {}
  const seen = new Set();
  const unique = candidates.filter(s => {
    const k = s.name + '|' + s.artists;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // 按相关性排序：歌名完全一致 > 包含关键词 > 其它；避免《搁浅》排在《七里香》前面
  const parts = String(keyword || '').trim().split(/\s+/).filter(Boolean);
  const qName = normText(parts[0] || '');
  const qArtist = normText(parts.slice(1).join(' '));
  // 同一“歌名+歌手”在多个平台都出现，通常才是原唱版本；翻唱版只在单一平台出现
  const freq = new Map();
  unique.forEach(s => {
    const k = normText(s.name) + '|' + normText(s.artists);
    freq.set(k, (freq.get(k) || 0) + 1);
  });
  const rank = s => {
    const n = normText(s.name);
    const key = normText(s.name) + '|' + normText(s.artists);
    let score = 0;
    if (n === qName) score += 100;
    else if (n.includes(qName) || qName.includes(n)) score += 55;
    else score += Math.max(0, 20 - Math.abs(n.length - qName.length) * 3);
    if (qArtist && normText(s.artists).includes(qArtist)) score += 30;
    const original = ORIGINAL_ARTIST[n];
    if (original && normText(s.artists).includes(normText(original))) score += 120;
    score += Math.min(18, (freq.get(key) || 1) * 6); // 多平台重复出现的版本优先
    if (s._direct) score += 5;
    const metaText = `${s.name} ${s.artists} ${s.album || ''}`;
    if (/live|现场|钢琴|伴奏|翻唱|cover|女声版|男声版|dj/i.test(metaText)) score -= 80;
    return score;
  };
  return unique.sort((a, b) => rank(b) - rank(a)).slice(0, limit);
}

function normText(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_()（）\[\]【】《》:：·]/g, '').trim();
}
function firstArtist(s) {
  return String(s || '').split(/[\/、,，&]/)[0].trim();
}

/** 简单的 http JSON 请求（走 http，避免代理环境变量差异导致取不到） */
function httpJson(url, headers = {}) {
  return new Promise(resolve => {
    try {
      const req = http.get(url, {
        headers: Object.assign({ 'User-Agent': 'curl/8.4.0', 'Accept': '*/*' }, headers),
        timeout: 8000
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => { data += c; });
        res.on('end', () => { try { resolve(JSON.parse(data)); } catch (_) { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => { req.destroy(); resolve(null); });
    } catch (_) { resolve(null); }
  });
}

/** QQ 音乐歌词：用严格匹配到的 songmid 取原版歌词 */
async function fetchQqLyric(songmid, song) {
  const url = `http://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}&g_tk=5381&format=json&nobase64=1`;
  const json = await httpJson(url, { 'Referer': 'https://y.qq.com/' });
  const lrc = json && json.lyric;
  if (!lrc || !/\[\d{1,3}:\d{2}/.test(lrc)) return null;
  if (song && (song.name || song.artists)) {
    const head = lrc.split('\n').slice(0, 8).map(normText).join('|');
    const n = normText(song.name), a = normText(firstArtist(song.artists));
    if (n && !head.includes(n)) return null;
    if (a && !head.includes(a)) return null;
  }
  return { lrc, trans: (json.trans && json.trans !== 'undefined') ? json.trans : '' };
}

/**
 * 酷我官方歌词接口：用同源的 musicId 直接取原版歌词。
 * 走 http（不是 https），这样无论从快捷方式还是终端启动、有没有代理环境变量都能取到。
 */
function fetchKuwoLyric(rawId, song) {
  return new Promise(resolve => {
    try {
      const url = `http://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(rawId)}`;
      const req = http.get(url, {
        headers: { 'User-Agent': 'curl/8.4.0', 'Accept': '*/*' },
        timeout: 8000
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => { data += c; });
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const list = json && json.data && json.data.lrclist;
            if (!Array.isArray(list) || !list.length) return resolve(null);
            // 严格校验：歌词开头必须能对应上正在播放的歌名或歌手，防止 ID 串台
            if (song && (song.name || song.artists)) {
              const head = list.slice(0, 6).map(x => normText(x.lineLyric)).join('|');
              const name = normText(song.name);
              const artist = normText(firstArtist(song.artists));
              if (name && !head.includes(name)) return resolve(null);
              if (artist && !head.includes(artist)) return resolve(null);
            }
            const pad = (n, len = 2) => String(Math.max(0, Math.floor(n))).padStart(len, '0');
            const lrc = list.map(item => {
              const t = parseFloat(item.time) || 0;
              const m = Math.floor(t / 60), s = Math.floor(t % 60), cs = Math.round((t % 1) * 100);
              return `[${pad(m)}:${pad(s)}.${pad(cs)}]${String(item.lineLyric || '').trim()}`;
            }).join('\n');
            resolve(/\[\d{1,3}:\d{2}/.test(lrc) ? { lrc, trans: '' } : null);
          } catch (_) { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => { req.destroy(); resolve(null); });
    } catch (_) { resolve(null); }
  });
}

// 内置平台 -> LX 脚本里的音源键（星海等脚本用 wy/kw/tx 这类短名）
const SCRIPT_SOURCE_KEY = {
  netease: 'wy', qq: 'tx', kuwo: 'kw', migu: 'mg', qianqian: 'qs', fivesing: 'fc'
};

/** 把播放器 Song 转成脚本需要的 musicInfo（尽量带齐 hash/songmid/id） */
function toMusicInfo(song, platform) {
  let rawId = String(song.id || '');
  if (rawId.startsWith('csrc:')) rawId = rawId.split(':').slice(2).join(':'); // 去掉 csrc:<音源id>: 前缀
  else if (rawId.startsWith('link:')) rawId = rawId.slice(5);
  const info = {
    id: rawId,
    songmid: rawId,
    hash: rawId,
    name: song.name,
    songname: song.name,
    artist: song.artists,
    singer: song.artists,
    album: song.album
  };
  return info;
}

/** 为一个自定义音源 id 创建统一音源适配器 */
function createAdapter(id, platformHint) {
  const platform = platformHint || 'kw';
  const cache = new Map();

  return {
    id,
    name: (list().find(s => s.id === id) || {}).name || '自定义音源',

    // 用完整歌曲对象补种缓存：重启后历史歌曲只剩 id，
    // 需要把搜索时拿到的 _platform 等元信息放回缓存才能同源取链。
    prime(song) {
      if (song && song.id) cache.set(String(song.id), song);
    },

    async search(keyword, limit = 30) {
      const songs = await searchWithBuiltIn(keyword, limit);
      const tagged = songs.map(s => {
        const newId = 'csrc:' + id + ':' + s.id;
        cache.set(newId, s);
        return { ...s, id: newId };
      });
      return tagged;
    },

    async getPlayUrl(songId) {
      const song = cache.get(String(songId)) || { id: String(songId), name: '' };
      // 关键：每首歌都带来源平台标记，取链必须用同一平台 + 同一 id。
      // 绝不能把一个平台的 id 喂给另一个平台，否则会串台（例：酷我 228908=晴天，
      // 当成网易云 id 就变成邓丽君《人面桃花》）。
      const srcPlatform = song._platform || null;
      const rawSongId = String(song.id || '').replace(/^csrc:[^:]+:/, '');

  // 1) 同源取链：用搜索时的同一内置适配器，保证音频与歌名一致
  if (srcPlatform && BUILTIN[srcPlatform]) {
    try {
      const url = await BUILTIN[srcPlatform].getPlayUrl(rawSongId);
      if (url && await verifyAudioUrl(url)) return url;
    } catch (_) {}
  }

  // 1.5) 缓存丢失（重启后历史歌曲）时按歌名+歌手重新搜索，
  // 拿回同源 id 和 _platform 再取链，避免无音源可播放。
  if (!srcPlatform && song.name) {
    try {
      const again = await searchWithBuiltIn(`${song.name} ${song.artists || ''}`.trim(), 8);
      const key = String(song.name).replace(/\s/g, '');
      const hit = again.find(s => String(s.name || '').replace(/\s/g, '') === key) || again[0];
      if (hit && BUILTIN[hit._platform]) {
        const url = await BUILTIN[hit._platform].getPlayUrl(hit.id);
        if (url && await verifyAudioUrl(url)) return url;
      }
    } catch (_) {}
  }

      // 2) 脚本取链只尝试“来源平台对应的那一个”，不跨平台；且校验链接有效
      try {
        const host = await ensureLoaded(id);
        const info = toMusicInfo(song, srcPlatform || platform);
        const keys = Object.keys(host.sources);
        const match = srcPlatform && keys.find(k => k === srcPlatform || k.startsWith(srcPlatform));
        if (match) {
          for (const quality of ['128k', '320k', 'flac']) {
            const url = await host.call('musicUrl', match, { type: quality, musicInfo: info });
            const u = typeof url === 'string' ? url : (url && url.url);
            if (u && /^https?:\/\//i.test(u) && await verifyAudioUrl(u)) return u;
          }
        }
      } catch (e) {
        console.error('[custom source] script error:', e.message);
      }

      // 3) 回退：按歌名 + 歌手重新搜索酷我直链（再次确保歌名对得上）
      const fb = await fallbackPlayUrl(song);
      if (fb) return fb;
      return null;
    },

    async getLyric(songId) {
      const song = cache.get(String(songId));
      if (!song) return { lrc: '', trans: '' };
      const srcPlatform = song._platform || null;
      const rawSongId = String(song.id).replace(/^csrc:[^:]+:/, '');
      // 各平台用自己的 ID 取歌词，保证与正在播放的歌曲完全同源
      if (srcPlatform === 'netease') {
        try {
          const res = await netease.getLyric(rawSongId);
          if (res && res.lrc) return res;
        } catch (_) {}
      }
      if (srcPlatform === 'kuwo') {
        const res = await fetchKuwoLyric(rawSongId, song);
        if (res) return res;
      }
      // 兜底：严格按歌名 + 主歌手 + 时长在酷我曲库找同一首，再用其 ID 取词
      const strict = await findStrictLyric(song);
      if (strict.lrc) return strict;
      // 脚本只查来源平台那一个，避免跨平台 id 串台
      try {
        const host = await ensureLoaded(id);
        const keys = Object.keys(host.sources);
        const wanted = SCRIPT_SOURCE_KEY[srcPlatform] || platform;
        const match = keys.find(k => k === wanted || k.startsWith(wanted));
        if (match) {
          const info = toMusicInfo(song, srcPlatform || platform);
          // LX 脚本通常在 musicUrl 返回时顺带缓存该歌曲的歌词，先触发一次同源取链
          try { await host.call('musicUrl', match, { type: '128k', musicInfo: info }); } catch (_) {}
          const res = await host.call('lyric', match, { musicInfo: info });
          if (res && (res.lyric || res.lrc)) {
            return { lrc: res.lyric || res.lrc || '', trans: res.tlyric || res.trans || '' };
          }
        }
      } catch (_) {}
      return { lrc: '', trans: '' };
    },

    getDetail: async songId => cache.get(String(songId)) || null,
    recommend: async () => [],
    playlistDetail: async () => ({ name: '', songs: [] })
  };
}

/** 严格匹配同一首歌：歌名完全一致、主歌手一致、时长接近，再用酷我同源接口取词 */
async function findStrictLyric(song) {
  const empty = { lrc: '', trans: '' };
  if (!song || !song.name) return empty;
  try {
    const artist = firstArtist(song.artists);
    const list = await BUILTIN.kuwo.search(`${song.name} ${artist}`.trim(), 12);
    const n = normText(song.name), a = normText(artist);
    const cand = list.find(s => {
      if (normText(s.name) !== n) return false;
      if (a && !normText(s.artists).includes(a)) return false;
      if (song.duration && s.duration && Math.abs(song.duration - s.duration) > 8000) return false;
      return true;
    });
    if (cand) {
      const res = await fetchKuwoLyric(String(cand.id).replace(/^csrc:[^:]+:/, ''), song);
      if (res && res.lrc) return res;
    }
  } catch (_) {}

  // QQ 曲库严格匹配：歌名完全一致 + 主歌手一致 + 时长接近
  try {
    const q = `${song.name} ${firstArtist(song.artists)}`.trim();
    const url = `http://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(q)}&format=json&n=20&p=1`;
    const json = await httpJson(url);
    const list = (json && json.data && json.data.song && json.data.song.list) || [];
    const n = normText(song.name), a = normText(firstArtist(song.artists));
    const cand = list.find(s => {
      if (normText(s.songname || s.name) !== n) return false;
      const singers = (s.singer || []).map(x => x.name).join('/');
      if (a && !normText(singers).includes(a)) return false;
      if (song.duration && s.interval && Math.abs(song.duration - s.interval * 1000) > 8000) return false;
      return true;
    });
    if (cand) {
      const res = await fetchQqLyric(cand.songmid, song);
      if (res && res.lrc) return res;
    }
  } catch (_) {}

  return empty;
}

/** 启动时恢复之前添加的自定义音源 */
function restoreAdapters() {
  const adapters = {};
  for (const entry of loadConfig()) {
    adapters[entry.id] = createAdapter(entry.id);
  }
  return adapters;
}

module.exports = {
  addSource,
  removeSource,
  list,
  createAdapter,
  restoreAdapters,
  findStrictLyric,
  // 允许注入配置路径，便于测试
  _setConfigPath: fn => { configPathFn = fn; }
};
