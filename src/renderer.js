const $ = id => document.getElementById(id);
const audio = $('audio');

const state = {
  queue: [],          // 当前播放列表 Song[]
  current: -1,        // 当前索引
  mode: 'loop',       // loop | single | shuffle
  library: [],        // 我喜欢的音乐（收藏歌曲 Song[]）
  history: [],        // 播放历史（最近播放 Song[]，新播的排前面）
  playlists: [],      // 自建歌单 [{id, name, songs: Song[], createdAt}]
  currentPlaylistId: null, // 当前查看的歌单 id（null=我喜欢的音乐）
  searchSongs: [],
  lyric: '',
  trans: '',
  lyricMeta: null,   // 歌词排查结果 { source, key, verified, reason, alternatives }
  lyricSongId: '',   // 当前歌词对应的歌曲 id
  lyricDur: 0,       // 排查时使用的时长（ms）
  lyricSkip: [],     // 已经用过的候选 key，供「换一版歌词」使用
  lyricLines: [],     // 解析后的桌面歌词 [{time, text}]
  lyricIndex: -1,     // 桌面歌词当前行
  sourceId: 'netease', // 当前音源
  discoverAll: [],    // 发现页音源歌单（热门 + 推荐）
  discoverPage: 1,    // 推荐歌单当前页
  srcPlaylist: null,  // 正在查看的音源歌单 {id, name, songs}
  detailFrom: 'discover' // 歌单详情页的来源视图，返回按钮用
};

/* ---------- 桌面歌词 ---------- */
const LYRIC_DEFAULT = { enabled: true, color: '#31c27c', size: 28, font: '"Microsoft YaHei", "PingFang SC", sans-serif', opacity: 30 };
// 歌词略微提前，抵消逐行切换和逐字填充的滞后感
const LYRIC_LEAD = 0.28;
let lyricCfg = Object.assign({}, LYRIC_DEFAULT);
let lyricEnabled = false;

function loadLyricConfig() {
  try {
    const raw = localStorage.getItem('kkmusic_lyric_cfg');
    if (raw) Object.assign(lyricCfg, JSON.parse(raw));
  } catch (_) {}
  lyricEnabled = !!lyricCfg.enabled;
  // 保留上次锁定状态；歌词框中间的小锁随时可点开解锁，不会卡住
  // 填入设置控件
  if ($('lyricColor')) $('lyricColor').value = lyricCfg.color;
  if ($('lyricColorText')) $('lyricColorText').value = lyricCfg.color;
  if ($('lyricSize')) { $('lyricSize').value = lyricCfg.size; $('lyricSizeVal').textContent = lyricCfg.size; }
  if ($('lyricFont')) $('lyricFont').value = lyricCfg.font;
  if ($('lyricOpacity')) { $('lyricOpacity').value = lyricCfg.opacity; $('lyricOpacityVal').textContent = lyricCfg.opacity; }
  if ($('lyricEnabled')) $('lyricEnabled').checked = lyricEnabled;
  $('lyricQuickBtn')?.classList.toggle('active', lyricEnabled);
}
function saveLyricConfig() {
  lyricCfg.enabled = lyricEnabled;
  try { localStorage.setItem('kkmusic_lyric_cfg', JSON.stringify(lyricCfg)); } catch (_) {}
}
function lyricLocked() {
  try { return localStorage.getItem('kkmusic_lyric_lock') === '1'; } catch (_) { return false; }
}
function pushLyricStyle() {
  window.musicApi.lyricStyle({
    color: lyricCfg.color, size: lyricCfg.size, font: lyricCfg.font,
    opacity: lyricCfg.opacity, locked: lyricLocked()
  }).catch(() => {});
}
// 桌面歌词窗口上直接调字号/锁定时，主界面同步保存
window.musicApi.onLyricSizeChanged?.(size => {
  lyricCfg.size = size;
  saveLyricConfig();
  if ($('lyricSize')) $('lyricSize').value = size;
  if ($('lyricSizeVal')) $('lyricSizeVal').textContent = size;
});
window.musicApi.onLyricLockChanged?.(locked => {
  try { localStorage.setItem('kkmusic_lyric_lock', locked ? '1' : '0'); } catch (_) {}
  pushLyricStyle();
});
let lyricTicker = 0;
let lastLyricClockPush = 0;
// 不再每帧跨进程发送百分比：只把音频时钟锚点低频同步给桌面歌词窗口，
// 由歌词窗口自己用 requestAnimationFrame 插值，避免 IPC 抖动造成卡顿。
function pushLyricClock(force = false) {
  if (!lyricEnabled) return;
  const now = performance.now();
  if (!force && now - lastLyricClockPush < 120) return;
  lastLyricClockPush = now;
  window.musicApi.lyricProgress({
    time: audio.currentTime + LYRIC_LEAD,
    playing: !audio.paused && !audio.ended,
    rate: audio.playbackRate || 1,
    at: Date.now()
  });
}
function startLyricTicker() {
  if (lyricTicker) return;
  const tick = () => {
    if (audio.paused || audio.ended) { lyricTicker = 0; return; }
    if ($('view-lyrics').classList.contains('active')) updateLyricProgress();
    pushLyricClock();
    lyricTicker = requestAnimationFrame(tick);
  };
  lyricTicker = requestAnimationFrame(tick);
}
function stopLyricTicker() {
  if (lyricTicker) cancelAnimationFrame(lyricTicker);
  lyricTicker = 0;
}

async function setLyricEnabled(on) {
  lyricEnabled = on;
  saveLyricConfig();
  if ($('lyricEnabled')) $('lyricEnabled').checked = on;
  $('lyricQuickBtn')?.classList.toggle('active', on);
  try {
    if (on) {
      await window.musicApi.lyricShow();
      pushLyricStyle();
      window.musicApi.lyricLines(state.lyricLines).catch(() => {});
      window.musicApi.lyricIndex(state.lyricIndex).catch(() => {});
      pushLyricClock(true);
      toast('桌面歌词已开启');
    } else {
      await window.musicApi.lyricHide();
      toast('桌面歌词已关闭');
    }
  } catch (_) {}
}

// 解析 LRC 文本 -> [{time, text}]，升序
function parseLrc(lrc) {
  const out = [];
  if (!lrc) return out;
  const timeTag = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  lrc.split(/\r?\n/).forEach(line => {
    const tags = [];
    let m;
    timeTag.lastIndex = 0;
    while ((m = timeTag.exec(line)) !== null) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
      tags.push(min * 60 + sec + frac);
    }
    if (!tags.length) return;
    const text = line.replace(timeTag, '').trim();
    tags.forEach(t => out.push({ time: t, text }));
  });
  out.sort((a, b) => a.time - b.time);
  return out;
}

function syncLyricToDesktop() {
  if (!lyricEnabled) return;
  window.musicApi.lyricLines(state.lyricLines).catch(() => {});
  window.musicApi.lyricIndex(-1).catch(() => {});
  state.lyricIndex = -1;
}

const MODES = ['loop', 'single', 'shuffle'];
const MODE_LABEL = { loop: '列表循环', single: '单曲循环', shuffle: '随机播放' };

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove('show'), 2200);
}

async function call(method, ...args) {
  const res = await window.musicApi[method](...args);
  if (res && res.ok) return res.data;
  throw new Error(res && res.error ? res.error : '请求失败');
}

/* ---------- 视图切换 ---------- */
function switchView(view) {
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('content')?.classList.toggle('lyrics-mode', view === 'lyrics');
  if (view === 'library') renderPlaylistTree();
  if (view === 'history') renderHistory();
  if (view === 'lyrics') renderLyricsView();
  // 侧边栏歌单高亮：仅在歌单详情页保留
  document.querySelectorAll('.tree-item').forEach(t => t.classList.remove('active'));
  if (view === 'playlist-detail' && state.currentPlaylistId === SRC_PLAYLIST) {
    // 从发现页点进来的音源歌单，左侧保持「发现音乐」高亮
    document.querySelector('.nav-item[data-view="discover"]')?.classList.add('active');
  } else if (view === 'playlist-detail' && state.currentPlaylistId !== undefined) {
    const key = state.currentPlaylistId === null ? '__fav__' : state.currentPlaylistId;
    document.querySelector(`.tree-item[data-id="${CSS.escape ? CSS.escape(key) : key}"]`)?.classList.add('active');
  }
}

document.querySelectorAll('.nav-item').forEach(n => {
  if (n.id === 'playlistFolderHead') return; // 折叠树单独处理
  n.addEventListener('click', () => {
    switchView(n.dataset.view);
    if (n.dataset.view === 'search') $('searchInput').focus();
  });
});

/* ---------- 搜索 / 链接播放 ---------- */
let searchTimer = null;
$('searchInput').addEventListener('input', e => {
  clearTimeout(searchTimer);
  clearTimeout(suggestTimer);
  const kw = e.target.value.trim();
  if (!kw) {
    hideSuggest();
    $('searchResults').style.display = 'none';
    $('searchEmpty').style.display = 'flex';
    return;
  }
  // 链接音源不做实时搜索，等回车解析
  if (state.sourceId !== 'link') {
    suggestTimer = setTimeout(() => fetchSuggest(kw), 150);
    searchTimer = setTimeout(() => doSearch(kw), 400);
  }
});
$('searchInput').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' && suggestItems.length) { e.preventDefault(); moveSuggest(1); return; }
  if (e.key === 'ArrowUp' && suggestItems.length) { e.preventDefault(); moveSuggest(-1); return; }
  if (e.key === 'Escape') { hideSuggest(); hideSearchHistory(); return; }
  if (e.key !== 'Enter') return;
  const val = e.target.value.trim();
  if (!val) return;
  if (state.sourceId === 'link') doResolveLink(val);
  else if (suggestIndex >= 0) { pickSuggest(suggestIndex); return; }
  else { pushSearchHistory(val); doSearch(val); }
  hideSuggest();
  hideSearchHistory();
});
$('searchInput').addEventListener('blur', () => setTimeout(hideSuggest, 150));

/* ---------- 搜索历史 ---------- */
const SEARCH_HISTORY_KEY = 'kkmusic_search_history';
function loadSearchHistory() {
  try {
    const v = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
    return Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 10) : [];
  } catch (_) { return []; }
}
function pushSearchHistory(kw) {
  const key = String(kw).trim();
  if (!key || state.sourceId === 'link') return;
  const list = loadSearchHistory().filter(x => x !== key);
  list.unshift(key);
  try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, 10))); } catch (_) {}
}
function renderSearchHistory() {
  const box = $('searchHistory');
  if (!box) return;
  const list = loadSearchHistory();
  if (!list.length) {
    box.innerHTML = '<div class="search-history-empty">暂无搜索记录</div>';
    return;
  }
  box.innerHTML = `<div class="search-history-head"><span>搜索记录</span><span class="search-history-clear" id="searchHistoryClear">清空</span></div>`
    + list.map(k => `<div class="search-history-item" data-kw="${escapeAttr(k)}">
        <svg viewBox="0 0 24 24"><path fill="currentColor" d="M13 3a9 9 0 1 0 9 9h-2a7 7 0 1 1-7-7V3zM12 5v7l5 3 .8-1.3-4.3-2.5V5z"/></svg>
        <span>${escapeHtml(k)}</span>
      </div>`).join('');
  box.querySelectorAll('.search-history-item').forEach(item => {
    item.addEventListener('click', e => {
      e.stopPropagation();
      const kw = item.dataset.kw;
      $('searchInput').value = kw;
      hideSearchHistory();
      pushSearchHistory(kw);
      doSearch(kw);
    });
  });
  $('searchHistoryClear')?.addEventListener('click', e => {
    e.stopPropagation();
    try { localStorage.removeItem(SEARCH_HISTORY_KEY); } catch (_) {}
    renderSearchHistory();
  });
}
function showSearchHistory() {
  const box = $('searchHistory');
  if (!box || state.sourceId === 'link') return;
  renderSearchHistory();
  box.style.display = 'block';
}
function hideSearchHistory() {
  const box = $('searchHistory');
  if (box) box.style.display = 'none';
}

/* ---------- 搜索联想：输入时提示相关歌曲，按热度排序 ---------- */
let suggestTimer = null;
let suggestSeq = 0;
let suggestItems = [];
let suggestIndex = -1;

function hideSuggest() {
  const box = $('searchSuggest');
  if (box) box.style.display = 'none';
  suggestItems = [];
  suggestIndex = -1;
}

function highlightKw(text, kw) {
  const s = String(text || '');
  const key = String(kw || '');
  const i = key ? s.toLowerCase().indexOf(key.toLowerCase()) : -1;
  if (i < 0) return escapeHtml(s);
  return escapeHtml(s.slice(0, i)) + '<em>' + escapeHtml(s.slice(i, i + key.length)) + '</em>' + escapeHtml(s.slice(i + key.length));
}

function renderSuggest(items, kw) {
  const box = $('searchSuggest');
  if (!box) return;
  suggestItems = items;
  suggestIndex = -1;
  if (!items.length) { hideSuggest(); return; }
  hideSearchHistory();
  box.innerHTML = '<div class="search-suggest-head"><span>搜索建议</span><span>按热度</span></div>'
    + items.map((it, i) => `<div class="search-suggest-item" data-i="${i}">
        <svg viewBox="0 0 24 24"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14z"/></svg>
        <span class="ss-name">${highlightKw(it.name, kw)}</span>
        ${it.artists ? `<span class="ss-artist">${escapeHtml(it.artists)}</span>` : ''}
      </div>`).join('');
  box.querySelectorAll('.search-suggest-item').forEach(el => {
    el.addEventListener('mousedown', e => { e.preventDefault(); pickSuggest(Number(el.dataset.i)); });
  });
  box.style.display = 'block';
}

function moveSuggest(step) {
  if (!suggestItems.length) return;
  suggestIndex = (suggestIndex + step + suggestItems.length) % suggestItems.length;
  document.querySelectorAll('.search-suggest-item').forEach((el, i) => {
    el.classList.toggle('active', i === suggestIndex);
  });
}

function pickSuggest(i) {
  const it = suggestItems[i];
  if (!it) return;
  const kw = it.name;
  hideSuggest();
  hideSearchHistory();
  $('searchInput').value = kw;
  pushSearchHistory(kw);
  doSearch(kw);
}

async function fetchSuggest(kw) {
  const seq = ++suggestSeq;
  try {
    const list = await call('searchSuggest', kw, 8);
    if (seq !== suggestSeq) return;
    if ($('searchInput').value.trim() !== kw) return;
    renderSuggest(Array.isArray(list) ? list : [], kw);
  } catch (_) {
    if (seq === suggestSeq) hideSuggest();
  }
}

$('searchInput')?.addEventListener('focus', () => {
  if (suggestItems.length) return;
  showSearchHistory();
});

async function doSearch(kw) {
  if (!kw) return;
  switchView('search');
  try {
    const songs = await call('search', kw, 40);
    state.searchSongs = songs || [];
    $('searchCount').textContent = `找到 ${state.searchSongs.length} 首`;
    $('searchEmpty').style.display = 'none';
    $('searchResults').style.display = 'block';
    renderSongList('searchList', state.searchSongs, { addToPlaylist: true });
  } catch (e) {
    toast('搜索失败：' + e.message);
  }
}

async function doResolveLink(link) {
  switchView('search');
  toast('正在解析链接…');
  try {
    const song = await call('resolveLink', link);
    if (!song) { toast('解析失败，请检查链接'); return; }
    state.searchSongs = [song];
    $('searchCount').textContent = '链接歌曲';
    $('searchEmpty').style.display = 'none';
    $('searchResults').style.display = 'block';
    renderSongList('searchList', state.searchSongs, { addToPlaylist: true });
    playQueue([song], 0);
    toast('已开始播放：' + song.name);
  } catch (e) {
    toast('解析失败：' + e.message);
  }
}

/* ---------- 发现页歌单：全部来自音源 ---------- */
function makePlaylistCard(pl) {
  const card = document.createElement('div');
  card.className = 'playlist-card';
  const n = Number(pl.playCount) || 0;
  const tc = Number(pl.trackCount) || 0;
  // 热度：1.2万 / 320万 / 1.3亿
  const fmtHeat = v => {
    if (v >= 1e8) return (v / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
    if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
    return String(v);
  };
  // 曲目数：56 首 / 1.2万首
  const fmtTracks = v => (v >= 1e4 ? (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万' : String(v)) + ' 首';
  card.innerHTML = `
    <div class="playlist-play">
      ${pl.pic
        ? `<img class="playlist-cover" src="${pl.pic}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
        : '<div class="playlist-cover"></div>'}
      ${n > 0 ? `<span class="playlist-play-count" title="歌单热度 ${n}">
        <svg viewBox="0 0 24 24"><path fill="currentColor" d="M13.5.67s.74 2.65.74 4.8c0 2.06-1.35 3.73-3.41 3.73-2.07 0-3.63-1.67-3.63-3.73l.03-.36C5.21 7.51 4 10.62 4 14c0 4.42 3.58 8 8 8s8-3.58 8-8C20 8.61 17.41 3.8 13.5.67zM11.71 19c-1.78 0-3.22-1.4-3.22-3.14 0-1.62 1.05-2.76 2.81-3.12 1.77-.36 3.6-1.21 4.62-2.58.39 1.29.59 2.65.59 4.04 0 2.65-2.15 4.8-4.8 4.8z"/></svg>${fmtHeat(n)}</span>` : ''}
    </div>
    <div class="playlist-name">${escapeHtml(pl.name || '')}</div>
    ${tc > 0 ? `<div class="playlist-meta">${fmtTracks(tc)}</div>` : ''}`;
  card.addEventListener('click', () => openDiscoverPlaylist(pl.id, pl.name));
  return card;
}

const DISCOVER_PAGE_SIZE = 15;

function renderRecommendPage() {
  const recGrid = $('playlistGrid');
  const pager = $('playlistPager');
  const recTitle = $('recommendTitle');
  if (!recGrid) return;
  const all = state.discoverAll || [];
  const pages = Math.max(1, Math.ceil(all.length / DISCOVER_PAGE_SIZE));
  if (state.discoverPage > pages) state.discoverPage = pages;
  if (state.discoverPage < 1) state.discoverPage = 1;
  recGrid.innerHTML = '';
  all.slice((state.discoverPage - 1) * DISCOVER_PAGE_SIZE, state.discoverPage * DISCOVER_PAGE_SIZE)
    .forEach(pl => recGrid.appendChild(makePlaylistCard(pl)));
  if (recTitle) recTitle.style.display = all.length ? '' : 'none';
  if (!pager) return;
  pager.innerHTML = '';
  if (all.length <= DISCOVER_PAGE_SIZE) return;
  const arrowPath = dir => `<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="${dir === 'prev' ? 'M15 4L7 12l8 8' : 'M9 4l8 8-8 8'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const add = (label, page, cls = '') => {
    const b = document.createElement('button');
    b.className = 'pager-btn' + (cls ? ' ' + cls : '');
    b.innerHTML = label;
    if (!cls && page === state.discoverPage) b.classList.add('active');
    b.addEventListener('click', () => {
      state.discoverPage = page;
      renderRecommendPage();
      const t = $('recommendTitle');
      const c = $('content');
      if (t && c) c.scrollTop = Math.max(0, t.offsetTop - 24);
    });
    pager.appendChild(b);
  };
  add(arrowPath('prev'), Math.max(1, state.discoverPage - 1), 'pager-arrow');
  for (let i = 1; i <= pages; i++) add(String(i), i);
  add(arrowPath('next'), Math.min(pages, state.discoverPage + 1), 'pager-arrow');
}

// 一组歌单卡片；返回是否有内容
function renderDiscoverGrid(gridId, items) {
  const grid = $(gridId);
  if (!grid) return false;
  grid.innerHTML = '';
  (items || []).forEach(pl => grid.appendChild(makePlaylistCard(pl)));
  grid.style.display = (items && items.length) ? '' : 'none';
  return !!(items && items.length);
}

async function loadDiscover() {
  const loading = $('discoverLoading');
  try {
    const sections = await call('discoverSections');
    const byKey = {};
    (sections || []).forEach(s => { byKey[s.key] = s; });

    const hot = byKey.hot || { items: [] };
    renderDiscoverGrid('hotPlaylistGrid', hot.items);
    $('hotTitle').style.display = hot.items.length ? '' : 'none';

    const dy = byKey.douyin || { items: [] };
    const hasDy = renderDiscoverGrid('douyinGrid', dy.items);
    $('douyinTitle').style.display = hasDy ? '' : 'none';
    if (hasDy && dy.sub) $('douyinSub').textContent = dy.sub;

    state.discoverAll = (byKey.more && byKey.more.items) || [];
    state.discoverPage = 1;
    const recSub = $('recommendSub');
    if (recSub) recSub.textContent = state.discoverAll.length > DISCOVER_PAGE_SIZE ? `${state.discoverAll.length} 张` : '';
    if (loading) loading.style.display = 'none';
    renderRecommendPage();
  } catch (e) {
    if (loading) {
      loading.style.display = '';
      loading.textContent = '歌单加载失败：' + e.message;
    }
  }
}

// 点开音源歌单：进入只读歌单页，展示完整曲目列表
const SRC_PLAYLIST = '__src__';
async function openDiscoverPlaylist(id, name) {
  toast('正在加载歌单…');
  try {
    const data = await call('playlist', id);
    const songs = (data && data.songs) || [];
    if (!songs.length) { toast('歌单暂无歌曲'); return; }
    const title = (data && data.name) || name || '歌单';
    state.srcPlaylist = { id, name: title, songs };
    state.currentPlaylistId = SRC_PLAYLIST;
    state.detailFrom = 'discover';
    $('plDetailKind').textContent = '音源歌单';
    $('plDetailName').textContent = title;
    $('plDetailCount').textContent = `${songs.length} 首歌曲`;
    $('plRenameBtn').style.display = 'none';
    $('plDeleteBtn').style.display = 'none';
    $('playlistEmpty').style.display = 'none';
    renderSongList('playlistList', songs, { addToPlaylist: true, limitRows: 400 });
    switchView('playlist-detail');
    toast(`已载入「${title}」${songs.length} 首`);
  } catch (e) {
    toast('加载歌单失败：' + e.message);
  }
}

/* ---------- 歌曲列表渲染 ---------- */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderSongList(containerId, songs, opts = {}) {
  // opts.addToPlaylist: 显示“+ 添加到歌单”按钮；opts.removeFrom: 歌单 id，显示移除按钮
  // opts.limitRows: 只渲染前 N 行（大歌单几百上千首，避免一次塞满 DOM），双击/播放全部仍用完整列表
  const box = $(containerId);
  box.innerHTML = `
    <div class="song-header">
      <span>#</span><span>音乐标题</span><span>专辑</span><span>时长</span><span></span>
    </div>`;
  const rows = opts.limitRows ? songs.slice(0, opts.limitRows) : songs;
  rows.forEach((s, i) => {
    const row = document.createElement('div');
    row.className = 'song-row';
    row.dataset.index = i;
    const liked = state.library.some(x => x.id === s.id);
    const actions = [];
    if (opts.addToPlaylist) {
      actions.push(`<button class="song-add" title="添加到歌单">
        <svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
      </button>`);
    }
    if (opts.removeFrom) {
      actions.push(`<button class="song-remove" title="从歌单移除">移除</button>`);
    } else if (opts.historyRemove) {
      actions.push(`<button class="song-remove" title="从播放历史移除">移除</button>`);
    }
    actions.push(`<button class="song-like ${liked ? 'liked' : ''}" title="收藏到我喜欢的音乐">
      <svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54z"/></svg>
    </button>`);
    row.innerHTML = `
      <span class="idx">${String(i + 1).padStart(2, '0')}</span>
      <div class="song-main">
        ${s.pic
          ? `<img class="song-thumb" src="${s.pic}" alt="" loading="lazy" onerror="this.classList.add('thumb-broken')">`
          : '<div class="song-thumb thumb-empty"></div>'}
        <div class="song-info">
          <div class="song-name">${escapeHtml(s.name)}</div>
          <div class="song-artist">${escapeHtml(s.artists)}</div>
        </div>
      </div>
      <span class="song-album">${escapeHtml(s.album)}</span>
      <span class="song-duration">${fmtTime(s.duration / 1000)}</span>
      <span class="song-actions">${actions.join('')}</span>`;
    row.addEventListener('dblclick', () => {
      state.queue = songs.slice();
      playAt(i);
    });
    row.addEventListener('click', e => {
      if (e.target.closest('.song-like')) {
        e.stopPropagation();
        toggleLike(s, containerId, i);
      } else if (e.target.closest('.song-add')) {
        e.stopPropagation();
        openAddToModal(s);
      } else if (e.target.closest('.song-remove')) {
        e.stopPropagation();
        if (opts.historyRemove) removeHistory(i);
        else removeFromPlaylist(opts.removeFrom, s.id, containerId, i);
      }
    });
    box.appendChild(row);
  });
  if (rows.length < songs.length) {
    const note = document.createElement('div');
    note.className = 'song-more-note';
    note.textContent = `仅显示前 ${rows.length} 首，共 ${songs.length} 首；双击任意歌曲或点「播放全部」按整张歌单播放`;
    box.appendChild(note);
  }
  highlightPlaying(containerId);
}

function highlightPlaying(containerId) {
  const rows = $(containerId).querySelectorAll('.song-row');
  const playingSong = state.current >= 0 ? state.queue[state.current] : null;
  let list = state.library;
  if (containerId === 'searchList') list = state.searchSongs;
  else if (containerId === 'playlistList') {
    if (state.currentPlaylistId === SRC_PLAYLIST) list = (state.srcPlaylist && state.srcPlaylist.songs) || [];
    else {
      const pl = getPlaylist(state.currentPlaylistId);
      list = pl ? pl.songs : [];
    }
  } else if (containerId === 'historyList') list = state.history;
  rows.forEach((r, i) => {
    const song = list[i];
    r.classList.toggle('playing', !!(playingSong && song && song.id === playingSong.id));
  });
}

/* ---------- 收藏 ---------- */
function toggleLike(song, containerId, i) {
  const idx = state.library.findIndex(x => x.id === song.id);
  if (idx >= 0) {
    state.library.splice(idx, 1);
    toast('已取消收藏');
  } else {
    state.library.push(song);
    toast('已收藏到「我喜欢的音乐」');
  }
  saveLibrary();
  updateLibCount();
  const container = $(containerId);
  const btn = container && container.querySelector(`.song-row[data-index="${i}"] .song-like`);
  if (btn) btn.classList.toggle('liked', idx < 0);
  // 若正在查看“我喜欢的音乐”详情，刷新列表
  if (containerId === 'playlistList' && state.currentPlaylistId === null &&
      $('view-playlist-detail').classList.contains('active')) {
    openPlaylist(null);
  }
  // 同步底部播放条的收藏状态（若收藏的正是当前播放歌曲）
  if (state.current >= 0 && state.queue[state.current] && state.queue[state.current].id === song.id) {
    $('likeBtn').classList.toggle('liked', idx < 0);
  }
}

function loadLibrary() {
  try {
    const raw = localStorage.getItem('kkmusic_library');
    state.library = raw ? JSON.parse(raw) : [];
  } catch { state.library = []; }
  try {
    const raw = localStorage.getItem('kkmusic_playlists');
    state.playlists = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(state.playlists)) state.playlists = [];
  } catch { state.playlists = []; }
  updateLibCount();
}
function saveLibrary() {
  localStorage.setItem('kkmusic_library', JSON.stringify(state.library));
}
function savePlaylists() {
  localStorage.setItem('kkmusic_playlists', JSON.stringify(state.playlists));
  updateLibCount();
}
function updateLibCount() {
  $('libCount').textContent = state.playlists.length + 1; // 自建歌单 + 我喜欢的音乐
}

// null 表示“我喜欢的音乐”
function getPlaylist(id) {
  if (id === null || id === undefined || id === '__fav__') return null;
  return state.playlists.find(p => p.id === id) || null;
}

/* ---------- 侧边栏折叠歌单树 ---------- */
function renderPlaylistTree() {
  const tree = $('playlistTree');
  if (!tree) return;
  const favSvg = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54z"/></svg>';
  const musicSvg = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>';

  let html = '';
  // 我喜欢的音乐（固定项）
  html += `<div class="tree-item" data-id="__fav__">
    ${favSvg}<span class="tree-name">我喜欢的音乐</span><span class="tree-count">${state.library.length}</span>
  </div>`;
  // 自建歌单
  state.playlists.forEach(p => {
    html += `<div class="tree-item" data-id="${escapeAttr(p.id)}">
      ${musicSvg}<span class="tree-name">${escapeHtml(p.name)}</span><span class="tree-count">${(p.songs || []).length}</span>
    </div>`;
  });
  // 新建入口
  html += `<button class="tree-add" id="treeAddBtn">
    <svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>新建歌单
  </button>`;
  tree.innerHTML = html;

  tree.querySelectorAll('.tree-item').forEach(item => {
    item.addEventListener('click', () => {
      const key = item.dataset.id;
      openPlaylist(key === '__fav__' ? null : key);
    });
  });
  $('treeAddBtn')?.addEventListener('click', () => showNameModal('create'));
}

// 折叠 / 展开（记住状态）
function setFolderOpen(open) {
  const folder = $('playlistFolder');
  const tree = $('playlistTree');
  if (!folder || !tree) return;
  folder.classList.toggle('open', open);
  tree.style.display = open ? 'block' : 'none';
  try { localStorage.setItem('kkmusic_folder_open', open ? '1' : '0'); } catch (_) {}
}
function toggleFolder() {
  const folder = $('playlistFolder');
  setFolderOpen(!folder.classList.contains('open'));
}

/* ---------- 歌单详情 / 管理 ---------- */
function openPlaylist(id) {
  state.currentPlaylistId = id;
  state.detailFrom = 'library';
  const pl = getPlaylist(id);
  const songs = pl ? (pl.songs || []) : state.library;
  $('plDetailKind').textContent = pl ? '自建歌单' : '系统歌单';
  $('plDetailName').textContent = pl ? pl.name : '我喜欢的音乐';
  $('plDetailCount').textContent = `${songs.length} 首歌曲`;
  $('plRenameBtn').style.display = pl ? '' : 'none';
  $('plDeleteBtn').style.display = pl ? '' : 'none';
  $('playlistEmpty').style.display = songs.length ? 'none' : 'flex';
  renderSongList('playlistList', songs, pl ? { removeFrom: pl.id, addToPlaylist: true } : { addToPlaylist: true });
  switchView('playlist-detail');
}

function removeFromPlaylist(playlistId, songId, containerId, index) {
  const pl = getPlaylist(playlistId);
  if (!pl) return;
  pl.songs = (pl.songs || []).filter(s => s.id !== songId);
  savePlaylists();
  const songs = pl.songs;
  $('plDetailCount').textContent = `${songs.length} 首歌曲`;
  $('playlistEmpty').style.display = songs.length ? 'none' : 'flex';
  renderSongList('playlistList', songs, { removeFrom: pl.id, addToPlaylist: true });
  toast('已从歌单移除');
}

function deletePlaylist(id) {
  const pl = getPlaylist(id);
  if (!pl) return;
  if (!confirm(`确定删除歌单「${pl.name}」吗？歌曲不会从其他地方删除。`)) return;
  state.playlists = state.playlists.filter(p => p.id !== id);
  savePlaylists();
  renderPlaylistTree();
  if (state.currentPlaylistId === id) switchView('library');
  toast('歌单已删除');
}

// 命名弹窗：mode='create' 新建，mode='rename' 重命名当前歌单
let nameModalMode = 'create';
function showNameModal(mode) {
  nameModalMode = mode;
  const modal = $('nameModal');
  if (mode === 'rename') {
    const pl = getPlaylist(state.currentPlaylistId);
    if (!pl) return;
    $('nameModalTitle').textContent = '重命名歌单';
    $('nameModalInput').value = pl.name;
  } else {
    $('nameModalTitle').textContent = '新建歌单';
    $('nameModalInput').value = '';
  }
  modal.style.display = 'flex';
  setTimeout(() => { $('nameModalInput').focus(); $('nameModalInput').select(); }, 0);
}
function closeNameModal() { $('nameModal').style.display = 'none'; }
function confirmName() {
  const name = $('nameModalInput').value.trim();
  if (!name) { toast('请输入歌单名称'); return; }
  if (nameModalMode === 'create') {
    const pl = { id: 'pl_' + Date.now() + '_' + Math.floor(Math.random() * 1000), name, songs: [], createdAt: Date.now() };
    state.playlists.push(pl);
    savePlaylists();
    closeNameModal();
    renderPlaylistTree();
    setFolderOpen(true);
    toast(`已创建歌单「${name}」`);
  } else {
    const pl = getPlaylist(state.currentPlaylistId);
    if (!pl) { closeNameModal(); return; }
    pl.name = name;
    savePlaylists();
    $('plDetailName').textContent = name;
    closeNameModal();
    renderPlaylistTree();
    toast('歌单已重命名');
  }
}

/* ---------- 添加到歌单 ---------- */
let pendingAddSong = null;
function openAddToModal(song) {
  pendingAddSong = song;
  const box = $('addToList');
  const musicSvg = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>';
  if (!state.playlists.length) {
    box.innerHTML = '<div class="add-to-empty">还没有自建歌单，先在「我的歌单」里新建一个吧</div>';
  } else {
    box.innerHTML = state.playlists.map(p => {
      const has = (p.songs || []).some(s => s.id === song.id);
      return `<button class="add-to-item" data-id="${escapeAttr(p.id)}">${musicSvg}<span style="flex:1">${escapeHtml(p.name)}</span>${has ? '<span style="font-size:12px;color:var(--accent)">已添加</span>' : ''}</button>`;
    }).join('');
    box.querySelectorAll('.add-to-item').forEach(btn => {
      btn.addEventListener('click', () => addSongToPlaylist(btn.dataset.id, song));
    });
  }
  $('addToModal').style.display = 'flex';
}
function closeAddToModal() { $('addToModal').style.display = 'none'; pendingAddSong = null; }
function addSongToPlaylist(playlistId, song) {
  const pl = getPlaylist(playlistId);
  if (!pl) return;
  if (!pl.songs) pl.songs = [];
  if (pl.songs.some(s => s.id === song.id)) { toast('这首歌已在歌单里'); closeAddToModal(); return; }
  pl.songs.push(song);
  savePlaylists();
  closeAddToModal();
  toast(`已添加到「${pl.name}」`);
  // 若正在看该歌单，刷新
  if (state.currentPlaylistId === playlistId && $('view-playlist-detail').classList.contains('active')) {
    openPlaylist(playlistId);
  }
}

// 绑定歌单相关事件（只绑定一次）
function bindPlaylistEvents() {
  renderPlaylistTree();
  $('playlistFolderHead')?.addEventListener('click', toggleFolder);
  // 恢复折叠状态
  let open = false;
  try { open = localStorage.getItem('kkmusic_folder_open') === '1'; } catch (_) {}
  setFolderOpen(open);
  $('nameModalCancel')?.addEventListener('click', closeNameModal);
  $('nameModalOk')?.addEventListener('click', confirmName);
  $('nameModalInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') confirmName();
    else if (e.key === 'Escape') closeNameModal();
  });
  $('nameModal')?.addEventListener('click', e => { if (e.target === $('nameModal')) closeNameModal(); });
  $('plBackBtn')?.addEventListener('click', () => {
    switchView(state.detailFrom === 'library' ? 'library' : 'discover');
  });
  $('plRenameBtn')?.addEventListener('click', () => showNameModal('rename'));
  $('plDeleteBtn')?.addEventListener('click', () => {
    if (state.currentPlaylistId && state.currentPlaylistId !== SRC_PLAYLIST) deletePlaylist(state.currentPlaylistId);
  });
  $('plPlayAllBtn')?.addEventListener('click', () => {
    let songs;
    if (state.currentPlaylistId === SRC_PLAYLIST) songs = (state.srcPlaylist && state.srcPlaylist.songs) || [];
    else {
      const pl = getPlaylist(state.currentPlaylistId);
      songs = pl ? (pl.songs || []) : state.library;
    }
    if (!songs.length) { toast('歌单里还没有歌曲'); return; }
    playQueue(songs, 0);
    toast(`开始播放歌单（${songs.length} 首）`);
  });
  $('addToCancel')?.addEventListener('click', closeAddToModal);
  $('addToModal')?.addEventListener('click', e => { if (e.target === $('addToModal')) closeAddToModal(); });
}

/* ---------- 播放历史 ---------- */
const HISTORY_KEY = 'kkmusic_play_history';
const HISTORY_MAX = 200;
function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (Array.isArray(raw)) state.history = raw.filter(s => s && s.id && s.name).slice(0, HISTORY_MAX);
  } catch (_) { state.history = []; }
}
function saveHistory() {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history)); } catch (_) {}
}
function recordHistory(song) {
  if (!song || !song.id) return;
  const idx = state.history.findIndex(s => s.id === song.id);
  if (idx > 0) state.history.splice(idx, 1);
  else if (idx === 0) state.history.splice(0, 1);
  state.history.unshift(Object.assign({}, song));
  if (state.history.length > HISTORY_MAX) state.history.length = HISTORY_MAX;
  saveHistory();
}
function removeHistory(i) {
  if (i < 0 || i >= state.history.length) return;
  state.history.splice(i, 1);
  saveHistory();
  renderHistory();
  toast('已从播放历史移除');
}
function clearHistory() {
  if (!state.history.length) return;
  state.history = [];
  saveHistory();
  renderHistory();
  toast('播放历史已清空');
}
function renderHistory() {
  const box = $('historyList');
  if (!box) return;
  const empty = $('historyEmpty');
  if (empty) empty.style.display = state.history.length ? 'none' : 'flex';
  renderSongList('historyList', state.history, { historyRemove: true });
}
$('clearHistoryBtn')?.addEventListener('click', clearHistory);

/* ---------- 播放控制 ---------- */
function playQueue(songs, index) {
  state.queue = songs.slice();
  playAt(index);
}

async function playAt(index) {
  if (index < 0 || index >= state.queue.length) return;
  state.current = index;
  const song = state.queue[index];

  $('playerTitle').textContent = song.name;
  $('playerArtist').textContent = song.artists;
  const cover = $('playerCover');
  if (song.pic) cover.innerHTML = `<img class="player-cover" src="${song.pic}" alt="">`;
  else cover.innerHTML = `<svg viewBox="0 0 24 24" width="28" height="28"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>`;

  const liked = state.library.some(x => x.id === song.id);
  $('likeBtn').classList.toggle('liked', liked);

  // 若正在歌词界面，立即更新歌名/封面
  if ($('view-lyrics').classList.contains('active')) renderLyricsView();
  lyricManual = false;
  lyricViewIndex = -1;

  highlightPlaying('searchList');
  highlightPlaying('playlistList');

  toast('正在获取播放地址…');
  try {
    // 先把完整歌曲信息补回音源缓存：重启后历史歌曲只剩 id，
    // 没有这步取链会拿不到来源平台标记，导致误报“无音源可播放”。
    window.musicApi.primeSong(song).catch(() => {});
    // 网易云歌单/榜单里的曲子：后端会先拿歌名+歌手去当前音源找完整版，找不到再用网易试听
    let url = null;
    try { url = await call('playUrl', song); } catch (_) { url = await call('getUrl', song.id); }
    if (!url) { toast('该歌曲暂无可播放音源'); return; }
    audio.src = url;
    audio.play().catch(() => toast('播放失败，请重试'));
    // 歌词：只使用当前音源自带的歌词，避免全网匹配到同名但不同版本导致对不上
    loadLyricFor(song);
  } catch (e) {
    toast('获取播放地址失败：' + e.message);
  }
}

function togglePlay() {
  if (!audio.src) { if (state.queue.length) playAt(state.current); return; }
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

function next(manual = false) {
  if (!state.queue.length) return;
  let i = state.current;
  if (state.mode === 'shuffle' && state.queue.length > 1) {
    do { i = Math.floor(Math.random() * state.queue.length); } while (i === state.current);
  } else {
    i = state.current + 1;
    if (i >= state.queue.length) i = manual ? 0 : (state.mode === 'single' ? state.current : 0);
  }
  playAt(i);
}

function prev() {
  if (!state.queue.length) return;
  let i = state.current - 1;
  if (i < 0) i = state.queue.length - 1;
  playAt(i);
}

/* ---------- 播放器事件 ---------- */
$('playBtn').addEventListener('click', togglePlay);
$('nextBtn').addEventListener('click', () => next(true));
$('prevBtn').addEventListener('click', prev);

audio.addEventListener('play', () => {
  const playingSong = state.queue[state.current];
  if (playingSong) recordHistory(playingSong);
  $('playBtn').classList.add('playing');
  $('playIcon').innerHTML = '<path fill="currentColor" d="M6 5h4v14H6zm8 0h4v14h-4z"/>';
  $('lyricsCover')?.classList.add('spinning');
  if (lyricEnabled) window.musicApi.lyricPlaying(true).catch(() => {});
  startLyricTicker();
});
// 网易云歌单里的冷门/外语曲目，当前音源找不到同款时会退回 30 秒试听，提示一下
audio.addEventListener('loadedmetadata', () => {
  const song = state.queue[state.current];
  if (!song) return;
  if (String(song.id).startsWith('nid:') && audio.duration > 0 && audio.duration <= 35) {
    toast('当前音源没找到这首歌的完整版，先试听 30 秒');
  }
  // 拿到真实时长后复检歌词：之前按估算时长挑的版本可能不对，自动换到能对上的那一版
  const realDur = Math.round((audio.duration || 0) * 1000);
  if (realDur > 0) {
    if (state.lyricPending) {
      state.lyricRecheck = realDur; // 排查还在进行，结束后自动再校验一次
    } else if (String(song.id) === String(state.lyricSongId) && Math.abs(realDur - (state.lyricDur || 0)) > 3000) {
      loadLyricFor(song, { duration: realDur, force: true });
    }
  }
});
audio.addEventListener('pause', () => {
  $('playBtn').classList.remove('playing');
  $('playIcon').innerHTML = '<path fill="currentColor" d="M8 5v14l11-7z"/>';
  $('lyricsCover')?.classList.remove('spinning');
  if (lyricEnabled) window.musicApi.lyricPlaying(false).catch(() => {});
  stopLyricTicker();
  pushLyricClock(true);
});
audio.addEventListener('ended', () => {
  if (state.mode === 'single') { audio.currentTime = 0; audio.play(); }
  else next(false);
});
audio.addEventListener('timeupdate', () => {
  $('currentTime').textContent = fmtTime(audio.currentTime);
  const dur = audio.duration || 0;
  $('duration').textContent = fmtTime(dur);
  const pct = dur ? (audio.currentTime / dur * 100) : 0;
  $('progress').value = pct;
  $('progress').style.setProperty('--pct', pct + '%');
  // 桌面歌词高亮随播放进度滚动
  if (lyricEnabled && state.lyricLines.length) {
    const t = audio.currentTime + LYRIC_LEAD;
    let idx = -1;
    for (let i = 0; i < state.lyricLines.length; i++) {
      if (state.lyricLines[i].time <= t) idx = i; else break;
    }
    if (idx !== state.lyricIndex) {
      state.lyricIndex = idx;
      window.musicApi.lyricIndex(idx).catch(() => {});
      lyricManual = false; // 换句时恢复自动跟随
      if ($('view-lyrics').classList.contains('active')) highlightLyricLine();
    }
    if ($('view-lyrics').classList.contains('active')) updateLyricProgress();
    pushLyricClock(true);
  }
});

$('progress').addEventListener('input', e => {
  const dur = audio.duration || 0;
  if (dur) audio.currentTime = e.target.value / 100 * dur;
  pushLyricClock(true);
});

const VOLUME_KEY = 'kkmusic_volume';
let lastVolume = 0.7;
function loadSavedVolume() {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.7;
  } catch (_) { return 0.7; }
}
function saveVolume() {
  try { localStorage.setItem(VOLUME_KEY, String(audio.volume)); } catch (_) {}
}
const VOLUME_ON_PATH = '<path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4.03v8.05A4.5 4.5 0 0 0 16.5 12z"/>';
const VOLUME_OFF_PATH = '<path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4.03v8.05A4.5 4.5 0 0 0 16.5 12z" opacity=".4"/><path fill="currentColor" d="M22 11.41L19.41 9 17 11.41 14.59 9 13 10.59 15.41 13 13 15.41 14.59 17 17 14.59 19.41 17 21 15.41 18.59 13z"/>';

function updateVolumeIcon() {
  const muted = audio.muted || audio.volume === 0;
  [['volumeBtn', 'volumeIcon'], ['volumeMiniBtn', 'volumeMiniIcon']].forEach(([btn, icon]) => {
    const b = $(btn), i = $(icon);
    if (!b || !i) return;
    b.classList.toggle('active', !muted);
    b.title = muted ? '取消静音' : '静音';
    i.innerHTML = muted ? VOLUME_OFF_PATH : VOLUME_ON_PATH;
  });
}

function toggleMute() {
  if (audio.muted || audio.volume === 0) {
    audio.muted = false;
    audio.volume = lastVolume > 0 ? lastVolume : 0.7;
    saveVolume();
  } else {
    lastVolume = audio.volume;
    audio.muted = true;
  }
  $('volume').value = Math.round(audio.volume * 100);
  updateVolumeIcon();
}

$('volume').addEventListener('input', e => {
  audio.volume = e.target.value / 100;
  if (audio.volume > 0) { audio.muted = false; lastVolume = audio.volume; }
  saveVolume();
  updateVolumeIcon();
});
$('volumeBtn')?.addEventListener('click', toggleMute);
$('volumeMiniBtn')?.addEventListener('click', toggleMute);

$('modeBtn').addEventListener('click', () => {
  const i = MODES.indexOf(state.mode);
  state.mode = MODES[(i + 1) % MODES.length];
  $('modeBtn').title = MODE_LABEL[state.mode];
  $('modeIcon').innerHTML = state.mode === 'single'
    ? '<path fill="currentColor" d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/><text x="10" y="15" font-size="9" fill="currentColor">1</text>'
    : state.mode === 'shuffle'
      ? '<path fill="currentColor" d="M17 3l4 4-4 4V8h-3.5l-2.2 3.1 2.2 3.1H17V11l4 4-4 4v-3h-4.2l-3.5-5L5 17H2l4-6-4-6h3l3 4.5L11.8 8H17V3z"/>'
      : '<path fill="currentColor" d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>';
  toast(MODE_LABEL[state.mode]);
});

$('likeBtn').addEventListener('click', () => {
  if (state.current < 0) { toast('请先播放一首歌曲'); return; }
  const song = state.queue[state.current];
  if (!song) return;
  toggleLike(song, 'libraryList', -1);
});

// 空格键播放/暂停
document.addEventListener('keydown', e => {
  if (e.code === 'Space' && e.target.tagName !== 'INPUT') {
    e.preventDefault();
    togglePlay();
  }
});

/* ---------- 应用内歌词界面 ---------- */
let lastMainView = 'discover'; // 进入歌词前的视图，返回时恢复
let lyricManual = false;       // 滚轮手动选句，换句后恢复自动跟随
let lyricViewIndex = -1;       // 当前显示的那一句

function openLyricsView() {
  const activeView = document.querySelector('.view.active');
  if (activeView && activeView.id !== 'view-lyrics') lastMainView = activeView.id.replace(/^view-/, '');
  switchView('lyrics');
}
function closeLyricsView() { switchView(lastMainView || 'discover'); }

function renderLyricsView() {
  const song = state.current >= 0 ? state.queue[state.current] : null;
  // 封面
  const cover = $('lyricsCover');
  if (song && song.pic) cover.innerHTML = `<img src="${song.pic}" alt="">`;
  else cover.innerHTML = '<svg viewBox="0 0 24 24" width="60" height="60"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>';
  if ($('lyricsBg')) $('lyricsBg').style.backgroundImage = song && song.pic ? `url(${song.pic})` : 'none';
  $('lyricsTitle').textContent = song ? song.name : '未播放';
  $('lyricsArtist').textContent = song ? song.artists : '—';
  cover.classList.toggle('spinning', !!song && !audio.paused);
  renderLyricLines();
}

function renderLyricLines() {
  const box = $('lyricsScroll');
  if (!box) return;
  const lines = state.lyricLines || [];
  const hint = $('lyricsHint');
  if (!lines.length) {
    box.innerHTML = '';
    if (hint) hint.style.display = 'block';
    updateLyricHint();
    return;
  }
  if (hint) hint.style.display = 'none';
  // 软件内歌词正常多行显示；底层灰字 + 上层彩字从左到右覆盖
  box.innerHTML = `<div class="lyrics-track">` + lines.map((l, i) => {
    const text = escapeHtml(l.text || '　');
    return `<div class="lyric-line" data-index="${i}" data-time="${l.time}">
      <span class="lyric-text"><span class="lyric-base">${text}</span><span class="lyric-fill">${text}</span></span>
    </div>`;
  }).join('') + `</div>`;
  box.querySelectorAll('.lyric-line[data-time]').forEach(el => {
    el.addEventListener('click', () => {
      const t = parseFloat(el.dataset.time);
      if (isFinite(t)) {
        audio.currentTime = t;
        lyricManual = false;
        if (audio.paused) audio.play().catch(() => {});
      }
    });
  });
  // 鼠标滚轮正常滚动歌词，滚动条隐藏
  box.onwheel = null;
  highlightLyricLine();
  updateLyricProgress();
  updateLyricHint();
}

function highlightLyricLine() {
  const box = $('lyricsScroll');
  if (!box) return;
  const all = box.querySelectorAll('.lyric-line');
  all.forEach(el => {
    el.classList.remove('active');
    const fill = el.querySelector('.lyric-fill');
    if (fill) fill.style.width = '0%';
  });
  const idx = state.lyricIndex;
  if (idx < 0) return;
  const el = box.querySelector(`.lyric-line[data-index="${idx}"]`);
  if (!el) return;
  el.classList.add('active');
  lyricViewIndex = idx;
  // 把当前行滚到歌词区中间
  const d = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  box.scrollTop += d - (box.clientHeight - el.offsetHeight) / 2;
}

// 按字数估算一句实际演唱时长：不能一律拖到下一行时间戳，
// 否则两句之间有大段间奏时，绿色覆盖会明显比唱得慢。
function lyricLineDuration(idx) {
  const lines = state.lyricLines || [];
  const cur = lines[idx];
  if (!cur) return 1;
  const next = lines[idx + 1];
  const gap = next && next.time > cur.time ? next.time - cur.time : 6;
  const chars = String(cur.text || '').replace(/\s/g, '').length;
  const spoken = Math.max(1.2, chars * 0.32);
  return Math.max(0.6, Math.min(gap, spoken));
}

// 当前这句的覆盖百分比
function lyricProgressPct() {
  const lines = state.lyricLines || [];
  const idx = state.lyricIndex;
  if (idx < 0 || !lines[idx]) return 0;
  const cur = lines[idx];
  const span = lyricLineDuration(idx);
  return Math.max(0, Math.min(100, (audio.currentTime + LYRIC_LEAD - cur.time) / span * 100));
}

// 唱到当前句时，用另一种颜色从左到右覆盖（卡拉OK式）
function updateLyricProgress() {
  const box = $('lyricsScroll');
  if (!box) return;
  const idx = state.lyricIndex;
  const pct = lyricProgressPct();
  const fill = box.querySelector(`.lyric-line[data-index="${idx}"] .lyric-fill`);
  if (fill) fill.style.width = pct + '%';
}

async function loadLyricFor(song, opts = {}) {
  if (!song) return;
  const songId = String(song.id);
  state.lyricPending = true;
  try {
    // 真实播放时长优先（audio.duration），其次歌曲信息里的时长
    const realDur = Math.round((audio.duration || 0) * 1000);
    const dur = opts.duration || realDur || Number(song.duration) || 0;
    const skip = opts.skip || [];
    const prevKey = state.lyricMeta && state.lyricMeta.key;

    let r = null;
    try { r = await call('resolveLyric', song, { duration: dur, skip }); } catch (_) {}
    if (!r) r = { lrc: '', trans: '', source: '', key: '', verified: false, reason: '', tried: 0, alternatives: [] };

    // 已经切到别的歌了，本次结果作废
    const cur = state.queue[state.current];
    if (cur && String(cur.id) !== songId) return;

    state.lyric = r.lrc || '';
    state.trans = r.trans || '';
    state.lyricMeta = r;
    state.lyricSongId = songId;
    state.lyricDur = dur;
    state.lyricSkip = skip.concat(r.key ? [r.key] : []);
    state.lyricLines = parseLrc(state.lyric);
    state.lyricIndex = -1;
    lyricViewIndex = -1;
    lyricManual = false;
    if ($('view-lyrics').classList.contains('active')) renderLyricLines();
    if (lyricEnabled) {
      window.musicApi.lyricLines(state.lyricLines).catch(() => {});
      window.musicApi.lyricIndex(-1).catch(() => {});
      pushLyricClock(true);
    }
    updateLyricHint();

    // 自动切换提示：之前有词、这次换了来源，说明排查后换了版本
    if (!opts.quiet && state.lyric && prevKey && r.key && prevKey !== r.key) {
      toast('歌词不匹配，已自动切换到：' + (r.source || '其他版本'));
    }
  } catch (_) {
  } finally {
    state.lyricPending = false;
  }

  // 排查期间拿到了真实时长：按真实时长再校验一次，不对就自动换版本
  const recheck = state.lyricRecheck || 0;
  state.lyricRecheck = 0;
  if (recheck > 0 && Math.abs(recheck - (state.lyricDur || 0)) > 3000) {
    await loadLyricFor(song, { duration: recheck, force: true, quiet: true });
  }
}

// 歌词页提示：来源 + 是否通过校验
function updateLyricHint() {
  const hint = $('lyricsHint');
  const src = $('lyricsSource');
  const m = state.lyricMeta;
  if (hint) {
    if (!state.lyricLines || !state.lyricLines.length) {
      hint.style.display = 'block';
      hint.textContent = (m && m.reason) ? `当前音源暂无歌词（${m.reason}）` : '当前音源暂无歌词';
    } else if (m && m.verified === false) {
      hint.style.display = 'block';
      hint.textContent = `歌词可能不匹配：${m.reason || '校验未通过'}，可点「换一版歌词」`;
    } else {
      hint.style.display = 'none';
    }
  }
  if (src) {
    src.textContent = m && m.source ? `歌词来源：${m.source}${m.verified ? ' · 已校验' : ''}` : '';
  }
}

// 手动换一版：把已经用过的候选跳过，取下一个
async function switchLyricVersion() {
  const song = state.queue[state.current];
  if (!song) return;
  const dur = Math.round((audio.duration || 0) * 1000) || Number(song.duration) || 0;
  const tried = state.lyricSkip || [];
  if (!tried.length) { toast('没有其他可用的歌词版本'); return; }
  toast('正在排查其他歌词版本…');
  await loadLyricFor(song, { duration: dur, skip: tried, force: true, quiet: true });
  if (state.lyric) toast('已切换到：' + ((state.lyricMeta && state.lyricMeta.source) || '其他版本'));
  else toast('没有更多可用的歌词版本');
}

function bindLyricsPage() {
  // 仅左下角专辑封面小块可点击进入歌词页
  $('playerCover')?.addEventListener('click', e => { e.stopPropagation(); openLyricsView(); });
  $('lyricsBackBtn')?.addEventListener('click', e => { e.stopPropagation(); closeLyricsView(); });
  // 手动换一版歌词（自动排查仍然不够对时用）
  $('lyricsSwitchBtn')?.addEventListener('click', e => { e.stopPropagation(); switchLyricVersion(); });
}

/* ---------- 桌面歌词设置 ---------- */
function bindLyricSettings() {
  $('lyricEnabled')?.addEventListener('change', e => setLyricEnabled(e.target.checked));
  $('lyricQuickBtn')?.addEventListener('click', () => setLyricEnabled(!lyricEnabled));

  const color = $('lyricColor'), colorText = $('lyricColorText');
  color?.addEventListener('input', e => {
    lyricCfg.color = e.target.value;
    if (colorText) colorText.value = e.target.value;
    saveLyricConfig(); pushLyricStyle();
  });
  colorText?.addEventListener('change', e => {
    let v = e.target.value.trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(v)) { e.target.value = lyricCfg.color; return; }
    lyricCfg.color = v; if (color) color.value = v;
    saveLyricConfig(); pushLyricStyle();
  });
  $('lyricSize')?.addEventListener('input', e => {
    lyricCfg.size = parseInt(e.target.value, 10);
    $('lyricSizeVal').textContent = lyricCfg.size;
    saveLyricConfig(); pushLyricStyle();
  });
  $('lyricFont')?.addEventListener('change', e => {
    lyricCfg.font = e.target.value;
    saveLyricConfig(); pushLyricStyle();
  });
  $('lyricOpacity')?.addEventListener('input', e => {
    lyricCfg.opacity = parseInt(e.target.value, 10);
    $('lyricOpacityVal').textContent = lyricCfg.opacity;
    saveLyricConfig(); pushLyricStyle();
  });
  $('lyricResetBtn')?.addEventListener('click', () => {
    Object.assign(lyricCfg, LYRIC_DEFAULT);
    loadLyricConfig();
    saveLyricConfig(); pushLyricStyle();
    toast('歌词样式已恢复默认');
  });
}

/* ---------- 设置 ---------- */
function applySourceMode(id) {
  state.sourceId = id;
  const isLink = id === 'link';
  $('searchInput').placeholder = isLink
    ? '粘贴歌曲链接或音频地址，回车播放'
    : '搜索歌曲、歌手';
  $('searchEmptyText').textContent = isLink
    ? '粘贴网易云 / QQ音乐 / 酷我等歌曲分享链接，或 .mp3 / .m4a 音频直链，回车即可播放'
    : '输入关键词搜索你喜欢的音乐';
}

async function refreshSources() {
  try {
    const info = await call('sources');
    applySourceMode(info.current);
    const currentSrc = info.list.find(s => s.id === info.current);
    $('sourceName').textContent = currentSrc ? currentSrc.name : info.current;
    return info.current;
  } catch (e) {
    toast('加载音源列表失败：' + e.message);
    return null;
  }
}

// 切换音源（由音源列表项点击触发）
async function switchSource(id) {
  try {
    await call('setSource', id);
    state.sourceId = id;
    applySourceMode(id);
    let info = { list: [] };
    try { info = await call('sources'); } catch (_) {}
    const src = info.list.find(s => s.id === id);
    $('sourceName').textContent = src ? src.name : id;
    toast('音源已切换为：' + (src ? src.name : id));
    // 清空搜索区
    $('searchInput').value = '';
    state.searchSongs = [];
    $('searchResults').style.display = 'none';
    $('searchEmpty').style.display = 'flex';
    renderCustomSources(); // 刷新选中态
    state.discoverPage = 1; // 切换音源后推荐回到第一页
    loadDiscover();
  } catch (e) {
    toast('切换音源失败：' + e.message);
  }
}

/* ---------- 左下角音源切换器 ---------- */
function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;');
}

async function renderSourceMenu() {
  const box = $('sourceMenu');
  if (!box) return;
  let list = [], current = state.sourceId;
  try {
    list = await call('listCustomSources');
    const info = await call('sources');
    current = info.current;
  } catch (_) { return; }
  if (!list.length) {
    box.innerHTML = '<div class="source-menu-empty">还没有音源，请到设置里添加</div>';
    return;
  }
  box.innerHTML = '<div class="source-menu-title">切换音源</div>' + list.map(s => {
    const active = s.id === current;
    return `<button class="source-menu-item${active ? ' active' : ''}" data-id="${escapeAttr(s.id)}">
      <span class="dot"></span><span class="name">${escapeHtml(s.name)}</span><span class="tick">✓</span>
    </button>`;
  }).join('') + `<button class="source-menu-manage" id="menuManageBtn">音源管理 / 添加</button>`;

  box.querySelectorAll('.source-menu-item').forEach(item => {
    item.addEventListener('click', e => {
      e.stopPropagation();
      closeSourceMenu();
      if (item.dataset.id !== current) switchSource(item.dataset.id);
    });
  });
  const manage = $('menuManageBtn');
  if (manage) manage.addEventListener('click', e => {
    e.stopPropagation();
    closeSourceMenu();
    switchView('settings');
  });
}

function openSourceMenu() {
  const sw = $('sourceSwitcher');
  const box = $('sourceMenu');
  if (!sw || !box) return;
  sw.classList.add('open');
  box.style.display = 'block';
  renderSourceMenu();
}
function closeSourceMenu() {
  const sw = $('sourceSwitcher');
  const box = $('sourceMenu');
  if (sw) sw.classList.remove('open');
  if (box) box.style.display = 'none';
}

$('sourceBadge')?.addEventListener('click', e => {
  e.stopPropagation();
  const box = $('sourceMenu');
  if (box && box.style.display === 'block') closeSourceMenu();
  else openSourceMenu();
});
document.addEventListener('click', e => {
  if (!e.target.closest('.search-wrap')) hideSearchHistory();
  if (e.target.closest('#sourceSwitcher')) return;
  closeSourceMenu();
});

async function renderCustomSources() {
  const box = $('customSourceList');
  if (!box) return;
  let list = [];
  let current = state.sourceId;
  try {
    list = await call('listCustomSources');
    const info = await call('sources');
    current = info.current;
    state.sourceId = current;
  } catch (e) { return; }
  if (!list.length) {
    box.innerHTML = '<div style="font-size:12px;color:var(--text-sub)">还没有添加音源，粘贴下方的脚本链接添加</div>';
    return;
  }
  box.innerHTML = list.map(s => {
    const active = s.id === current;
    return `
    <div class="custom-source-item${active ? ' active' : ''}" data-id="${escapeAttr(s.id)}" role="button" tabindex="0"
      style="display:flex;align-items:center;gap:8px;padding:9px 11px;background:${active ? 'rgba(49,194,124,0.1)' : 'var(--bg-soft)'};border:1px solid ${active ? '#31c27c' : 'transparent'};border-radius:8px;font-size:13px;cursor:pointer;transition:background .15s">
      <div style="flex:1;min-width:0">
        <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:${active ? '#31c27c' : 'var(--text)'}">${active ? '● ' : ''}${escapeHtml(s.name)}</div>
        <div style="font-size:11px;color:var(--text-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.url)}</div>
      </div>
      <button class="remove-custom-source" data-id="${escapeAttr(s.id)}" title="删除" style="padding:4px 10px;border:1px solid var(--border);border-radius:6px;color:#e35c5c;background:var(--bg)">删除</button>
    </div>`;
  }).join('');
  // 点击音源项切换（点击“删除”按钮时不触发）
  box.querySelectorAll('.custom-source-item').forEach(item => {
    const pick = () => { if (item.dataset.id !== current) switchSource(item.dataset.id); };
    item.addEventListener('click', e => {
      if (e.target.closest('.remove-custom-source')) return;
      pick();
    });
    item.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  });
  box.querySelectorAll('.remove-custom-source').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = btn.dataset.id;
      try {
        await call('removeCustomSource', id);
        toast('已删除自定义音源');
        renderCustomSources();
        refreshSources();
      } catch (err) {
        toast('删除失败：' + err.message);
      }
    });
  });
}

$('addSourceBtn')?.addEventListener('click', async () => {
  const url = $('customSourceUrl').value.trim();
  const name = $('customSourceName').value.trim();
  if (!url) { toast('请粘贴音源脚本链接'); return; }
  const btn = $('addSourceBtn');
  btn.disabled = true;
  btn.textContent = '添加中…';
  try {
    const result = await call('addCustomSource', url, name);
    toast('已添加音源：' + (result.name || '自定义音源'));
    $('customSourceUrl').value = '';
    $('customSourceName').value = '';
    renderCustomSources();
    refreshSources();
  } catch (e) {
    toast('添加失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '添加';
  }
});

/* ---------- 初始化 ---------- */
lastVolume = loadSavedVolume();
audio.volume = lastVolume;
$('volume').value = Math.round(lastVolume * 100);
audio.muted = false;
updateVolumeIcon();
loadLibrary();
loadHistory();
bindPlaylistEvents();
bindLyricsPage();
loadLyricConfig();
bindLyricSettings();
// 若上次开启了桌面歌词，启动时恢复（不弹提示）
if (lyricEnabled) {
  window.musicApi.lyricShow().then(() => {
    pushLyricStyle();
    window.musicApi.lyricLines(state.lyricLines).catch(() => {});
    pushLyricClock(true);
  }).catch(() => {});
}
refreshSources();
// 若当前音源不在自定义列表中，自动选中第一个自定义音源（界面只展示自定义音源）
(async () => {
  try {
    const [info, custom] = await Promise.all([call('sources'), call('listCustomSources')]);
    if (custom.length && !custom.some(s => s.id === info.current)) {
      await switchSource(custom[0].id);
    }
  } catch (_) {}
  renderCustomSources();
})();
loadDiscover();
updateVolumeIcon();
$('modeBtn').title = MODE_LABEL[state.mode];
