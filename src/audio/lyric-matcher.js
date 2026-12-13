/**
 * 全网歌词匹配器
 * 当前音源（第三方脚本/酷我等）往往拿不到歌词，这里按“歌名 + 歌手”去网易云曲库
 * 搜索最匹配的歌曲，再取它的歌词。网易云歌词库最全，基本都能匹配到。
 */
const netease = require('./sources/netease');

const cache = new Map(); // key -> { lrc, trans }
const MAX_CACHE = 150;

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_()（）\[\]【】]/g, '')
    .replace(/\(.*?\)|（.*?）|\[.*?\]|【.*?】/g, '')
    .trim();
}

function firstArtist(artists) {
  if (!artists) return '';
  return String(artists).split(/[\/、,，&]/)[0].trim();
}

// 从搜索结果里选出最匹配的一首：歌名精确 + 歌手命中加权
function pickBest(songs, name, artists) {
  if (!Array.isArray(songs) || !songs.length) return null;
  const n = normalize(name);
  const a = normalize(firstArtist(artists));
  let best = null, bestScore = -1;
  for (const s of songs) {
    const sn = normalize(s.name);
    const sa = normalize(firstArtist(s.artists));
    let score = 0;
    if (sn === n) score += 100;
    else if (sn && (sn.includes(n) || n.includes(sn))) score += 50;
    else score += Math.max(0, 30 - levenshtein(sn, n) * 3);
    if (a && sa) {
      if (sa === a) score += 60;
      else if (sa.includes(a) || a.includes(sa)) score += 40;
    }
    if (best === null || score > bestScore) { best = s; bestScore = score; }
  }
  return best;
}

function levenshtein(x, y) {
  if (!x) return y ? y.length : 0;
  if (!y) return x.length;
  const prev = new Array(y.length + 1);
  for (let j = 0; j <= y.length; j++) prev[j] = j;
  for (let i = 1; i <= x.length; i++) {
    let cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    for (let j = 0; j <= y.length; j++) prev[j] = cur[j];
  }
  return prev[y.length];
}

async function matchLyric(name, artists) {
  const key = normalize(name) + '|' + normalize(firstArtist(artists));
  if (cache.has(key)) return cache.get(key);

  let result = { lrc: '', trans: '' };
  try {
    // 组合查询命中率更高；失败则只用歌名再搜一次
    let songs = [];
    try { songs = await netease.search(`${name} ${firstArtist(artists)}`.trim(), 10); } catch (_) {}
    if (!songs.length) { try { songs = await netease.search(name, 12); } catch (_) {} }
    const best = pickBest(songs, name, artists);
    if (best) {
      const lyric = await netease.getLyric(best.id);
      if (lyric && lyric.lrc && lyric.lrc.split('\n').some(l => /\[\d{1,3}:\d{2}/.test(l))) {
        result = { lrc: lyric.lrc, trans: lyric.trans || '' };
      }
    }
  } catch (_) {}

  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, result);
  return result;
}

/**
 * 严格匹配：只接受歌名完全一致、主歌手一致（有时长则要求相差不超过 8 秒）的结果。
 * 仅在音源自身没有歌词时兜底，避免同名翻唱/现场版导致歌词对不上。
 */
async function matchLyricStrict(song) {
  if (!song || !song.name) return { lrc: '', trans: '' };
  const key = 'strict|' + normalize(song.name) + '|' + normalize(firstArtist(song.artists)) + '|' + Math.round((song.duration || 0) / 1000);
  if (cache.has(key)) return cache.get(key);

  let result = { lrc: '', trans: '' };
  try {
    const q = `${song.name} ${firstArtist(song.artists)}`.trim();
    let songs = [];
    try { songs = await netease.search(q, 20); } catch (_) {}
    const n = normalize(song.name);
    const a = normalize(firstArtist(song.artists));
    let cands = songs.filter(s => normalize(s.name) === n && (!a || normalize(firstArtist(s.artists)) === a));
    if (song.duration) {
      const withDuration = cands.filter(s => Math.abs((s.duration || 0) - song.duration) <= 8000);
      if (withDuration.length) cands = withDuration;
    }
    for (const c of cands.slice(0, 3)) {
      const lyric = await netease.getLyric(c.id);
      if (lyric && lyric.lrc && /\[\d{1,3}:\d{2}/.test(lyric.lrc)) {
        result = { lrc: lyric.lrc, trans: lyric.trans || '' };
        break;
      }
    }
  } catch (_) {}

  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, result);
  return result;
}

module.exports = { matchLyric, matchLyricStrict };
