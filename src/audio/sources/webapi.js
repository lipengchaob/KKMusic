/**
 * 现成音源库适配层
 * 直接调用网上开源库 web-music-api（AGPL-3.0）提供的 6 个平台适配器，
 * 本文件只做数据格式转换，不自己逆向任何平台接口。
 *
 * 平台：qq / kuwo / migu / qianqian / fivesing（netease 走独立适配器，用于歌单发现）
 */

const path = require('path');
const { pathToFileURL } = require('url');
const netease = require('./netease');

const LIB_SRC = path.join(__dirname, '..', '..', '..', 'node_modules', 'web-music-api', 'src');

// 各平台优先使用的音质（mp3 兼容性最好）
const QUALITY = {
  qq: 'low',
  kuwo: 'low',
  migu: 'low',
  qianqian: 'medium',
  fivesing: 'medium'
};

let libPromise = null;
function loadLib() {
  if (!libPromise) {
    libPromise = (async () => {
      const imp = p => import(pathToFileURL(p).href);
      const httpMod = await imp(path.join(LIB_SRC, 'http.js'));
      const providersMod = await imp(path.join(LIB_SRC, 'providers', 'index.js'));
      const utilsMod = await imp(path.join(LIB_SRC, 'utils.js'));
      const http = httpMod.createHttp(fetch);
      return { providers: providersMod.createProviders(http), asSong: utilsMod.asSong };
    })();
  }
  return libPromise;
}

// web-music-api 的 Song -> 播放器界面用的 Song
function toSong(s) {
  const artists = Array.isArray(s.artist) ? s.artist.join(' / ') : (s.artist || '未知歌手');
  return {
    id: s.id,
    name: s.name || '',
    artists: artists,
    album: s.album || '',
    pic: s.cover || '',
    duration: (s.duration || 0) * 1000
  };
}

function createAdapter(sourceId, name) {
  const cache = new Map(); // id -> web-music-api 原始 Song（含 extra 元数据）

  return {
    id: sourceId,
    name,

    async search(keyword, limit = 30) {
      const { providers } = await loadLib();
      const provider = providers[sourceId];
      if (!provider) return [];
      const raw = await provider.search(String(keyword || '').trim());
      const list = raw.slice(0, limit).map(toSong);
      raw.forEach(s => cache.set(String(s.id), s));
      return list;
    },

    async getPlayUrl(id) {
      try {
        const { providers, asSong } = await loadLib();
        const provider = providers[sourceId];
        const cached = cache.get(String(id));
        const song = cached || asSong({ id, source: sourceId });
        const url = await provider.getAudioUrl(song, QUALITY[sourceId]);
        return url || null;
      } catch (e) {
        return null;
      }
    },

    async getLyric(id) {
      // 现成库不提供歌词接口，返回空，界面会显示"暂无歌词"
      return { lrc: '', trans: '' };
    },

    async getDetail(id) {
      try {
        const { providers } = await loadLib();
        const provider = providers[sourceId];
        const cached = cache.get(String(id));
        if (!cached) return null;
        const detail = await provider.detail(cached);
        const song = toSong(detail);
        cache.set(String(song.id), detail);
        return song;
      } catch (e) {
        return null;
      }
    },

    // 歌单发现沿用网易云（各平台音源只负责搜歌与播放）
    recommend: limit => netease.recommend(limit),
    playlistDetail: id => netease.playlistDetail(id)
  };
}

/**
 * 解析音乐平台分享链接 -> 带直链的标准 Song
 * 供「链接播放」音源调用（网易云链接由独立的 netease 适配器处理）
 */
async function resolveSharedLink(text) {
  const { providers, asSong } = await loadLib();
  let sourceId = null;
  if (text.includes('qq.com')) sourceId = 'qq';
  else if (text.includes('kuwo.cn')) sourceId = 'kuwo';
  else if (text.includes('migu.cn')) sourceId = 'migu';
  else if (text.includes('91q.com')) sourceId = 'qianqian';
  else if (text.includes('5sing')) sourceId = 'fivesing';
  if (!sourceId || !providers[sourceId]) throw new Error('暂不支持该平台的链接');
  const provider = providers[sourceId];
  const parsed = provider.parse(text);              // 提取 ID 与 extra 元数据
  const detail = await provider.detail(parsed);     // 补全歌名/歌手/封面
  const url = await provider.getAudioUrl(asSong(detail), QUALITY[sourceId]);
  if (!url) throw new Error('该链接暂无可播放音源');
  const song = toSong(detail);
  song.id = sourceId + ':' + song.id;
  song.url = url;
  return song;
}

module.exports = {
  create: createAdapter,
  resolveSharedLink,
  platforms: [
    { id: 'qq', name: 'QQ音乐' },
    { id: 'kuwo', name: '酷我音乐' },
    { id: 'migu', name: '咪咕音乐' },
    { id: 'qianqian', name: '千千音乐' },
    { id: 'fivesing', name: '5sing' }
  ]
};
