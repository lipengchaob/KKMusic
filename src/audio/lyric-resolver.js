/**
 * 歌词自动排查器
 * ---------------------------------------------------------------
 * 过去的问题：只要歌词里带时间戳就直接采用，结果经常拿到“别的歌 / 别的版本”的词。
 * 现在的做法：把能拿到的歌词全部当候选，逐个做“可信度校验”，自动挑出最可能对的那一版。
 *
 * 校验维度：
 *   1. 有效性：必须有 LRC 时间戳，且有内容的行数不能太少；
 *   2. 时长吻合：歌词最后一行的时间不能明显超过歌曲时长（说明是更长的版本），
 *      也不能只覆盖开头一小段（说明是别的歌或试听片段）；
 *   3. 身份吻合：候选歌曲的歌名 / 歌手 / 时长与正在播放的这首越接近越可信。
 *
 * 所有候选并行取词，全部校验后按「有效优先 → 总分高优先」排序，
 * 因此当前音源的词一旦不通过校验，会自动切到下一个能对上的版本。
 */

const MAX_CACHE = 120;
const cache = new Map();

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\(.*?\)|（.*?）|\[.*?\]|【.*?】/g, '')
    .replace(/[\s\-_()（）\[\]【】·.,，。'"“”]/g, '')
    .trim();
}

function firstArtist(artists) {
  if (!artists) return '';
  return String(artists).split(/[\/、,，&]/)[0].trim();
}

/** 解析 LRC，返回按时间排序的 [{ t(ms), text }] */
function parseTimes(lrc) {
  const out = [];
  const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (const line of String(lrc || '').split('\n')) {
    re.lastIndex = 0;
    const times = [];
    let m;
    while ((m = re.exec(line))) {
      const frac = m[3] ? Number('0.' + m[3]) * 1000 : 0;
      times.push(Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac);
    }
    if (!times.length) continue;
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    times.forEach(t => out.push({ t, text }));
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * 校验一份歌词是否可信
 * @param {string} lrc
 * @param {number} durationMs 正在播放的这首歌的实际时长（毫秒），未知传 0
 */
function evaluate(lrc, durationMs) {
  const lines = parseTimes(lrc);
  const count = lines.filter(l => l.text).length;
  const last = lines.length ? lines[lines.length - 1].t : 0;

  if (!lines.length) return { ok: false, reason: '没有时间戳', score: -100, last: 0, count: 0, warn: '' };
  if (count < 3) return { ok: false, reason: '歌词行数过少', score: -90, last, count, warn: '' };

  const dur = Number(durationMs) || 0;
  let score = 100;
  let warn = '';

  if (dur >= 45000) {
    // 歌词比整首歌还长很多 → 多半是现场版 / 别的版本
    if (last > dur + 15000) {
      return { ok: false, reason: '歌词比歌曲长（疑似其他版本）', score: -70, last, count, warn };
    }
    const cover = last / dur;
    // 只覆盖了开头不到一半 → 多半不是这首歌
    if (cover < 0.45) {
      return { ok: false, reason: '歌词只覆盖开头（不匹配）', score: -60, last, count, warn };
    }
    if (cover < 0.7) score -= 30;
    else if (cover > 1.05) score -= 15;
    else score += 10;
  } else if (dur > 0) {
    // 短音频（片段 / 试听）：不直接判死，但歌词明显比音频长时给出警告
    if (last > dur + 15000) {
      warn = '歌曲较短，歌词覆盖不全';
      score -= 40;
    }
  }

  // 行间隔过于稀疏（纯音乐 / 敷衍歌词）可信度打折
  const avg = last / Math.max(1, count);
  if (avg > 15000) score -= 15;

  return { ok: true, reason: '', score, last, count, warn };
}

/** 候选歌曲与正在播放这首歌的“身份”吻合度（歌名 / 歌手 / 时长） */
function identityScore(song, cand) {
  let s = 0;
  const n = norm(song.name);
  const a = norm(firstArtist(song.artists));
  const cn = norm(cand.name);
  const ca = norm(firstArtist(cand.artists));

  if (cn && cn === n) s += 60;
  else if (cn && (cn.includes(n) || n.includes(cn))) s += 30;

  if (a && ca) {
    if (ca === a) s += 40;
    else if (ca.includes(a) || a.includes(ca)) s += 25;
    else s -= 30; // 歌手完全对不上：多半是同名翻唱或别的歌
  }

  const sd = Number(song.duration) || 0;
  const cd = Number(cand.duration) || 0;
  if (sd && cd) {
    const d = Math.abs(sd - cd);
    if (d <= 5000) s += 40;
    else if (d <= 10000) s += 25;
    else if (d <= 20000) s += 5;
    else s -= 40;
  }
  return s;
}

/** 歌名必须对得上（完全一致或互相包含），否则直接排除，避免拿到别的歌的词 */
function nameMatches(song, cand) {
  const n = norm(song.name);
  const cn = norm(cand.name);
  if (!n || !cn) return false;
  return cn === n || cn.includes(n) || n.includes(cn);
}

const EMPTY = {
  lrc: '', trans: '', source: '', key: '',
  verified: false, reason: '没有找到可用歌词', tried: 0, alternatives: []
};

/**
 * 自动排查并选出最匹配的歌词
 * @param {object} song            正在播放的歌曲 { id, name, artists, duration }
 * @param {object} opts            { duration: 实际播放时长(ms), skip: 已经试过的候选 key }
 * @param {object} deps            取词通道
 *        sourceLyric(song)  当前音源自带歌词
 *        strictLyric(song)  酷我 / QQ 严格匹配
 *        searchNetease(kw, limit) / neteaseLyric(id)  网易云曲库候选
 */
async function resolveLyric(song, opts = {}, deps) {
  if (!song || !song.name) return Object.assign({}, EMPTY);

  const dur = Number(opts.duration) || Number(song.duration) || 0;
  const skip = new Set(opts.skip || []);
  const cacheKey = [
    norm(song.name), norm(firstArtist(song.artists)), String(song.id),
    Math.round(dur / 1000), [...skip].sort().join(',')
  ].join('|');
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const providers = [];
  // 当前音源自带的歌词：校验通过时最可信，给额外加分
  providers.push({
    key: 'src:' + song.id,
    label: '当前音源',
    ident: 55,
    bonus: 60,
    fetch: () => deps.sourceLyric(song)
  });
  providers.push({
    key: 'strict',
    label: '酷我 / QQ 严格匹配',
    ident: 75,
    bonus: 30,
    fetch: () => deps.strictLyric(song)
  });

  let ns = [];
  try { ns = await deps.searchNetease(`${song.name} ${firstArtist(song.artists)}`.trim(), 20); } catch (_) {}
  if (!ns.length) {
    try { ns = await deps.searchNetease(song.name, 20); } catch (_) {}
  }
  const ranked = ns
    .map(c => ({ c, ident: identityScore(song, c), nameOk: nameMatches(song, c) }))
    .filter(x => x.nameOk && x.ident > -20)
    .sort((a, b) => b.ident - a.ident)
    .slice(0, 6);
  ranked.forEach(x => providers.push({
    key: 'ne:' + x.c.id,
    label: `网易云 · ${x.c.name} - ${x.c.artists}`,
    ident: x.ident,
    bonus: 0,
    fetch: () => deps.neteaseLyric(x.c.id)
  }));

  const active = providers.filter(p => !skip.has(p.key));

  // 并行取词 + 校验
  const settled = await Promise.all(active.map(async p => {
    let l = null;
    try { l = await p.fetch(); } catch (_) {}
    if (!l || !l.lrc) return null;
    const ev = evaluate(l.lrc, dur);
    const total = ev.score + p.ident * 0.35 + (ev.ok ? (p.bonus || 0) : 0);
    return { p, l, ev, total };
  }));

  const results = settled.filter(Boolean);
  // 有效优先，其次总分高者优先
  results.sort((a, b) => (Number(b.ev.ok) - Number(a.ev.ok)) || (b.total - a.total));

  const best = results[0];
  const out = best ? {
    lrc: best.l.lrc,
    trans: best.l.trans || '',
    source: best.p.label,
    key: best.p.key,
    verified: !!best.ev.ok && !best.ev.warn,
    reason: best.ev.reason || best.ev.warn || '',
    tried: results.length,
    alternatives: results.map(r => ({
      key: r.p.key,
      label: r.p.label,
      ok: !!r.ev.ok,
      total: Math.round(r.total),
      reason: r.ev.reason || r.ev.warn || ''
    }))
  } : Object.assign({}, EMPTY, { tried: 0 });

  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(cacheKey, out);
  return out;
}

function clearCache() {
  cache.clear();
}

module.exports = { resolveLyric, evaluate, parseTimes, identityScore, nameMatches, clearCache };
