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

async function recommend(limit = 20) {
  try {
    const res = await api.personalized({ limit: Math.max(1, Math.min(100, Number(limit) || 20)) });
    const list = res.body && res.body.result;
    if (!Array.isArray(list)) return [];
    return list.map(r => ({
      id: r.id,
      name: r.name,
      pic: r.picUrl || '',
      playCount: r.playCount || 0,
      type: 'playlist'
    }));
  } catch (e) {
    return [];
  }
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
  playlistDetail
};
