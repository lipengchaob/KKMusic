/**
 * 网易云音乐音源适配器
 * 依赖 NeteaseCloudMusicApi，导出统一的音源接口：
 *   search(keyword, limit) -> Promise<Song[]>
 *   getPlayUrl(id)         -> Promise<string|null>
 *   getLyric(id)           -> Promise<{ lrc: string, trans: string }>
 *   getDetail(id)          -> Promise<Song|null>
 *   recommend()            -> Promise<Playlist[]>
 *   playlistDetail(id)     -> Promise<{ name, songs }>
 */

const api = require('NeteaseCloudMusicApi');

function normalizeSong(raw) {
  if (!raw) return null;
  const artists = raw.artists || raw.ar || [];
  const album = raw.album || raw.al || {};
  return {
    id: raw.id,
    name: raw.name || '',
    artists: (artists || []).map(a => a.name).filter(Boolean).join(' / ') || '未知歌手',
    album: album.name || '',
    pic: album.picUrl || '',
    duration: raw.duration || raw.dt || 0
  };
}

// 搜索结果不含封面，批量用详情接口补全
async function enrichWithDetails(songs) {
  if (!songs.length) return songs;
  const ids = songs.map(s => s.id).join(',');
  try {
    const res = await api.song_detail({ ids: ids });
    const details = res.body && res.body.songs;
    if (Array.isArray(details)) {
      const byId = new Map(details.map(d => [d.id, d]));
      songs.forEach(s => {
        const d = byId.get(s.id);
        if (d) {
          const al = d.al || d.album || {};
          if (al.picUrl) s.pic = al.picUrl;
          if (al.name) s.album = al.name;
          if (d.artists && d.artists.length) {
            s.artists = d.artists.map(a => a.name).filter(Boolean).join(' / ');
          }
        }
      });
    }
  } catch (e) { /* 补全失败不影响基本结果 */ }
  return songs;
}

async function search(keyword, limit = 30) {
  const res = await api.search({ keywords: keyword, limit: limit, type: 1, offset: 0 });
  const songs = res.body && res.body.result && res.body.result.songs;
  if (!Array.isArray(songs)) return [];
  const normalized = songs.map(normalizeSong).filter(Boolean);
  return enrichWithDetails(normalized);
}

async function getPlayUrl(id) {
  const qualities = [320000, 192000, 128000];
  for (const br of qualities) {
    try {
      const res = await api.song_url({ id: id, br: br });
      const data = res.body && res.body.data && res.body.data[0];
      if (data && data.url && !data.url.includes('null')) return data.url;
    } catch (e) { /* 尝试下一档音质 */ }
  }
  return null;
}

async function getLyric(id) {
  try {
    const res = await api.lyric({ id: id });
    return {
      lrc: (res.body && res.body.lrc && res.body.lrc.lyric) || '',
      trans: (res.body && res.body.tlyric && res.body.tlyric.lyric) || ''
    };
  } catch (e) {
    return { lrc: '', trans: '' };
  }
}

async function getDetail(id) {
  try {
    const res = await api.song_detail({ ids: String(id) });
    const song = res.body && res.body.songs && res.body.songs[0];
    return normalizeSong(song);
  } catch (e) {
    return null;
  }
}

// 歌单统一结构：曲目数 trackCount 用于告诉用户“点进去有多少首”
function normalizePlaylist(p) {
  if (!p) return null;
  return {
    id: p.id,
    name: p.name || '',
    pic: p.coverImgUrl || p.picUrl || '',
    playCount: p.playCount || p.playcount || 0,
    trackCount: p.trackCount || 0,
    type: 'playlist'
  };
}

async function recommend(limit = 20) {
  try {
    const res = await api.personalized({ limit: Math.max(1, Math.min(100, Number(limit) || 20)) });
    const list = res.body && res.body.result;
    if (!Array.isArray(list)) return [];
    return list.map(normalizePlaylist).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// 按关键词搜歌单：曲库里真实存在的歌单，曲目完整（可达上百上千首）
async function searchPlaylists(keyword, limit = 10) {
  try {
    const res = await api.search({ keywords: keyword, type: 1000, limit, offset: 0 });
    const list = res.body && res.body.result && res.body.result.playlists;
    if (!Array.isArray(list)) return [];
    return list.map(normalizePlaylist).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// 按分类取歌单：抖音 / 热歌 / 华语 / 流行 …
async function categoryPlaylists(cat, limit = 12, offset = 0) {
  try {
    const res = await api.top_playlist({ cat, limit, offset, order: 'hot' });
    const list = res.body && res.body.playlists;
    if (!Array.isArray(list)) return [];
    return list.map(normalizePlaylist).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// 官方排行榜（飙升榜 / 热歌榜 …），id 可直接当歌单 id 取详情
async function toplists(limit = 40) {
  try {
    const res = await api.toplist();
    const list = (res.body && res.body.list) || [];
    return list.slice(0, limit).map(p => ({
      id: p.id,
      name: p.name || '',
      pic: p.coverImgUrl || '',
      playCount: 0,
      trackCount: p.trackCount || 0,
      type: 'chart'
    })).filter(p => p.id && p.name);
  } catch (e) {
    return [];
  }
}

// 搜索联想：云端搜索拿相关歌曲，按热度 pop 排序（同名只留热度最高的一条）
async function suggestSongs(keyword, limit = 8) {
  const kw = String(keyword || '').trim();
  if (!kw) return [];
  const key = kw.toLowerCase();
  // 排序：以关键词开头 > 包含关键词 > 其余，同档按热度 pop 降序
  const rel = name => {
    const n = String(name || '').toLowerCase();
    if (n.startsWith(key)) return 2;
    if (n.includes(key)) return 1;
    return 0;
  };

  const pick = (list, popOf) => {
    const seen = new Set();
    return list.map(s => ({
      name: s.name || '',
      artists: (s.ar || s.artists || []).map(a => a.name).join(' / '),
      pop: Number(popOf(s)) || 0
    })).filter(x => x.name)
      .sort((a, b) => (rel(b.name) - rel(a.name)) || (b.pop - a.pop))
      .filter(x => {
        const k = x.name.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, limit);
  };

  try {
    const res = await api.cloudsearch({ keywords: kw, type: 1, limit: Math.max(10, limit * 2), offset: 0 });
    const songs = (res.body && res.body.result && res.body.result.songs) || [];
    if (songs.length) return pick(songs, s => s.pop);
  } catch (_) {}

  try {
    const res = await api.search_suggest({ keywords: kw });
    const songs = (res.body && res.body.result && res.body.result.songs) || [];
    if (songs.length) return pick(songs, () => 0);
  } catch (_) {}

  return [];
}

async function playlistDetail(id) {
  try {
    const res = await api.playlist_detail({ id: id });
    const pl = res.body && res.body.playlist;
    if (!pl) return { name: '', songs: [] };
    const raw = pl.tracks || [];
    const songs = raw.map(normalizeSong).filter(Boolean);
    await enrichWithDetails(songs);
    return { name: pl.name || '', songs: songs };
  } catch (e) {
    return { name: '', songs: [] };
  }
}

module.exports = {
  id: 'netease',
  name: '网易云音乐',
  search,
  getPlayUrl,
  getLyric,
  getDetail,
  recommend,
  suggestSongs,
  searchPlaylists,
  categoryPlaylists,
  toplists,
  playlistDetail
};
