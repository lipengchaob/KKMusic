const bridge = window.lyricBridge;
const stage = document.getElementById('stage');
const linesBox = document.getElementById('lines');
const idleEl = linesBox.querySelector('.line.idle');
const lockBtn = document.getElementById('lockBtn');
const lockIcon = document.getElementById('lockIcon');
const LOCK_CLOSED_SVG = '<rect x="5" y="10" width="14" height="10" rx="2" fill="currentColor"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="2"></path>';
const LOCK_OPEN_SVG = '<rect x="5" y="10" width="14" height="10" rx="2" fill="currentColor"></rect><path d="M8 10V7a4 4 0 0 1 7.5-2" fill="none" stroke="currentColor" stroke-width="2"></path>';
const sizeDown = document.getElementById('sizeDown');
const sizeUp = document.getElementById('sizeUp');
const sizeLabel = document.getElementById('sizeLabel');
const closeBtn = document.getElementById('closeBtn');
const resizeGrip = document.getElementById('resizeGrip');

// 两个固定槽位：0 = 左上（偶数行），1 = 右下（奇数行）
const slots = Array.from(linesBox.querySelectorAll('.slot')).map(root => ({
  root,
  content: root.querySelector('.lyric-content'),
  base: root.querySelector('.lyric-base'),
  fill: root.querySelector('.lyric-fill'),
  text: '',
  isCurrent: false
}));

let lines = [];              // [{time, text}]，按时间升序
let current = -1;            // 当前行下标
let locked = false;
let fontSize = 28;
let interactive = false;

// 音频时钟锚点：渲染进程低频同步，这里用 rAF 本地插值。
let clock = { time: 0, at: Date.now() };
let playing = false;
let rate = 1;
let raf = 0;
let lastPct = -100;
let progressOverride = null; // 兼容旧版纯数字进度

function resetFills() {
  slots.forEach(s => { s.fill.style.clipPath = 'inset(0 100% 0 0)'; });
}

// 只测量是否超宽，不立即滚动；真正触发放在唱到半句时
function measureScroll(slot) {
  slot.root.classList.remove('scrolling');
  slot.scrolled = false;
  slot.root.style.setProperty('--scroll', '0px');
  slot.overflow = Math.max(0, slot.content.scrollWidth - slot.root.clientWidth);
  if (slot.overflow > 2) {
    slot.root.style.setProperty('--scroll', slot.overflow + 'px');
    slot.root.style.setProperty('--scroll-duration', Math.max(2, Math.min(4, slot.overflow / 55)) + 's');
  }
}

function startScrollOnce(slot) {
  if (slot.scrolled || !slot.overflow || slot.overflow <= 2) return;
  slot.scrolled = true;
  void slot.root.offsetWidth;
  slot.root.classList.add('scrolling');
}

function refreshScroll() {
  slots.forEach(measureScroll);
}

function setSlot(slot, text, isCurrent) {
  if (slot.text !== text) {
    slot.base.textContent = text;
    slot.fill.textContent = text;
    slot.text = text;
    measureScroll(slot);
  }
  slot.isCurrent = isCurrent;
  slot.root.classList.toggle('current', isCurrent);
  slot.root.classList.toggle('next', !isCurrent);
  slot.root.classList.toggle('empty', !text);
}

function renderLines() {
  resetFills();
  lastPct = -100;
  const hasLine = lines.length > 0 && current >= 0 && !!lines[current];

  idleEl.style.display = hasLine ? 'none' : '';
  slots.forEach(s => { s.root.style.visibility = hasLine ? '' : 'hidden'; });

  if (!hasLine) {
    slots.forEach(s => {
      s.isCurrent = false;
      s.root.classList.remove('current', 'next');
      s.root.classList.add('empty');
    });
    return;
  }

  // 关键：行号奇偶决定唯一槽位。第 1 句左上、第 2 句右下；
  // 第 1 句唱完，第 2 句仍在右下，左上直接换成第 3 句。
  const curSlot = current & 1;
  const nextLine = lines[current + 1];
  setSlot(slots[curSlot], lines[current].text || '', true);
  setSlot(slots[1 - curSlot], nextLine ? (nextLine.text || '') : '', false);
  applyProgress(currentPct());
}

function estimatedTime() {
  if (!playing) return clock.time;
  return clock.time + (Date.now() - clock.at) / 1000 * rate;
}

function lineDuration(idx) {
  const cur = lines[idx];
  if (!cur) return 1;
  const next = lines[idx + 1];
  const gap = next && next.time > cur.time ? next.time - cur.time : 6;
  const chars = String(cur.text || '').replace(/\s/g, '').length;
  // 按字数估算实际演唱时长，而不是把覆盖条一直拖到下一行时间戳
  const spoken = Math.max(1.2, chars * 0.32);
  return Math.max(0.6, Math.min(gap, spoken));
}

function currentPct() {
  if (progressOverride != null) return progressOverride;
  if (current < 0 || !lines[current]) return 0;
  const t = estimatedTime();
  const start = lines[current].time;
  const span = lineDuration(current);
  return Math.max(0, Math.min(100, (t - start) / span * 100));
}

function applyProgress(pct) {
  if (current < 0) return;
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  if (Math.abs(p - lastPct) < 0.02) return;
  lastPct = p;
  const slot = slots[current & 1];
  if (!slot || !slot.isCurrent) return;
  // 唱到半句才滚动一次，到尾部停住
  if (p >= 50) startScrollOnce(slot);
  // clip-path 只触发重绘，不触发布局；文字不会被 scaleX 拉扁。
  slot.fill.style.clipPath = `inset(0 ${(100 - p).toFixed(2)}% 0 0)`;
}

function animate() {
  raf = 0;
  if (!playing) return;
  applyProgress(currentPct());
  raf = requestAnimationFrame(animate);
}

function startAnimation() {
  if (playing && !raf) raf = requestAnimationFrame(animate);
}

function stopAnimation() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
}

function applySize(size) {
  fontSize = Math.max(16, Math.min(56, Number(size) || 28));
  document.documentElement.style.setProperty('--sz', fontSize + 'px');
  if (sizeLabel) sizeLabel.textContent = fontSize;
  // 字号变了，长句是否需要滚动也要重新测量
  requestAnimationFrame(refreshScroll);
}

function applyLock(value) {
  locked = !!value;
  stage.classList.toggle('locked', locked);
  if (lockBtn) {
    lockBtn.classList.toggle('on', locked);
    lockBtn.title = locked ? '点击解锁，恢复拖动和调节' : '点击锁定，防止误拖动';
    // 锁定=闭合的锁，解锁=打开的锁
    if (lockIcon) lockIcon.innerHTML = locked ? LOCK_CLOSED_SVG : LOCK_OPEN_SVG;
  }
  updateLockPeek(lastMouse);
}

function setInteractive(value) {
  if (interactive === value) return;
  interactive = value;
  bridge.hover(value);
}

let lastMouse = { clientX: -1, clientY: -1 };
function unlockHit(e) {
  if (!locked) return true;
  if (!e || !lockBtn) return false;
  const r = lockBtn.getBoundingClientRect();
  return e.clientX >= r.left - 10 && e.clientX <= r.right + 10 &&
         e.clientY >= r.top - 10 && e.clientY <= r.bottom + 10;
}
// 锁定后工具条平时隐藏，鼠标靠近顶栏中间的小锁才淡入；
// 命中范围比可点击范围略大，鼠标一过来就能看见。
function lockPeekArea(e) {
  if (!locked || !e || !lockBtn) return false;
  const r = lockBtn.getBoundingClientRect();
  return e.clientX >= r.left - 70 && e.clientX <= r.right + 70 &&
         e.clientY >= r.top - 26 && e.clientY <= r.bottom + 40;
}
function updateLockPeek(e) {
  const near = lockPeekArea(e);
  stage.classList.toggle('peek', near);
  setInteractive(!locked || near);
}

/* ---------- 来自主界面的消息 ---------- */
bridge.onLines(list => {
  lines = Array.isArray(list) ? list : [];
  current = -1;
  lastPct = -100;
  renderLines();
});

bridge.onIndex(idx => {
  const next = Number(idx);
  if (!Number.isFinite(next) || next === current) return;
  current = next;
  lastPct = -100;
  renderLines();
  startAnimation();
});

bridge.onClock(data => {
  progressOverride = null;
  const c = data || {};
  const t = Number(c.time);
  const wasPlaying = playing;
  if (Number.isFinite(t)) {
    const est = wasPlaying ? clock.time + (Date.now() - clock.at) / 1000 * rate : clock.time;
    // 小偏差不重置锚点，避免每次同步都把进度往回拽；大偏差（跳转/缓冲）才硬校正。
    if (!wasPlaying || Math.abs(t - est) > 0.2) clock = { time: t, at: Date.now() };
  }
  playing = !!c.playing;
  const r = Number(c.rate);
  rate = Number.isFinite(r) && r > 0 ? r : 1;
  if (playing) startAnimation();
  else { stopAnimation(); applyProgress(currentPct()); }
});

// 兼容旧通道：只有纯数字百分比时使用
bridge.onProgress(pct => {
  const p = Number(pct);
  if (!Number.isFinite(p)) return;
  progressOverride = p;
  applyProgress(p);
});

bridge.onPlaying(value => {
  playing = !!value;
  if (playing) startAnimation();
  else { stopAnimation(); applyProgress(currentPct()); }
});

bridge.onStyle(style => {
  const s = style || {};
  if (s.color) document.documentElement.style.setProperty('--c', s.color);
  if (s.size) applySize(s.size);
  if (s.font) document.documentElement.style.setProperty('--font', s.font);
  const op = (s.opacity != null ? s.opacity : 30) / 100;
  document.documentElement.style.setProperty('--bg', `rgba(0, 0, 0, ${op.toFixed(2)})`);
  if (s.locked != null) applyLock(s.locked);
});

bridge.onSizeChanged(size => applySize(size));

/* ---------- 工具条 ---------- */
lockBtn?.addEventListener('click', e => {
  e.stopPropagation();
  applyLock(!locked);
  bridge.setLock(locked);
});
sizeDown?.addEventListener('click', e => {
  e.stopPropagation();
  applySize(fontSize - 2);
  bridge.setSize(fontSize);
});
sizeUp?.addEventListener('click', e => {
  e.stopPropagation();
  applySize(fontSize + 2);
  bridge.setSize(fontSize);
});
closeBtn?.addEventListener('click', e => { e.stopPropagation(); bridge.close(); });

/* 未锁定：中间拖动窗口，边缘拉伸；锁定：只有解锁按钮能点 */
let dragging = false, resizing = null, lastX = 0, lastY = 0;
function edgeDir(e) {
  const m = 12;
  let d = '';
  if (e.clientX < m) d += 'w';
  else if (e.clientX > window.innerWidth - m) d += 'e';
  if (e.clientY < m) d += 'n';
  else if (e.clientY > window.innerHeight - m) d += 's';
  return d;
}
stage.addEventListener('mousedown', e => {
  if (locked || e.target.closest('#toolbar') || e.target.closest('#resizeGrip')) return;
  const d = edgeDir(e);
  if (d) resizing = d;
  else dragging = true;
  lastX = e.screenX; lastY = e.screenY;
  e.preventDefault();
});
resizeGrip?.addEventListener('mousedown', e => {
  if (locked) return;
  e.stopPropagation();
  resizing = 'es';
  lastX = e.screenX; lastY = e.screenY;
  e.preventDefault();
});
document.addEventListener('mousemove', e => {
  lastMouse = { clientX: e.clientX, clientY: e.clientY };
  const dx = e.screenX - lastX, dy = e.screenY - lastY;
  if (dragging) bridge.dragMove(dx, dy);
  if (resizing) bridge.resize(resizing, dx, dy);
  lastX = e.screenX; lastY = e.screenY;
  updateLockPeek(e);
});
document.addEventListener('mouseup', () => { dragging = false; resizing = null; });
stage.addEventListener('mouseleave', () => { dragging = false; resizing = null; stage.classList.remove('peek'); setInteractive(false); });
window.addEventListener('blur', () => { dragging = false; resizing = null; stage.classList.remove('peek'); setInteractive(false); });
window.addEventListener('resize', () => { lastPct = -100; refreshScroll(); applyProgress(currentPct()); });

/* 启动时直接读共享本地存储：主界面的样式 IPC 可能早于本页面脚本就绪而丢失，
   锁定/字号等状态必须在这里自行恢复，保证下次打开和上次一致。 */
let initSize = fontSize;
try {
  const cfg = JSON.parse(localStorage.getItem('kkmusic_lyric_cfg') || '{}');
  if (cfg.color) document.documentElement.style.setProperty('--c', cfg.color);
  if (cfg.font) document.documentElement.style.setProperty('--font', cfg.font);
  if (cfg.opacity != null) {
    document.documentElement.style.setProperty('--bg', `rgba(0, 0, 0, ${(cfg.opacity / 100).toFixed(2)})`);
  }
  if (cfg.size) initSize = cfg.size;
} catch (_) {}
applySize(initSize);
try {
  const savedLock = localStorage.getItem('kkmusic_lyric_lock');
  if (savedLock != null) applyLock(savedLock === '1');
} catch (_) {}
renderLines();
