'use strict';

const api = window.launcher;
const I = window.Icons;
const $ = (selector, root = document) => root.querySelector(selector);

const el = {
  backdrop: $('#backdrop'),
  sideGames: $('#side-games'),
  pickerButton: $('#picker-button'),
  logotype: $('#logotype'),
  home: $('#home'),
  picker: $('#picker'),
  quick: $('#quick-links'),
  action: $('#action-area'),
  modalLayer: $('#modal-layer'),
  modal: $('#modal'),
  menuLayer: $('#menu-layer'),
  toast: $('#toast'),
  updateCard: $('#update-card'),
  updateBadge: $('#update-badge'),
};

const state = {
  catalog: [],
  games: {},
  settings: {},
  running: new Set(),
  selected: null,
  view: 'home',
  banner: 0,
  autoplay: !matchMedia('(prefers-reduced-motion: reduce)').matches,
  newsTab: '活动',
  me: null,
  accountStatus: 'checking',
  accountWarning: '',
  modal: null, // { type, ...options }
  lobby: { filter: 'all', status: new Map(), rooms: new Map(), loaded: false, error: false },
  info: {},
  // 云存档设置页的数据：{ loading, games: [{ gameId, local, cloud, error }], online }
  saves: { loading: false, games: [], online: true, busy: null, confirmDelete: null },
  // 启动器自更新：phase = idle | available | downloading | installing
  update: { info: null, phase: 'idle', open: false, shownVersion: null, downloaded: 0, total: null, error: '' },
};

const NEWS_TABS = ['活动', '公告', '资讯'];
const SPEEDS = [0, 1, 5, 10, 20];
let bannerTimer = null;
let toastTimer = null;

// ---------- 工具 ----------
function esc(value = '') {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
const game = (id = state.selected) => state.catalog.find((item) => item.id === id);
// 图片：开发者发布的图片由后台缓存后以完整地址（djm-asset 协议）给出。
const asset = (path) => esc(/^[a-z][a-z0-9+.-]*:/.test(path) ? path : `./assets/${path}`);
const art = (g) => asset(g.artwork);
const thumb = (g) => asset(g.thumb ?? g.artwork);
const bannerArt = (g, b) => (b.image ? asset(b.image) : art(g));
// 占位只用于展示。不得给开发者的目录条目补写文案或用其他字段冒充空字段。
const descriptionHtml = (g) => g.description?.trim() ? esc(g.description) : '暂无游戏介绍';
// 只显示有内容的资讯分类。
const newsTabs = (g) => NEWS_TABS.filter((tab) => g.news?.[tab]?.length);
const number = new Intl.NumberFormat('zh-CN');

function bytes(value) {
  if (!value) return '0 MB';
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}

// 云存档的时间都是北京时间（2026-12-07T20:31:05+08:00），直接显示为 2026-12-07 20:31:05。
const saveBytes = (value) => (value < 1024 ? `${value} B` : bytes(value));
const beijing = (iso) => (iso ? esc(`${iso.slice(0, 10)} ${iso.slice(11, 19)}`) : '');

function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--:--';
  const s = Math.ceil(seconds);
  const pad = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

function toast(message) {
  el.toast.textContent = message;
  el.toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('visible'), 2600);
}

async function attempt(fn) {
  try {
    return await fn();
  } catch (error) {
    toast(error.message || '暂时无法完成，请重试。');
    return undefined;
  }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('无法复制，请手动选择文本。');
  }
}

// ---------- 皮肤 ----------
const skins = [
  { id: 'classic', name: '原版', description: '深色界面 · 游戏原画' },
  { id: 'aero', name: 'aero', description: '透明玻璃 · 晴空海岸', cover: 'aero.webp' },
  { id: 'y2k', name: 'y2k', description: '镭射唱片 · 千禧涩谷', cover: 'y2k.webp' },
];
const isClassic = () => document.body.dataset.skin === 'classic';
const isY2K = () => document.body.dataset.skin === 'y2k';
const artworkKey = () => isY2K() ? 'y2kArtwork' : 'aeroArtwork';
const trackNumber = () => String(state.catalog.indexOf(game()) + 1).padStart(2, '0');

function applySkin() {
  const skin = skins.find(item => item.id === state.settings.skin) ?? skins[0];
  document.body.dataset.skin = skin.id;
  for (const link of document.querySelectorAll('link[data-skin]')) {
    link.disabled = link.dataset.skin !== skin.id;
  }
  // 各皮肤共用同一套事件、游戏状态和下载任务。
  const host = !isClassic() ? $('.titlebar') : $('.stage');
  host.insertBefore(el.quick, !isClassic() ? $('.tools') : el.action);
  el.backdrop.removeAttribute('data-src');
  renderAll();
}

function skinSettings() {
  const g = game();
  return `
    <p class="modal-sub">选择皮肤后立即生效，下次启动时沿用。</p>
    <div class="skin-list" role="group" aria-label="选择皮肤">
      ${skins.map(({ id, name, description, cover }) => `
        <button class="skin-card" data-skin-choice="${id}" aria-pressed="${id === document.body.dataset.skin}">
          <span class="skin-preview" aria-hidden="true">
            <img src="${cover ? asset(cover) : g ? art(g) : './assets/icon.png'}" alt="">
            <span class="mini-bar"></span><span class="mini-rail"></span>
            <span class="mini-name">${esc(g?.name || '电警喵启动器')}</span>
            <span class="mini-news"></span><span class="mini-play"></span>
          </span>
          <span class="skin-caption"><strong>${name}</strong><small>${description}</small>
            <span class="skin-check">${I.check}</span>
          </span>
        </button>`).join('')}
    </div>
    ${!isClassic() ? `<div class="group"><div class="row"><span>主页背景</span>
      <div class="chips">${['专属背景', '游戏原画'].map((label, i) => {
        const selected = Boolean(state.settings[artworkKey()]) === Boolean(i);
        return `<button class="chip ${selected ? 'active' : ''}" aria-pressed="${selected}" data-background="${i}">${label}</button>`;
      }).join('')}</div>
    </div>${toggle('liveScene', '实时 3D 场景', '', '仅用于专属背景。关闭后使用同一场景的静态画面。')}</div>` : ''}
    <div class="skin-footer"><button class="btn primary" data-action="show-home">查看主页 ${I.chevron}</button></div>`;
}

let savingSkin = false;
async function saveAppearance(patch) {
  if (savingSkin) return;
  savingSkin = true;
  try {
    const saved = await attempt(() => api.updateSettings(patch));
    if (!saved) return;
    state.settings = saved;
    if (patch.skin) applySkin();
    else renderBackdrop();
    if (state.modal?.type === 'settings' && state.modal.tab === '皮肤') {
      renderModal();
      $(patch.skin ? '.skin-card[aria-pressed=true]' : '[data-background][aria-pressed=true]', el.modal)?.focus();
    }
  } finally {
    savingSkin = false;
  }
}

// ---------- 背景 ----------

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let studioScript;
function syncStudio() {
  if (!state.ready) return;
  const active = !isClassic() && !document.body.classList.contains('art-mode') &&
    state.settings.liveScene !== false && !reducedMotion.matches;
  const skin = active ? document.body.dataset.skin : null;
  const paused = document.hidden || state.running.size > 0 || !!state.modal || state.view !== 'home';
  if (window.djmStudio) {
    window.djmStudio.show(skin, paused);
  } else if (skin && !paused && !studioScript) {
    studioScript = document.createElement('script');
    studioScript.src = './studio.js';
    studioScript.onload = syncStudio;
    document.head.append(studioScript);
  }
}
reducedMotion.addEventListener('change', syncStudio);
document.addEventListener('visibilitychange', syncStudio);
new MutationObserver(syncStudio).observe(el.modalLayer, { attributes: true, attributeFilter: ['hidden'] });

let backdropRequest = 0;
async function renderBackdrop() {
  const g = game();
  const useArtwork = Boolean(state.settings[artworkKey()]);
  const toggle = $('#wallpaper');
  toggle.innerHTML = I.picture;
  toggle.title = useArtwork ? `显示 ${document.body.dataset.skin} 专属背景` : '显示游戏原画';
  toggle.setAttribute('aria-label', toggle.title);
  toggle.setAttribute('aria-pressed', String(useArtwork));
  document.documentElement.style.setProperty('--game-accent', g?.color || 'var(--accent)');
  const src = g && (isClassic() || useArtwork) ? art(g) : '';
  if (el.backdrop.dataset.src === src) return;
  el.backdrop.dataset.src = src;
  const request = ++backdropRequest;
  document.body.classList.toggle('art-mode', !!src && !isClassic());
  syncStudio();
  if (!src) {
    el.backdrop.replaceChildren();
    return;
  }

  // 保留当前画面直到新图解码完成。即使连续选择 A → B → A，也只接受最后一次请求。
  const img = new Image();
  img.alt = '';
  img.src = src;
  try {
    await img.decode();
  } catch {
    if (request !== backdropRequest) return;
    el.backdrop.removeAttribute('data-src');
    if (!el.backdrop.firstElementChild) document.body.classList.remove('art-mode');
    syncStudio();
    toast('游戏原画暂不可用');
    return;
  }
  if (request !== backdropRequest) return;

  const previous = [...el.backdrop.children];
  if (isClassic()) {
    el.backdrop.append(img);
    requestAnimationFrame(() => img.classList.add('shown'));
    setTimeout(() => previous.forEach(old => old.remove()), 700);
    return;
  }

  // 旧图保持不透明，只在上层淡入新图，避免两层同时半透明时露出底色。
  img.classList.add('shown');
  el.backdrop.append(img);
  if (previous.length && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const fade = img.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 450, easing: 'ease-in-out' });
    await fade.finished.catch(() => {});
  }
  previous.forEach(old => old.remove());
}

// ---------- 游戏栏 ----------
function renderSidebar() {
  const shown = state.catalog.filter((g) => isY2K() || g.id === state.selected || state.games[g.id]?.installedVersion ||
    ['downloading', 'paused', 'verifying'].includes(state.games[g.id]?.state));
  el.sideGames.innerHTML = shown.map((g) => {
    const s = state.games[g.id] ?? {};
    const badge = ['downloading', 'verifying'].includes(s.state) ? I.download : s.state === 'paused' ? I.pause : s.state === 'update' ? I.refresh : '';
    const active = g.id === state.selected && (isY2K() || state.view === 'home');
    return `<button class="side-game ${active ? 'active' : ''}" aria-pressed="${active}"
      data-select="${g.id}" title="${esc(g.name)}" aria-label="${esc(g.name)}">
      <img src="${thumb(g)}" alt="">${badge ? `<span class="side-badge">${badge}</span>` : ''}</button>`;
  }).join('');
  $('.active', el.sideGames)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  el.pickerButton.innerHTML = I.grid + (!isClassic() ? '全部游戏' : '');
  el.pickerButton.classList.toggle('active', state.view === 'picker');
  el.pickerButton.setAttribute('aria-pressed', String(state.view === 'picker'));
}

function renderLogotype() {
  const g = game();
  if (!g) { el.logotype.innerHTML = ''; return; }
  if (isClassic()) {
    el.logotype.innerHTML = `<strong>${esc(g.name)}</strong>${g.nameEn ? `<span><i></i>${esc(g.nameEn)}</span>` : ''}`;
    return;
  }
  const tagline = g.slogan.filter(Boolean).join('，');
  if (isY2K()) {
    el.logotype.innerHTML = `
      <div class="kicker"><b>TRACK ${trackNumber()}</b>${g.nameEn?.trim() ? `<span>${esc(g.nameEn)}</span>` : ''}</div>
      <h1 title="${esc(g.name)}"><span data-title="${esc(g.name)}">${esc(g.name)}</span></h1>
      ${tagline ? `<p title="${esc(tagline)}">${esc(tagline)}</p>` : ''}`;
    const title = $('h1 span', el.logotype);
    if (title.offsetWidth > 740) title.classList.add('long-title');
    if (title.offsetWidth > 485) title.style.transform = `scaleX(${485 / title.offsetWidth})`;
    return;
  }
  el.logotype.innerHTML = `
    <div class="kicker">${g.genre ? `<b>${esc(g.genre)}</b>` : ''}<span>${esc(g.nameEn)}</span></div>
    <h1 title="${esc(g.name)}">${esc(g.name)}</h1>
    ${tagline ? `<p title="${esc(tagline)}">${esc(tagline)}</p>` : ''}`;
  const title = $('h1', el.logotype);
  if (title.scrollWidth > title.clientWidth) {
    title.style.fontSize = Math.max(27, Math.floor(53 * title.clientWidth / title.scrollWidth)) + 'px';
  }
}

function renderVersion() {
  const g = game();
  if (!g) { $('#game-state').replaceChildren(); return; }
  const s = state.games[g.id] ?? {};
  const online = state.lobby.status.get(g.id)?.online;
  const version = String(s.installedVersion || s.latestVersion || '').replace(/^v/i, '');
  const status = [
    version ? `${s.installedVersion ? '已安装' : '最新版本'} v${esc(version)}` : '',
    online ? `${number.format(online)} 人正在玩` : '',
  ].filter(Boolean).join('　·　');
  const lcdStatus = online
    ? [version && `v${esc(version)}`, `${number.format(online)} 人在玩`].filter(Boolean).join(' · ')
    : status || '—';
  $('#game-state').innerHTML = isY2K() ? `
    <span class="lcd-track">TRK<strong>${trackNumber()}</strong></span>
    <div class="lcd-text" title="${status}"><strong>${esc(g.name)}</strong><span>${lcdStatus}</span></div>
    <span class="spectrum" aria-hidden="true">${'<i></i>'.repeat(10)}</span>` : status;
}

// ---------- 首页 ----------
function renderHome(animate = false) {
  const g = game();
  if (!g) {
    el.home.innerHTML = '<p class="empty glass">暂时没有游戏。正在获取游戏列表，请检查网络连接。</p>';
    scheduleBanner();
    return;
  }
  const tabs = newsTabs(g);
  const tab = tabs.includes(state.newsTab) ? state.newsTab : tabs[0];
  const items = (tab && g.news[tab]) ?? [];
  const slides = g.banners.length ? g.banners : [{ title: '', caption: '' }];
  state.banner %= slides.length;
  const autoplay = slides.length > 1 ? `<button class="${!isClassic() ? 'auto' : 'round-button'}" data-action="autoplay" title="${state.autoplay ? '暂停轮播' : '继续轮播'}" aria-label="${state.autoplay ? '暂停轮播' : '继续轮播'}">${state.autoplay ? I.pause : I.play}</button>` : '';
  el.home.innerHTML = `
    ${!isClassic() ? '' : `<h1 class="slogan"><em>${esc(g.slogan[0])}</em>${g.slogan[1] ? `<span class="comma">，</span>${esc(g.slogan[1])}` : ''}</h1>
      <div class="hot-row"><button class="pill-button" data-action="highlights">版本热点</button>${autoplay}</div>`}
    ${isY2K() ? `<button class="disc-control" data-action="next-game" aria-label="下一张唱片" title="点击换下一张，滚轮切换游戏">
      <span class="disc" aria-hidden="true"><i></i></span>
    </button>` : ''}
    <section class="news glass" aria-label="游戏动态">
      ${isY2K() ? '<div class="news-head" aria-hidden="true"><i></i>DJM<span>★</span>NEWS<b></b></div>' : ''}
      <div class="banner" aria-roledescription="轮播">
        <div class="banner-track" style="transform:translateX(-${state.banner * 100}%)">
          ${slides.map((b, i) => `
            <div class="banner-slide" aria-hidden="${i !== state.banner}">
              <img class="${b.image ? 'own' : ''}" src="${bannerArt(g, b)}" alt="" style="object-position:${esc(b.focus ?? '50% 50%')}">
              ${b.title ? `<div class="banner-copy">${!isClassic() ? '' : `<small>${esc(g.name)}</small>`}<strong>${esc(b.title)}</strong><span title="${esc(b.caption)}">${esc(b.caption)}</span></div>` : ''}
            </div>`).join('')}
        </div>
        <button class="zoom-banner" data-action="gallery" title="查看大图" aria-label="查看大图"></button>
        ${slides.length > 1 ? `
          ${!isClassic() ? autoplay : ''}
          <div class="banner-dots">${slides.map((_, i) => `<button class="${i === state.banner ? 'active' : ''}" data-banner="${i}" aria-label="第 ${i + 1} 张"></button>`).join('')}</div>` : ''}
      </div>
      <div class="news-tabs">
        ${tabs.length ? tabs.map((name) => `<button class="${name === tab ? 'active' : ''}" aria-pressed="${name === tab}" data-news="${name}">${name}</button>`).join('') : '<strong>游戏介绍</strong>'}
        <button class="details" data-action="highlights">版本热点 ${I.chevron}</button>
      </div>
      ${items.length ? `<ul class="news-list">
        ${items.slice(0, !isClassic() ? 3 : 2).map((item) => `<li><button data-action="highlights"><span>${esc(item.title)}</span><time>${esc(item.date)}</time></button></li>`).join('')}
      </ul>` : `<button class="intro" data-action="highlights"><span>${descriptionHtml(g)}</span></button>`}
    </section>`;
  el.home.classList.toggle('entering', animate);
  scheduleBanner();
}

function scheduleBanner() {
  clearInterval(bannerTimer);
  const g = game();
  if (!g || !state.autoplay || g.banners.length < 2 || state.view !== 'home') return;
  bannerTimer = setInterval(() => {
    if (document.hidden || state.modal || el.home.matches(':hover, :focus-within')) return;
    state.banner = (state.banner + 1) % game().banners.length;
    const track = $('.banner-track', el.home);
    if (!track) return;
    track.style.transform = `translateX(-${state.banner * 100}%)`;
    track.querySelectorAll('.banner-slide').forEach((slide, i) => slide.setAttribute('aria-hidden', String(i !== state.banner)));
    el.home.querySelectorAll('.banner-dots button').forEach((dot, i) => dot.classList.toggle('active', i === state.banner));
  }, 5000);
}

function renderQuickLinks() {
  const rooms = state.lobby.status.get(state.selected)?.rooms;
  const name = state.me ? esc(state.me.nickname) : accountLabel();
  if (isClassic()) {
    const links = [
      ['lobby', I.users, '组队大厅'],
      ['account', I.user, name],
      ['folder', I.folder, '游戏目录'],
      ['check-updates', I.refresh, '检查更新'],
    ];
    el.quick.innerHTML = links.map(([action, icon, label]) =>
      `<button class="quick-link" data-action="${action}" aria-label="${label}">${icon}<span class="tip">${label}</span>${action === 'lobby' && rooms ? `<span class="dot">${rooms > 99 ? '99+' : rooms}</span>` : ''}</button>`).join('');
    return;
  }
  const links = [
    ['home', 'pad', '游戏主页'],
    ['lobby', 'people', '组队大厅'],
    ['settings-saves', 'cloud', '云存档'],
  ];
  el.quick.innerHTML = links.map(([action, icon, label]) =>
    `<button class="quick-link ${action === 'home' && state.view === 'home' ? 'current' : ''}" data-action="${action}">
      ${isY2K() ? ({ pad: I.play, people: I.users, cloud: I.cloud })[icon] : `<img src="./assets/${icon}.svg" alt="">`}${label}${action === 'lobby' && rooms ? `<span class="dot">${rooms > 99 ? '99+' : rooms}</span>` : ''}</button>`).join('');
  $('#profile').innerHTML = `<img src="./assets/icon.png" alt=""><span>${name}</span>${I.chevron}`;
  $('#profile').title = state.me ? state.me.nickname : name;
}

// ---------- 开始游戏区域 ----------
function renderAction() {
  const g = game();
  renderVersion();
  if (!g) { el.action.innerHTML = ''; return; }
  const s = state.games[g.id] ?? { state: 'none' };
  const running = state.running.has(g.id);
  const reserved = state.settings.reserved?.includes(g.id);
  const more = `<button type="button" class="more-button" data-action="menu" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false">${I.menu}</button>`;
  let note = '';
  let panel = '';
  let button;

  if (g.status !== 'released') {
    note = `<p class="action-note">${esc(g.releaseNote ?? '敬请期待')}</p>`;
    button = reserved
      ? `<button type="button" class="start-button secondary" data-action="reserve"><span class="glyph">${I.check}</span>已预约</button>`
      : `<button type="button" class="start-button" data-action="reserve"><span class="glyph">${I.calendar}</span>预约游戏</button>`;
  } else if (['downloading', 'verifying', 'paused'].includes(s.state)) {
    const p = s.progress ?? { done: 0, total: 0, speed: 0, phase: 'preparing' };
    const percent = p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
    const label = s.state === 'paused' ? '已暂停' : s.state === 'verifying' ? '正在校验' :
      p.phase === 'checking' ? '正在检查文件' : p.phase === 'finishing' ? '正在完成安装' :
      p.phase === 'preparing' ? '正在准备' : s.installedVersion ? '正在更新' : '正在下载';
    const detail = s.state === 'paused' || p.phase !== 'downloading'
      ? `${bytes(p.done)} / ${bytes(p.total)}`
      : `${bytes(p.speed)}/s · 剩余 ${duration((p.total - p.done) / p.speed)}`;
    panel = `<div class="progress-panel ${s.state === 'paused' ? 'paused' : ''}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.floor(percent)}" aria-label="${label}">
      <div class="progress-top"><strong>${label}<b>${percent.toFixed(1)}%</b></strong><span>${detail}</span></div>
      <div class="progress-bar"><i style="width:${percent}%"></i></div></div>`;
    button = s.state === 'paused'
      ? `<button type="button" class="start-button" data-action="install"><span class="glyph">${I.download}</span>继续下载</button>`
      : `<button type="button" class="start-button secondary" data-action="pause"><span class="glyph">${I.pause}</span>暂停</button>`;
  } else if (s.state === 'update') {
    note = `<p class="action-note">发现新版本 ${esc(s.latestVersion)}（当前 ${esc(s.installedVersion)}）</p>`;
    button = `<button type="button" class="start-button" data-action="install"><span class="glyph">${I.refresh}</span>更新游戏</button>`;
  } else if (s.state === 'installed') {
    button = running
      ? `<button type="button" class="start-button" disabled><span class="glyph">${I.play}</span>游戏运行中</button>`
      : `<button type="button" class="start-button" data-action="launch"><span class="glyph">${I.play}</span>开始游戏</button>`;
  } else {
    button = `<button type="button" class="start-button" data-action="install"><span class="glyph">${I.download}</span>下载游戏</button>`;
  }
  if (!note && g.status === 'released' && !s.installedVersion && !['downloading', 'verifying', 'paused'].includes(s.state)) {
    note = `<p class="action-note"><button type="button" class="note-link" data-action="locate">已有游戏文件？选择文件夹</button></p>`;
  }
  const online = state.lobby.status.get(g.id)?.online;
  if (isClassic() && !note && online) note = `<p class="action-note"><span class="online-dot"></span>${number.format(online)} 人正在玩</p>`;
  if (s.error) note = `<p class="action-note error">${esc(s.error)}</p>`;
  el.action.innerHTML = `${note}${panel}<div class="launch-shell">${button}${more}</div>`;
}

// ---------- 游戏选择 ----------
function renderPicker() {
  const g = game();
  if (!g) { el.picker.innerHTML = '<p class="empty">还没有上架的游戏</p>'; return; }
  const previous = $('.picker-row', el.picker);
  const scroll = previous?.scrollTop ?? 0;
  if (isClassic()) {
    el.picker.innerHTML = `
      <p class="picker-desc">${descriptionHtml(g)}</p>
      <div class="picker-row" aria-label="选择游戏">
        ${state.catalog.map((item) => {
          const s = state.games[item.id] ?? {};
          const tag = item.status !== 'released' ? '<span class="tag">预约</span>'
            : s.installedVersion ? '<span class="tag installed">已安装</span>' : '';
          return `<button class="game-card ${item.id === g.id ? 'selected' : ''}" aria-pressed="${item.id === g.id}" data-pick="${item.id}">
            <span class="cover">${tag}<img src="${thumb(item)}" alt=""><strong>${esc(item.name)}</strong></span>
            <span>${esc(item.name)}</span></button>`;
        }).join('')}
      </div>`;
    $('.picker-row', el.picker).scrollLeft = previous?.scrollLeft ?? 0;
    $('.selected', el.picker)?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    return;
  }
  el.picker.innerHTML = `
    <div class="picker-library">
      <h2>全部游戏 <small>${state.catalog.length}</small></h2>
      <div class="picker-row" aria-label="选择游戏">
        ${state.catalog.map((item, i) => {
          const s = state.games[item.id] ?? {};
          const tag = item.status !== 'released' ? '可预约' : s.state === 'update' ? '可更新' : s.installedVersion ? '已安装' : '';
          return `<button class="game-card" aria-pressed="${item.id === g.id}" data-pick="${item.id}">
            <span class="cover" data-track="${String(i + 1).padStart(2, '0')}"><img src="${art(item)}" alt="">${tag ? `<small>${tag}</small>` : ''}</span>
            <span>${esc(item.name)}</span></button>`;
        }).join('')}
      </div>
    </div>
    <div class="picker-detail">
      <button class="return" data-action="home">${I.arrowLeft} 返回主页</button>
      <img src="${art(g)}" alt="">
      <h2 title="${esc(g.name)}">${esc(g.name)}</h2>
      <p>${esc(g.genre)} ${esc(g.nameEn)}</p>
      <div class="picker-desc">${descriptionHtml(g)}</div>
    </div>`;
  $('.picker-row', el.picker).scrollTop = scroll;
}

function setView(view) {
  state.view = view;
  syncStudio();
  document.body.classList.toggle('picking', view === 'picker');
  el.picker.hidden = view !== 'picker';
  el.home.hidden = view === 'picker';
  renderQuickLinks();
  if (view === 'picker') renderPicker();
  else { renderLogotype(); renderHome(true); }
  renderSidebar();
  if (view === 'picker') scheduleBanner();
}

function changeTrack(step) {
  const count = state.catalog.length;
  if (count < 2) return;
  const index = (state.catalog.indexOf(game()) + step + count) % count;
  select(state.catalog[index].id);
  if (state.view === 'picker') $('.game-card[aria-pressed=true]', el.picker)?.scrollIntoView({ block: 'nearest' });
}

let lastTrackWheel = -Infinity;
el.home.addEventListener('wheel', event => {
  if (!event.target.closest('.disc-control') || event.ctrlKey || !event.deltaY) return;
  if (event.timeStamp - lastTrackWheel > 240) changeTrack(Math.sign(event.deltaY));
  lastTrackWheel = event.timeStamp;
}, { passive: true });

function select(gameId, { view } = {}) {
  if (!game(gameId)) return;
  const changed = gameId !== state.selected;
  state.selected = gameId;
  if (changed) {
    state.banner = 0;
    api.updateSettings({ selectedGame: gameId }).catch(() => {});
  }
  renderBackdrop();
  renderAction();
  if (view) { setView(view); return; }
  renderLogotype();
  renderQuickLinks();
  if (state.view === 'picker') { renderPicker(); renderSidebar(); }
  else { renderHome(changed); renderSidebar(); }
}

function renderAll() {
  renderBackdrop();
  renderLogotype();
  renderSidebar();
  renderQuickLinks();
  renderAction();
  if (state.view === 'picker') renderPicker(); else renderHome();
}

// ---------- 菜单 ----------
function openMenu(anchor) {
  const g = game();
  if (!g) return;
  const s = state.games[g.id] ?? {};
  const busy = ['downloading', 'verifying'].includes(s.state);
  const installed = !!s.installedVersion;
  const released = g.status === 'released';
  const items = [
    ['repair', I.shield, '校验游戏文件', !installed || busy || state.running.has(g.id)],
    ['folder', I.folder, '打开游戏目录', !installed],
    ['locate', I.folder, '使用已有游戏文件…', installed || busy || !released],
    ['check-updates', I.refresh, '检查更新', !released],
    ['lobby', I.users, '组队大厅', false],
    null,
    ['settings-saves', I.cloud, '云存档', false],
    ['settings-download', I.download, '下载设置', false],
    ['uninstall', I.trash, '卸载游戏', !installed || busy || state.running.has(g.id), 'danger'],
  ];
  el.menuLayer.innerHTML = `<div class="menu" role="menu">${items.map((item) => item === null ? '<hr>' :
    `<button type="button" role="menuitem" class="${item[4] ?? ''}" data-action="${item[0]}" ${item[3] ? 'disabled' : ''}>${item[1]}${item[2]}</button>`).join('')}</div>`;
  el.menuLayer.hidden = false;
  const menu = $('.menu', el.menuLayer);
  const rect = anchor.getBoundingClientRect();
  const zoom = parseFloat(document.documentElement.style.zoom) || 1;
  menu.style.right = `${(window.innerWidth - rect.right) / zoom}px`;
  menu.style.bottom = `${(window.innerHeight - rect.top) / zoom + 12}px`;
  anchor.setAttribute('aria-expanded', 'true');
  menu.querySelector('button:not(:disabled)')?.focus();
}

function closeMenu() {
  if (el.menuLayer.hidden) return;
  el.menuLayer.hidden = true;
  el.menuLayer.innerHTML = '';
  $('.more-button')?.setAttribute('aria-expanded', 'false');
}

// ---------- 弹窗 ----------
function openModal(modal) {
  state.modal = modal;
  document.querySelectorAll('.titlebar,.sidebar,.stage').forEach(node => { node.inert = true; });
  renderModal();
  el.modalLayer.hidden = false;
  requestAnimationFrame(() => el.modal.querySelector('[autofocus], .modal-body input, .nav-item.active, button')?.focus());
}

function closeModal() {
  const pending = state.modal?.resolve;
  state.modal = null;
  document.querySelectorAll('.titlebar,.sidebar,.stage').forEach(node => { node.inert = false; });
  pending?.(null);
  el.modalLayer.hidden = true;
  el.modal.innerHTML = '';
  renderUpdate();
}

function renderModal() {
  const m = state.modal;
  if (!m) return;
  const scroll = $('.modal-body', el.modal)?.scrollTop ?? 0;
  const renderers = { settings: settingsModal, lobby: lobbyModal, account: accountModal, room: roomModal, highlights: highlightsModal, confirm: confirmModal, saves: savesModal, gallery: galleryModal };
  const { compact, wide, html } = renderers[m.type](m);
  el.modal.className = `modal${compact ? ' compact' : ''}${wide ? ' wide' : ''}`;
  el.modal.setAttribute('aria-labelledby', 'modal-title');
  el.modal.innerHTML = `<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">${I.close}</button>${html}`;
  const body = $('.modal-body', el.modal);
  if (body && m.keepScroll) body.scrollTop = scroll;
  m.keepScroll = false;
  renderUpdate();
}

const toggle = (key, label, badge = '', hint = '') => `
  <div class="row"><span class="row-label"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span>${badge ? `<span class="badge">${badge}</span>` : ''}</span>
    <label class="switch"><input type="checkbox" data-setting="${key}" ${state.settings[key] ? 'checked' : ''} aria-label="${label}"><span></span></label></div>`;

function settingsModal(m) {
  const tabs = { 通用: I.gear, 皮肤: I.palette, 下载: I.download, 云存档: I.cloud, 通知: I.bell, 网络: I.wifi, 工具: I.shield, 关于: I.info };
  const tab = Object.hasOwn(tabs, m.tab) ? m.tab : '通用';
  let body = '';
  if (tab === '通用') {
    body = `
      <p class="group-label">启动设置</p>
      <div class="group">
        ${toggle('autoStart', '开机自动运行电警喵启动器', '推荐')}
        ${toggle('restoreAfterGame', '退出游戏后自动弹出启动器主界面', '', '启动游戏时启动器会自动隐藏')}
      </div>
      <p class="group-label">关闭设置</p>
      <div class="group"><div class="row row-stack"><span>关闭窗口</span>
        <label class="radio"><input type="radio" name="closeAction" value="tray" ${state.settings.closeAction === 'tray' ? 'checked' : ''}>最小化到系统托盘<span class="badge">推荐</span></label>
        <label class="radio"><input type="radio" name="closeAction" value="quit" ${state.settings.closeAction === 'quit' ? 'checked' : ''}>退出启动器</label>
      </div></div>
      <p class="group-label">游戏更新</p>
      <div class="group">${toggle('silentUpdate', '有新版本时在后台自动更新游戏')}</div>`;
  } else if (tab === '皮肤') {
    body = skinSettings();
  } else if (tab === '下载') {
    body = `
      <p class="group-label">安装位置</p>
      <div class="group"><div class="row row-stack"><span>新游戏的默认安装目录</span>
        <div class="secret-row"><span class="path" title="${esc(state.settings.installRoot)}">${esc(state.settings.installRoot)}</span>
        <button type="button" class="btn" data-action="choose-root">更改</button></div>
      </div></div>
      <p class="group-label">下载限速</p>
      <div class="group"><div class="row row-stack"><span>限制下载速度，避免影响其他网络应用</span>
        <div class="chips">${SPEEDS.map((mb) => {
          const value = mb * 1024 * 1024;
          return `<button type="button" class="chip ${state.settings.speedLimit === value ? 'active' : ''}" data-speed="${value}">${mb ? `${mb} MB/s` : '不限速'}</button>`;
        }).join('')}</div>
      </div></div>`;
  } else if (tab === '云存档') {
    body = cloudSaveSettings();
  } else if (tab === '通知') {
    body = `
      <p class="group-label">系统通知</p>
      <div class="group">
        ${toggle('notifyDownload', '下载、更新完成后通知我', '', '启动器在后台时以系统通知提醒')}
        ${toggle('notifyUpdate', '游戏有新版本时通知我')}
      </div>
      <p class="group-label">玩家上线提醒</p>
      <div class="group">
        ${state.catalog.filter((g) => g.status === 'released').map((g) => `
          <div class="row"><span class="row-label"><span>有玩家开始玩「${esc(g.name)}」时通知我</span></span>
            <label class="switch"><input type="checkbox" data-notify-online="${g.id}" ${state.settings.notifyOnline?.includes(g.id) ? 'checked' : ''} aria-label="有玩家开始玩「${esc(g.name)}」时通知我"><span></span></label></div>`).join('')}
      </div>
      <p class="group-hint">同一个游戏 10 分钟内最多提醒一次，你自己在玩时不提醒。启动器需要在后台运行（通用设置里关闭时选择最小化到托盘）。</p>`;
  } else if (tab === '网络') {
    body = networkSettings();
  } else if (tab === '工具') {
    body = `
      <p class="group-label">游戏</p>
      <div class="group">
        <div class="row"><span>检查所有已安装游戏的更新</span><button type="button" class="btn" data-action="check-updates">检查更新</button></div>
        <div class="row"><span>校验当前游戏「${esc(game()?.name ?? '—')}」的文件完整性</span><button type="button" class="btn" data-action="repair" ${state.games[state.selected]?.installedVersion ? '' : 'disabled'}>校验修复</button></div>
      </div>
      <p class="group-label">启动器</p>
      <div class="group">
        <div class="row"><span>打开启动器数据目录（日志、配置、大厅数据）</span><button type="button" class="btn" data-action="data-folder">打开</button></div>
      </div>`;
  } else {
    body = `
      <div class="about"><img src="./assets/icon.png" alt=""><h3>电警喵启动器</h3><p>版本 ${esc(state.info.version)}</p>
        ${state.update.info ? '' : `<button type="button" class="btn" data-action="check-launcher-update">${I.refresh}检查启动器更新</button>`}</div>
      ${state.update.info ? `<div class="update-inline">${updateHtml()}</div>` : ''}
      <div class="group kv">
        <div class="row"><span>启动器 ID</span><span class="mono">${esc(state.info.appConfig.launcherId)}</span></div>
        <div class="row"><span>渠道</span><span>${esc(state.info.appConfig.channel)}</span></div>
        <div class="row"><span>大厅服务</span><span class="mono">${esc(state.info.server)}</span></div>
        <div class="row"><span>运行平台</span><span>${esc(state.info.platform)}</span></div>
      </div>`;
  }
  return {
    html: `
      <nav class="modal-nav" aria-label="设置分类"><h2 id="modal-title">设置</h2>
        ${Object.entries(tabs).map(([name, icon]) => `<button type="button" class="nav-item ${name === tab ? 'active' : ''}" data-settings-tab="${name}">${icon}${name}</button>`).join('')}</nav>
      <div class="modal-body"><h3 class="modal-title">${tab}</h3>${body}</div>`,
  };
}

// ---------- 网络 ----------
// 启动器自动选择线路（系统代理、PAC、环境变量、直连）并在失败时切换，这里只做一键检测。
function networkSettings() {
  const n = state.netCheck;
  const mark = { ok: '正常', warn: '注意', fail: '失败' };
  let result = '';
  if (n?.running) result = '<p class="group-hint">正在检测，大约需要 10–30 秒…</p>';
  else if (n?.error) result = `<p class="group-hint warn">${esc(n.error)}</p>`;
  else if (n?.result) {
    const r = n.result;
    result = `
      <div class="net-summary ${r.ok ? 'ok' : r.connected ? 'warn' : 'fail'}">${esc(r.summary)}</div>
      ${r.hints.length ? `<ul class="net-hints">${r.hints.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
      <div class="group net-items">${r.items.map((i) => `
        <div class="row"><span class="row-label"><span>${esc(i.name)}<small>${esc(i.detail)}</small></span></span>
          <span class="net-mark ${i.status}">${mark[i.status] ?? ''}</span></div>`).join('')}</div>
      <div class="form-actions" style="justify-content:flex-start;margin-top:14px">
        <button type="button" class="btn" data-action="net-copy">${I.copy}复制报告</button></div>`;
  }
  return `
    <p class="group-label">网络线路</p>
    <div class="group"><div class="row row-stack">
      <span class="row-label"><span>自动选择<small>启动器会自动使用系统代理、自动代理脚本（PAC）或代理环境变量；代理软件没在运行或连不上时改为直连，域名解析异常时改用加密 DNS。无需手动设置。</small></span></span>
    </div></div>
    <p class="group-label">网络检测</p>
    <div class="group"><div class="row"><span>连不上、下载慢或登录失败时，检测一下原因</span>
      <button type="button" class="btn primary" data-action="net-check" ${n?.running ? 'disabled' : ''}>${n?.running ? '检测中…' : n?.result ? '重新检测' : '开始检测'}</button></div></div>
    ${result}
    <p class="group-hint">仍然无法解决时，点「复制报告」发给开发者。</p>`;
}

async function runNetCheck() {
  if (state.netCheck?.running) return;
  state.netCheck = { running: true };
  if (state.modal?.type !== 'settings' || state.modal.tab !== '网络') openModal({ type: 'settings', tab: '网络' });
  else renderModal();
  try {
    state.netCheck = { result: await api.netCheck() };
  } catch (error) {
    state.netCheck = { error: error.message || '检测失败，请重试。' };
  }
  if (state.modal?.type === 'settings' && state.modal.tab === '网络') { state.modal.keepScroll = true; renderModal(); }
}

// ---------- 云存档（进阶功能） ----------
// 存档点名称（游戏上传时给出，如「第 3 关」）。
const saveLabel = (meta) => (meta?.label ? ` · ${esc(meta.label)}` : '');

function saveSummary(item) {
  const { local, cloud } = item;
  if (item.error) return `<small class="error-text">${esc(item.error)}</small>`;
  if (local && cloud && local.fingerprint === cloud.fingerprint) {
    return `<small><span class="online-dot"></span>已同步 · ${beijing(cloud.modifiedAt)}${saveLabel(cloud)}</small>`;
  }
  const cloudText = !state.saves.online ? '暂时无法读取'
    : cloud ? `${beijing(cloud.modifiedAt)}${saveLabel(cloud)}${cloud.device ? ` · ${esc(cloud.device)}` : ''}` : '无备份';
  return `<small>本地　${local ? beijing(local.modifiedAt) : '无存档'}</small><small>云端　${cloudText}</small>`;
}

function saveRow(item) {
  const g = game(item.gameId);
  if (!g) return '';
  const busy = state.saves.busy === item.gameId;
  const running = state.running.has(item.gameId);
  const actions = state.saves.confirmDelete === item.gameId
    ? `<span class="save-confirm">删除云端的所有备份？</span>
       <button type="button" class="btn ghost" data-save-cancel>取消</button>
       <button type="button" class="btn primary" data-save-delete="${g.id}" ${busy ? 'disabled' : ''}>删除</button>`
    : `<button type="button" class="btn ghost" data-save-folder="${g.id}" title="打开存档目录">${I.folder}</button>
       ${item.cloud ? `<button type="button" class="btn ghost danger" data-save-ask-delete="${g.id}" title="删除云端的所有备份">删除云端</button>` : ''}
       <button type="button" class="btn" data-save-upload="${g.id}" ${busy || running || !item.local || !state.me ? 'disabled' : ''}>${I.cloudUp}${busy ? '正在备份' : '立即备份'}</button>`;
  return `<div class="row save-row">
    <img src="${thumb(g)}" alt="">
    <div class="save-info"><strong>${esc(g.name)}</strong>${saveSummary(item)}</div>
    <div class="save-actions">${actions}</div></div>`;
}

function cloudSaveSettings() {
  const s = state.saves;
  const list = s.loading && !s.games.length ? '<div class="row"><span class="muted">正在读取…</span></div>'
    : s.games.map(saveRow).join('') || '<div class="row"><span class="muted">已安装的游戏还没有接入云存档。</span></div>';
  return `
    <p class="group-label">云端备份<span class="badge label-badge">进阶</span></p>
    <div class="group">
      ${toggle('cloudSave', '启用云存档', '', '游戏保存时自动备份到云端；开始游戏前比对，不一致时按时间选择')}
    </div>
    ${state.me ? '' : `<p class="group-hint warn">${state.accountStatus === 'empty' ? '登录电警喵账号后才能使用云存档。' : accountLabel() + '，请在账号页检查连接。'}</p>`}
    <p class="group-label">游戏存档</p>
    <div class="group">${list}</div>
    <p class="group-hint">时间均为北京时间。何时备份由游戏决定（通常在游戏保存时）。每份存档最大 32 MB；同一游戏每分钟最多上传 1 次、每天 60 次，太频繁的保存会合并，稍后上传最新的一份。云端为每个游戏保留最近 3 份备份；用云端存档替换本地前，原本地存档会备份到启动器数据目录（每个游戏保留最近 5 份）。</p>
    <div class="group" style="margin-top:12px">
      <div class="row"><span>被替换前的本地存档备份</span><button type="button" class="btn" data-action="save-backups">打开</button></div>
    </div>`;
}

async function loadSaves() {
  state.saves.loading = true;
  try {
    const overview = await api.cloudSave.overview();
    state.saves.games = overview.games;
    state.saves.online = overview.online;
  } catch (error) {
    toast(error.message);
  }
  state.saves.loading = false;
  if (state.modal?.type === 'settings' && state.modal.tab === '云存档') { state.modal.keepScroll = true; renderModal(); }
}

// 选择窗口：本地与云端各一张卡片，默认选中修改时间较新的一份。
function savesModal(m) {
  const g = game(m.gameId);
  const { local, cloud } = m.result;
  const newer = local && Date.parse(local.modifiedAt) >= Date.parse(cloud.modifiedAt) ? 'local' : 'cloud';
  const choice = m.choice ?? newer;
  const card = (key, icon, title, info, lines) => `
    <button type="button" class="save-option ${choice === key ? 'selected' : ''}" data-save-choice="${key}" aria-pressed="${choice === key}">
      <span class="save-option-head">${icon}<strong>${title}</strong>${newer === key ? '<span class="badge accent">较新</span>' : ''}</span>
      ${info ? `<span class="save-time"><small>最后修改（北京时间）</small>${beijing(info.modifiedAt)}</span>` : '<span class="save-time empty-time"><small>最后修改</small>没有存档</span>'}
      <span class="save-meta">${lines.filter(Boolean).join('<br>')}</span>
    </button>`;
  const note = choice === 'cloud'
    ? '将下载云端存档替换本地存档。替换前，当前的本地存档会备份到启动器数据目录，可在「设置 → 云存档」中打开。'
    : '保留这台电脑上的存档。下次游戏保存时，本地存档会上传并成为新的云端备份（云端仍保留之前的备份）。';
  return {
    compact: true,
    wide: true,
    html: `<div class="modal-body">
      <h3 class="modal-title" id="modal-title">选择存档</h3>
      <p class="modal-sub">「${esc(g.name)}」的本地存档与云端备份不一致，请选择这次使用哪一份。</p>
      <div class="save-options">
        ${card('local', I.folder, '本地存档', local, local ? [`${local.files} 个文件 · ${saveBytes(local.size)}`, '这台电脑'] : ['这台电脑上还没有存档'])}
        ${card('cloud', I.cloud, '云端备份', cloud, [cloud.label ? `存档点：${esc(cloud.label)}` : '', `${cloud.files} 个文件 · ${saveBytes(cloud.size)}`, `上传于 ${beijing(cloud.uploadedAt)}${cloud.device ? ` · 来自 ${esc(cloud.device)}` : ''}`])}
      </div>
      <p class="save-note">${note}</p>
      <div class="form-actions"><button type="button" class="btn ghost" data-action="close-modal">取消</button>
        <button type="button" class="btn primary" data-action="save-confirm" autofocus>${choice === 'cloud' ? '使用云端存档并开始' : '使用本地存档并开始'}</button></div>
    </div>`,
  };
}

function chooseSave(gameId, result) {
  return new Promise((resolve) => openModal({ type: 'saves', gameId, result, resolve }));
}

// 启动前同步存档：返回 false 表示不启动（玩家取消或替换失败）。离线、未接入、关闭时直接启动。
async function syncSavesBeforeLaunch(gameId) {
  if (!state.settings.cloudSave) return true;
  let result;
  try {
    result = await api.cloudSave.check(gameId);
  } catch {
    return true;
  }
  if (result.status === 'offline') toast('暂时无法连接云存档，将使用本地存档');
  if (result.status === 'error') toast(`云存档：${result.message}`);
  if (result.status !== 'conflict') return true;
  const choice = await chooseSave(gameId, result);
  if (!choice) return false;
  try {
    const resolved = await api.cloudSave.resolve(gameId, choice, result.cloud.fingerprint);
    if (choice === 'cloud') toast(resolved.backup ? '已换成云端存档，原本地存档已备份' : '已换成云端存档');
    return true;
  } catch (error) {
    toast(error.message || '无法使用云端存档，请重试。');
    return false;
  }
}

function roomsFor(filter) {
  const ids = filter === 'all' ? state.catalog.map((g) => g.id) : [filter];
  return ids.flatMap((id) => state.lobby.rooms.get(id) ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// 实时房间（游戏服务器上报）可直接加入；招募帖显示发布者的昵称，复制后在游戏中联系。
function roomHtml(room) {
  const g = game(room.gameId);
  if (room.kind === 'live') {
    const detail = [`${room.players}/${room.maxPlayers} 人`, room.status === 'playing' ? '对局中' : '等待中', room.note].filter(Boolean).map(esc).join(' · ');
    return `<article class="room">
      <img src="${thumb(g)}" alt="">
      <div><h3>${esc(room.title)}</h3><p><b>${esc(g.name)}</b> · ${detail}</p></div>
      <div class="room-actions">
        <button type="button" class="btn primary" data-join="${esc(room.roomId)}" data-join-game="${esc(room.gameId)}" ${room.joinable ? '' : 'disabled'}>${room.joinable ? '加入' : '已满或对局中'}</button>
      </div></article>`;
  }
  const mine = state.me?.playerId === room.owner.playerId;
  return `<article class="room">
    <img src="${thumb(g)}" alt="">
    <div><h3>${esc(room.title)}</h3><p><b>${esc(g.name)}</b> · 招募${room.note ? ` · ${esc(room.note)}` : ''}</p></div>
    <div class="room-actions">
      <button type="button" class="btn" data-copy-room="${esc(room.roomId)}" title="复制发布者昵称">${I.copy}${esc(room.owner.nickname)}</button>
      ${mine ? `<button type="button" class="btn ghost danger" data-delete-room="${esc(room.roomId)}">关闭</button>` : ''}
    </div></article>`;
}

function lobbyModal(m) {
  const filter = m.filter ?? 'all';
  const rooms = roomsFor(filter);
  const scope = filter === 'all' ? state.catalog : [game(filter)];
  const online = scope.reduce((sum, g) => sum + (state.lobby.status.get(g.id)?.online ?? 0), 0);
  const empty = state.lobby.error ? '大厅暂时无法读取，请稍后刷新。' : !state.lobby.loaded ? '正在读取…' : '暂时没有房间，来发布第一个招募吧。';
  return {
    html: `
      <nav class="modal-nav" aria-label="按游戏筛选"><h2 id="modal-title">组队大厅</h2>
        <button type="button" class="nav-item ${filter === 'all' ? 'active' : ''}" data-filter="all">${I.users.replace('<svg', '<svg style="width:22px;height:22px"')}全部游戏<small>${roomsFor('all').length}</small></button>
        ${state.catalog.map((g) => `<button type="button" class="nav-item ${filter === g.id ? 'active' : ''}" data-filter="${g.id}"><img src="${thumb(g)}" alt="">${esc(g.name)}<small>${(state.lobby.rooms.get(g.id) ?? []).length}</small></button>`).join('')}
      </nav>
      <div class="modal-body">
        <div class="modal-title-row"><h3 class="modal-title">${filter === 'all' ? '全部房间' : esc(game(filter).name)}</h3>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn ghost" data-action="lobby-refresh">${I.refresh}刷新</button>
            <button type="button" class="btn primary" data-action="new-room">${I.plus}发布招募</button>
          </div></div>
        <p class="modal-sub">游戏里开的房间会出现在这里，点「加入」直接进入游戏。所有游戏都使用你的电警喵昵称。</p>
        <div class="lobby-stats">
          <div class="stat"><small>正在玩</small><strong>${state.lobby.loaded ? `${online ? '<span class="online-dot"></span>' : ''}${number.format(online)}` : '—'}</strong></div>
          <div class="stat"><small>房间与招募</small><strong>${rooms.length}</strong></div>
          <div class="stat"><small>我的昵称</small><strong style="font-size:15px">${state.me ? esc(state.me.nickname) : accountLabel()}</strong></div>
        </div>
        <div class="rooms">${rooms.map(roomHtml).join('') || `<div class="empty">${I.users}${empty}</div>`}</div>
      </div>`,
  };
}

function gameOptions(selected) {
  return state.catalog.map((g) => `<option value="${g.id}" ${g.id === selected ? 'selected' : ''}>${esc(g.name)}</option>`).join('');
}

function accountLabel() {
  return ({ checking: '正在连接', offline: '账号离线', rejected: '验证未通过', locked: '口令读取失败' })[state.accountStatus] ?? '登录 / 注册';
}

async function restoreAccount(firstRun = false, retry = true) {
  state.accountStatus = 'checking';
  renderQuickLinks();
  if (state.modal?.type === 'account') {
    Object.assign(state.modal, { reveal: false, secret: null });
    renderModal();
  }
  try {
    state.me = await api.account.me();
    if (!state.me && firstRun) {
      // 只有首次启动且凭据库确认没有口令时才自动注册。
      state.me = await attempt(() => api.account.create());
    }
    state.accountStatus = state.me ? 'ready' : 'empty';
    if (state.me?.saved === false) state.accountWarning = '口令未能保存到 Windows，请在关闭启动器前备份。';
  } catch (error) {
    state.accountStatus = error.status === 401 ? 'rejected' : error.status == null ? 'locked' : 'offline';
    if (retry && (error.status === 0 || error.status >= 500)) {
      setTimeout(() => {
        if (state.accountStatus === 'offline' && state.modal?.type !== 'account') restoreAccount(false, false);
      }, 3500);
    }
  }
  renderQuickLinks();
  const m = state.modal;
  if (m?.type === 'account' && state.me) afterSignIn();
  else if (m?.type === 'account' || m?.type === 'lobby' || (m?.type === 'settings' && m.tab === '云存档')) renderModal();
  if (state.accountWarning) toast(state.accountWarning);
}

window.addEventListener('online', () => {
  if (state.accountStatus === 'offline' && state.modal?.type !== 'account') restoreAccount();
});

function accountModal(m) {
  if (m.confirmLogout) {
    return { compact: true, html: `<div class="modal-body">
      <h3 class="modal-title" id="modal-title">已备份登录口令？</h3>
      <p class="modal-sub">退出会移除本机的登录口令。仅凭昵称或玩家 ID 无法重新登录。</p>
      <div class="form-actions"><button class="btn primary" data-action="account" autofocus>返回备份</button>
        <button class="btn ghost danger" data-action="confirm-logout">确认退出</button></div></div>` };
  }
  const status = state.accountStatus;
  if (status === 'checking' || status === 'locked') {
    return { compact: true, html: `<div class="modal-body">
      <h3 class="modal-title" id="modal-title">${accountLabel()}</h3>
      ${status === 'checking' ? '<p class="modal-sub">正在检查本机账号…</p>' :
        '<p class="modal-sub">暂时无法读取 Windows 保存的登录口令。</p><button class="btn primary block" data-action="retry-account">重新读取</button>'}</div>` };
  }
  if (!state.me && status === 'empty') {
    return {
      compact: true,
      html: `<div class="modal-body">
        <h3 class="modal-title" id="modal-title">登录电警喵账号</h3>
        <p class="modal-sub">所有游戏共用这个账号的玩家 ID 和昵称。</p>
        <button type="button" class="btn primary block" data-action="create-account">创建新账号</button>
        <p class="divider-text">或使用已有账号的登录口令</p>
        <form class="form" id="login-form">
          <label class="field">登录口令<input name="secret" type="password" autocomplete="current-password" required placeholder="粘贴登录口令"></label>
          <p class="form-error" role="alert" hidden></p>
          <button type="submit" class="btn block">登录</button>
        </form></div>`,
    };
  }
  return {
    compact: true,
    html: `<div class="modal-body">
      <h3 class="modal-title" id="modal-title">${state.me ? '我的账号' : accountLabel()}</h3>
      ${state.accountWarning ? `<p class="group-hint warn">${state.accountWarning}</p>` : ''}
      ${state.me ? `<form class="form" id="nickname-form" style="margin-bottom:22px">
        <label class="field"><span>昵称 <small>所有游戏里都显示这个名字，最多 12 个字</small></span>
          <div class="secret-row"><input name="nickname" class="input" maxlength="12" required value="${esc(state.me.nickname)}">
            <button type="submit" class="btn primary">保存</button></div></label>
        <p class="form-error" role="alert" hidden></p>
      </form>` : `<p class="modal-sub">${status === 'rejected' ? '服务器未接受本机口令。' : '暂时无法获取账号资料。'}本机口令已保留，可先备份再重试。</p>
        <button class="btn primary block" style="margin-bottom:10px" data-action="retry-account">重新连接</button>
        <button class="btn block" style="margin-bottom:18px" data-action="net-check">${I.wifi}检测网络</button>`}
      <div class="group" style="margin-bottom:22px">
        ${state.me ? `<div class="row"><span>玩家 ID</span><span class="mono">${esc(state.me.playerId)}</span></div>` : ''}
        <div class="row row-stack"><span class="row-label"><span>登录口令<small>在其他电脑上输入口令即可登录同一账号，请妥善保管</small></span></span>
          <div class="secret-row"><input id="secret-field" class="input" type="password" readonly value="${m.secret ? esc(m.secret) : '••••••••••••••••'}">
            <button type="button" class="btn" data-action="reveal-secret">${m.reveal ? '隐藏' : '查看'}</button>
            <button type="button" class="btn" data-action="copy-secret">复制</button></div></div>
      </div>
      <div class="form-actions" style="justify-content:flex-start">
        <button type="button" class="btn ghost danger" data-action="logout">退出登录</button>
      </div></div>`,
  };
}

function roomModal(m) {
  const gameId = m.gameId ?? state.selected;
  return {
    compact: true,
    html: `<form class="modal-body form" id="room-form">
      <h3 class="modal-title" id="modal-title" style="margin:0">发布招募</h3>
      <p class="modal-sub" style="margin:-6px 0 4px">其他玩家会看到你的昵称「${esc(state.me.nickname)}」，在游戏里找你组队。</p>
      <label class="field">游戏<select name="gameId">${gameOptions(gameId)}</select></label>
      <label class="field">标题<input name="title" maxlength="40" required placeholder="例如：周末一起开黑" autofocus></label>
      <label class="field"><span>说明 <small>选填</small></span><textarea name="note" maxlength="120" rows="2" placeholder="集合时间或玩法"></textarea></label>
      <p class="form-error" role="alert" hidden></p>
      <div class="form-actions"><button type="button" class="btn ghost" data-action="back-to-lobby">取消</button><button type="submit" class="btn primary">发布</button></div>
    </form>`,
  };
}

function galleryModal({ slides, index }) {
  const slide = slides[index];
  return {
    compact: true,
    html: `<div class="modal-body gallery">
      <h3 class="modal-title" id="modal-title">${esc(slide.title)}</h3>
      <img src="${slide.src}" alt="${esc(slide.title)}">
      <div class="gallery-foot"><p>${esc(slide.caption)}</p>
        ${slides.length > 1 ? `<button class="btn" data-action="previous" aria-label="上一张">${I.arrowLeft}</button>
        ${index + 1} / ${slides.length}
        <button class="btn" data-action="next" aria-label="下一张">${I.chevron}</button>` : ''}
      </div>
    </div>`,
  };
}

function turnPage(step) {
  const m = state.modal;
  m.index = (m.index + step + m.slides.length) % m.slides.length;
  renderModal();
  $('.gallery [data-action="' + (step === 1 ? 'next' : 'previous') + '"]')?.focus();
}

function highlightsModal() {
  const g = game() ?? { name: '', id: '' };
  const s = state.games[g.id] ?? {};
  return {
    compact: true,
    html: `<div class="modal-body">
      <h3 class="modal-title" id="modal-title">${esc(g.name)} · 版本热点</h3>
      <p class="game-story">${descriptionHtml(g)}</p>
      <div class="group" style="margin-bottom:18px">
        <div class="row"><span>最新版本</span><span>${g.status !== 'released' ? '未上线' : s.latestVersion ? esc(s.latestVersion) : '—'}</span></div>
        <div class="row"><span>本地版本</span><span>${s.installedVersion ? esc(s.installedVersion) : '未安装'}</span></div>
      </div>
      ${newsTabs(g).map((tab) => (g.news[tab]?.length ? `<p class="group-label">${tab}</p><div class="group">${g.news[tab].map((item) =>
        `<div class="row"><span>${esc(item.title)}</span><span style="color:var(--text-3)">${esc(item.date)}</span></div>`).join('')}</div>` : '')).join('')}
    </div>`,
  };
}

function confirmModal(m) {
  const g = game(m.gameId);
  return {
    compact: true,
    html: `<div class="modal-body">
      <h3 class="modal-title" id="modal-title">卸载「${esc(g.name)}」？</h3>
      <p class="modal-sub" style="margin:-8px 0 22px">将删除该游戏的程序与资源文件，之后需要重新下载才能游玩。游戏自己生成的存档、设置和录像会保留在原目录。</p>
      <div class="form-actions"><button type="button" class="btn ghost" data-action="close-modal" autofocus>取消</button>
        <button type="button" class="btn primary" data-action="confirm-uninstall">卸载</button></div>
    </div>`,
  };
}

// ---------- 大厅数据 ----------
async function refreshLobby({ quiet = true } = {}) {
  try {
    const [status, ...lists] = await Promise.all([
      api.lobby('GET', '/v1/game-status'),
      ...state.catalog.map((g) => api.lobby('GET', `/v1/games/${encodeURIComponent(g.id)}/rooms`)),
    ]);
    state.lobby.status = new Map(status.map((item) => [item.gameId, item]));
    state.lobby.rooms = new Map(state.catalog.map((g, i) => [g.id, lists[i]]));
    state.lobby.loaded = true;
    state.lobby.error = false;
    if (!quiet) toast('大厅已更新');
  } catch (error) {
    state.lobby.error = true;
    if (!quiet) toast(error.message);
  }
  renderQuickLinks();
  if (state.modal?.type === 'lobby') { state.modal.keepScroll = true; renderModal(); }
}

function findRoom(roomId) {
  for (const rooms of state.lobby.rooms.values()) {
    const room = rooms.find((item) => item.roomId === roomId);
    if (room) return room;
  }
  return null;
}

function requireAccount(next) {
  if (state.me) return true;
  openModal({ type: 'account', after: next });
  toast('登录后即可使用');
  return false;
}

function afterSignIn() {
  state.accountStatus = 'ready';
  if (state.me.saved === false) {
    state.accountWarning = '口令未能保存到 Windows，请在关闭启动器前备份。';
    toast(state.accountWarning);
  }
  const next = state.modal?.after;
  renderQuickLinks();
  if (next === 'room') openModal({ type: 'room', gameId: state.lobby.lastFilter });
  else openModal({ type: 'account' });
}

// ---------- 启动与加入 ----------
// 联机游戏要求客户端与服务器版本一致：启动前先确认没有新版本（离线或超时则直接启动）。
async function launchGame(gameId, join = null) {
  const latest = await Promise.race([api.game.checkUpdates().catch(() => null), new Promise((done) => setTimeout(done, 4000, null))]);
  if (latest) {
    state.games = latest;
    if (latest[gameId]?.state === 'update') {
      renderAll();
      toast('发现新版本，请先更新游戏');
      return false;
    }
  }
  if (!(await syncSavesBeforeLaunch(gameId))) return false;
  const ok = await attempt(() => api.game.launch(gameId, join));
  if (ok) state.running.add(gameId);
  syncStudio();
  return ok;
}

// 加入房间：游戏需已安装；游戏已在运行时复制房间号，由玩家在游戏里输入。
async function joinRoom(gameId, roomId) {
  if (!game(gameId)) return;
  if (state.running.has(gameId)) {
    copy(roomId);
    toast(`游戏正在运行，房间号 ${roomId} 已复制`);
    return;
  }
  if (!state.games[gameId]?.installedVersion) {
    closeModal();
    select(gameId, { view: 'home' });
    toast('请先安装游戏');
    return;
  }
  if (await launchGame(gameId, roomId)) {
    closeModal();
    toast('正在进入房间…');
  }
  renderAction();
}

function openLink(link) {
  if (link.gameId && game(link.gameId)) select(link.gameId, { view: 'home' });
  if (link.join) joinRoom(link.gameId, link.join);
  else if (link.view === 'lobby') actions.lobby();
}

// ---------- 事件 ----------
// ---------- 启动器自更新 ----------
// 游戏下载 / 校验中或运行中时不打扰：只在标题栏显示一个小标记，等用户自己点开。
function launcherBusy() {
  return state.running.size > 0 || Object.values(state.games).some((s) => ['downloading', 'verifying'].includes(s.state));
}

function updateHtml() {
  const u = state.update;
  const info = u.info;
  const busy = launcherBusy();
  let status = '';
  if (u.phase === 'downloading') {
    const percent = u.total ? Math.min(100, Math.floor((u.downloaded / u.total) * 100)) : 0;
    status = `<div class="update-progress">
      <div class="progress-top"><strong>正在下载<b>${u.total ? `${percent}%` : ''}</b></strong></div>
      <div class="progress-bar"><i style="width:${percent}%"></i></div></div>`;
  } else if (u.phase === 'installing') {
    status = '<p class="update-note">正在安装…</p>';
  } else if (u.error) {
    status = `<p class="update-note error">${esc(u.error)}</p>`;
  } else if (busy) {
    status = '<p class="update-note">游戏结束后再更新</p>';
  }
  const working = u.phase === 'downloading' || u.phase === 'installing';
  return `
    <div class="update-head"><span class="update-icon">${I.download}</span>
      <div><strong id="update-title">新版本 ${esc(info.version)}</strong></div></div>
    ${info.notes ? `<div class="update-notes">${esc(info.notes)}</div>` : ''}
    ${status}
    <div class="update-actions">
      <button type="button" class="btn ghost" data-action="update-later" ${working ? 'disabled' : ''}>稍后</button>
      <button type="button" class="btn primary" data-action="update-now" ${working || busy ? 'disabled' : ''}>立即更新</button>
    </div>`;
}

function renderUpdate() {
  const u = state.update;
  // 设置窗口打开时，更新信息显示在「关于」页中，不再叠加浮动提示。
  const showCard = Boolean(u.info && u.open && !state.modal);
  el.updateCard.hidden = !showCard;
  if (showCard) el.updateCard.innerHTML = updateHtml();
  el.updateBadge.hidden = !(u.info && !showCard);
  el.updateBadge.innerHTML = `${I.download}<span>${u.phase === 'downloading' ? '更新中' : '有新版本'}</span>`;
  if (state.modal?.type === 'settings' && state.modal.tab === '关于') {
    const inline = $('.update-inline', el.modal);
    if (inline && u.info) inline.innerHTML = updateHtml();
  }
}

// 启动器更新检查：启动 4 秒后、之后每小时一次；窗口重新获得焦点（含从托盘打开）且距上次超过 10 分钟时也检查。
// 同一个版本只自动弹出一次；发现时正在下载或玩游戏则不弹，等下次检查（空闲时）再弹。
const LAUNCHER_CHECK_EVERY = 60 * 60 * 1000;
const LAUNCHER_CHECK_ON_FOCUS = 10 * 60 * 1000;
let launcherCheckedAt = 0;
function autoCheckLauncher(minGap) {
  if (Date.now() - launcherCheckedAt >= minGap) checkLauncherUpdate();
}

async function checkLauncherUpdate({ manual = false } = {}) {
  const u = state.update;
  if (u.phase === 'downloading' || u.phase === 'installing') return;
  launcherCheckedAt = Date.now();
  if (manual) toast('正在检查启动器更新…');
  let info;
  try {
    info = await api.launcherUpdate.check();
  } catch (error) {
    // 启动时的自动检查失败（离线、服务不可用）保持安静，只在手动检查时提示。
    if (manual) toast(error.status === 0 || !error.message ? '无法检查启动器更新，请稍后重试。' : error.message);
    return;
  }
  if (!info) {
    if (manual) toast('启动器已是最新版本');
    return;
  }
  u.info = info;
  u.phase = 'available';
  u.error = '';
  if (manual || (u.shownVersion !== info.version && !launcherBusy())) {
    u.open = true;
    u.shownVersion = info.version;
  }
  if (state.modal?.type === 'settings' && state.modal.tab === '关于') { state.modal.keepScroll = true; renderModal(); }
  renderUpdate();
}

async function installLauncherUpdate() {
  const u = state.update;
  if (launcherBusy()) { toast('游戏正在下载或运行，完成后再更新启动器'); return; }
  Object.assign(u, { phase: 'downloading', downloaded: 0, total: null, error: '' });
  renderUpdate();
  try {
    // Windows 上安装程序接管后启动器会退出，并在安装完成后自动重新启动。
    await api.launcherUpdate.install();
    u.phase = 'installing';
  } catch (error) {
    Object.assign(u, { phase: 'available', error: error.message || '启动器更新失败，请稍后重试。' });
  }
  renderUpdate();
}

const actions = {
  wallpaper: () => saveAppearance({ [artworkKey()]: !state.settings[artworkKey()] }),
  'previous-game': () => changeTrack(-1),
  'next-game': () => changeTrack(1),
  'show-home': () => { closeModal(); setView('home'); },
  home: () => setView('home'),
  picker: () => setView(state.view === 'picker' ? 'home' : 'picker'),
  settings: () => openModal({ type: 'settings', tab: '通用' }),
  'settings-download': () => openModal({ type: 'settings', tab: '下载' }),
  'settings-saves': () => { openModal({ type: 'settings', tab: '云存档' }); loadSaves(); },
  'net-check': runNetCheck,
  'net-copy': () => { if (state.netCheck?.result) copy(state.netCheck.result.report); },
  'save-backups': () => attempt(() => api.cloudSave.openBackups()),
  'save-confirm': () => {
    const m = state.modal;
    const choice = m.choice ?? (m.result.local && Date.parse(m.result.local.modifiedAt) >= Date.parse(m.result.cloud.modifiedAt) ? 'local' : 'cloud');
    const resolve = m.resolve;
    m.resolve = null;
    closeModal();
    resolve(choice);
  },
  minimize: () => api.window.minimize(),
  'close-window': () => api.window.close(),
  'close-modal': closeModal,
  highlights: () => openModal({ type: 'highlights' }),
  gallery: () => {
    const g = game();
    if (!g) return;
    const slides = g.banners.map(b => ({ title: b.title, caption: b.caption, src: bannerArt(g, b) }));
    if (!slides.length) slides.push({ title: '游戏原画', caption: '', src: art(g) });
    openModal({ type: 'gallery', slides, index: state.banner });
  },
  previous: () => turnPage(-1),
  next: () => turnPage(1),
  autoplay: () => { state.autoplay = !state.autoplay; renderHome(); },
  lobby: () => {
    const filter = game()?.status === 'released' || state.lobby.rooms.get(state.selected)?.length ? state.selected : 'all';
    openModal({ type: 'lobby', filter });
    refreshLobby();
  },
  'lobby-refresh': () => refreshLobby({ quiet: false }),
  'new-room': () => {
    state.lobby.lastFilter = state.modal?.filter && state.modal.filter !== 'all' ? state.modal.filter : state.selected;
    if (requireAccount('room')) openModal({ type: 'room', gameId: state.lobby.lastFilter });
  },
  'back-to-lobby': () => openModal({ type: 'lobby', filter: state.lobby.lastFilter ?? 'all' }),
  account: () => openModal({ type: 'account' }),
  'retry-account': () => restoreAccount(),
  folder: () => attempt(() => api.game.openFolder(state.selected)),
  'data-folder': () => attempt(() => api.openDataFolder()),
  'check-launcher-update': () => checkLauncherUpdate({ manual: true }),
  'launcher-update': () => { state.update.open = true; if (state.modal) closeModal(); else renderUpdate(); },
  'update-later': () => { state.update.open = false; state.update.error = ''; renderUpdate(); },
  'update-now': installLauncherUpdate,
  'check-updates': async () => {
    toast('正在检查更新…');
    const games = await attempt(() => api.game.checkUpdates());
    if (!games) return;
    state.games = games;
    renderAll();
    const updates = Object.values(games).filter((s) => s.state === 'update').length;
    toast(updates ? `${updates} 个游戏有可用更新` : '所有游戏均为最新版本');
  },
  install: () => attempt(() => api.game.install(state.selected)),
  locate: async () => {
    closeMenu();
    const gameId = state.selected;
    const dir = await attempt(() => api.game.locate(gameId));
    if (dir) toast(`正在校验「${game(gameId).name}」的文件：${dir}`);
  },
  pause: () => attempt(() => api.game.pause(state.selected)),
  repair: async () => {
    closeModal();
    if (await attempt(() => api.game.repair(state.selected))) toast('开始校验游戏文件');
  },
  uninstall: () => openModal({ type: 'confirm', gameId: state.selected }),
  'confirm-uninstall': async (button) => {
    button.disabled = true;
    const gameId = state.modal?.gameId ?? state.selected;
    const done = await attempt(() => api.game.uninstall(gameId));
    closeModal();
    if (done) toast(`「${game(gameId).name}」已卸载`);
  },
  launch: async (button) => {
    if (isY2K() && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      $('.disc')?.animate([
        { rotate: '0deg' }, { rotate: '720deg', filter: 'brightness(1.4)', offset: .6 },
        { rotate: '900deg' },
      ], { duration: 1100, easing: 'ease-in-out' });
      $('.launch-shell').animate([
        { boxShadow: '0 0 0 0 #fff' }, { boxShadow: '0 0 0 42px #ff198700' },
      ], { duration: 520, easing: 'ease-out' });
    }
    button.disabled = true;
    await launchGame(state.selected);
    renderAction();
  },
  reserve: async () => {
    const reserved = new Set(state.settings.reserved ?? []);
    const had = reserved.has(state.selected);
    if (had) reserved.delete(state.selected); else reserved.add(state.selected);
    const settings = await attempt(() => api.updateSettings({ reserved: [...reserved] }));
    if (!settings) return;
    state.settings = settings;
    renderAction();
    toast(had ? '已取消预约' : '预约成功，游戏上线后将第一时间通知你');
  },
  menu: (button) => (el.menuLayer.hidden ? openMenu(button) : closeMenu()),
  'choose-root': async () => {
    const settings = await attempt(() => api.chooseInstallRoot());
    if (settings) { state.settings = settings; state.modal.keepScroll = true; renderModal(); }
  },
  'create-account': async (button) => {
    button.disabled = true;
    const me = await attempt(() => api.account.create());
    button.disabled = false;
    if (!me) return;
    state.me = me;
    toast('账号已创建，可在「我的账号」中查看登录口令');
    afterSignIn();
  },
  'reveal-secret': async () => {
    const m = state.modal;
    m.reveal = !m.reveal;
    m.secret = m.reveal ? await attempt(() => api.account.secret()) : null;
    if (state.modal !== m || state.accountStatus === 'checking') return;
    renderModal();
    if (m.reveal) $('#secret-field').type = 'text';
  },
  'copy-secret': async () => {
    const secret = await attempt(() => api.account.secret());
    if (secret) copy(secret);
  },
  logout: () => openModal({ type: 'account', confirmLogout: true }),
  'confirm-logout': async () => {
    if (!await attempt(() => api.account.logout())) return;
    state.me = null;
    state.accountWarning = '';
    state.accountStatus = 'empty';
    renderQuickLinks();
    openModal({ type: 'account' });
    toast('已退出登录');
  },
};

document.addEventListener('click', async (event) => {
  if (event.target === el.menuLayer) { closeMenu(); return; }
  if (event.target === el.modalLayer) { closeModal(); return; }
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  const d = button.dataset;
  if (button.closest('.menu')) closeMenu();

  if (d.action && actions[d.action]) { await actions[d.action](button); return; }
  if (d.select) { select(d.select, { view: 'home' }); return; }
  if (d.pick) {
    if (d.pick === state.selected) setView('home');
    else select(d.pick);
    return;
  }
  if (d.news) { state.newsTab = d.news; renderHome(); $(`[data-news="${d.news}"]`)?.focus(); return; }
  if (d.banner) {
    state.banner = Number(d.banner);
    renderHome();
    return;
  }
  if (d.skinChoice) {
    if (d.skinChoice !== document.body.dataset.skin) await saveAppearance({ skin: d.skinChoice });
    return;
  }
  if (d.background !== undefined) {
    await saveAppearance({ [artworkKey()]: d.background === '1' });
    return;
  }
  if (d.settingsTab) {
    state.modal.tab = d.settingsTab;
    renderModal();
    $(`[data-settings-tab="${d.settingsTab}"]`)?.focus();
    if (d.settingsTab === '云存档') loadSaves();
    return;
  }
  if (d.saveChoice) { state.modal.choice = d.saveChoice; renderModal(); $(`[data-save-choice="${d.saveChoice}"]`)?.focus(); return; }
  if (d.saveFolder) { attempt(() => api.cloudSave.openFolder(d.saveFolder)); return; }
  if (d.saveAskDelete || d.saveCancel !== undefined) {
    state.saves.confirmDelete = d.saveAskDelete ?? null;
    state.modal.keepScroll = true;
    renderModal();
    return;
  }
  if (d.saveDelete || d.saveUpload) {
    const gameId = d.saveDelete ?? d.saveUpload;
    state.saves.busy = gameId;
    state.modal.keepScroll = true;
    renderModal();
    if (d.saveDelete) {
      if (await attempt(() => api.cloudSave.remove(gameId))) toast('云端备份已删除');
      state.saves.confirmDelete = null;
    } else {
      const result = await attempt(() => api.cloudSave.upload(gameId));
      if (result) toast(saveResultText(gameId, result, true));
    }
    state.saves.busy = null;
    await loadSaves();
    return;
  }
  if (d.speed) {
    const settings = await attempt(() => api.updateSettings({ speedLimit: Number(d.speed) }));
    if (settings) { state.settings = settings; state.modal.keepScroll = true; renderModal(); }
    return;
  }
  if (d.filter) { state.modal.filter = d.filter; renderModal(); $(`[data-filter="${d.filter}"]`)?.focus(); return; }
  if (d.copyRoom) { const room = findRoom(d.copyRoom); if (room) copy(room.owner.nickname); return; }
  if (d.join) { await joinRoom(d.joinGame, d.join); return; }
  if (d.deleteRoom) {
    if (await attempt(() => api.lobby('DELETE', `/v1/rooms/${encodeURIComponent(d.deleteRoom)}`)) !== undefined) {
      toast('招募已关闭');
      refreshLobby();
    }
  }
});

el.modal.addEventListener('change', async (event) => {
  const target = event.target;
  if (target.dataset.setting) {
    const settings = await attempt(() => api.updateSettings({ [target.dataset.setting]: target.checked }));
    if (settings) state.settings = settings;
    else target.checked = !target.checked;
    if (target.dataset.setting === 'liveScene') syncStudio();
    return;
  }
  if (target.dataset.notifyOnline) {
    const list = new Set(state.settings.notifyOnline ?? []);
    if (target.checked) list.add(target.dataset.notifyOnline); else list.delete(target.dataset.notifyOnline);
    const settings = await attempt(() => api.updateSettings({ notifyOnline: [...list] }));
    if (settings) state.settings = settings;
    else target.checked = !target.checked;
    return;
  }
  if (target.name === 'closeAction') {
    const settings = await attempt(() => api.updateSettings({ closeAction: target.value }));
    if (settings) state.settings = settings;
    return;
  }
});
el.modal.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const data = Object.fromEntries(new FormData(form));
  const submit = form.querySelector('[type="submit"]');
  const errorBox = form.querySelector('.form-error');
  submit.disabled = true;
  errorBox.hidden = true;
  try {
    if (form.id === 'login-form') {
      state.me = await api.account.login(data.secret);
      toast('登录成功');
      afterSignIn();
    } else if (form.id === 'nickname-form') {
      state.me = await api.lobby('PUT', '/v1/me', { nickname: data.nickname });
      renderQuickLinks();
      renderModal();
      toast('昵称已保存，下次进入游戏时生效');
    } else if (form.id === 'room-form') {
      await api.lobby('POST', `/v1/games/${encodeURIComponent(data.gameId)}/rooms`, { title: data.title, note: data.note });
      state.lobby.lastFilter = data.gameId;
      openModal({ type: 'lobby', filter: data.gameId });
      await refreshLobby();
      toast('招募已发布');
    }
  } catch (error) {
    if (error.status === 401 && form.id !== 'login-form') {
      state.me = null;
      state.accountStatus = 'rejected';
      renderQuickLinks();
      openModal({ type: 'account' });
      toast('验证未通过，本机口令已保留');
      return;
    }
    errorBox.textContent = error.message || '暂时无法完成，请重试。';
    errorBox.hidden = false;
  } finally {
    if (submit.isConnected) submit.disabled = false;
  }
});

document.addEventListener('keydown', (event) => {
  if (isY2K() && !state.modal && el.menuLayer.hidden && !event.altKey && !event.ctrlKey && !event.metaKey &&
      ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    event.preventDefault();
    if (!event.repeat) changeTrack(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (state.modal?.type === 'gallery' && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    turnPage(event.key === 'ArrowRight' ? 1 : -1);
    return;
  }
  if (event.key !== 'Escape') return;
  if (!el.menuLayer.hidden) { closeMenu(); $('.more-button')?.focus(); return; }
  if (state.modal) { closeModal(); return; }
  if (state.view === 'picker') setView('home');
});

// ---------- 主进程事件 ----------
api.onGameState((gameId, gameState) => {
  const before = state.games[gameId]?.state;
  state.games[gameId] = gameState;
  if (gameId === state.selected) renderAction();
  if (before !== gameState.state) {
    renderSidebar();
    if (state.view === 'picker') renderPicker();
    if (gameState.state === 'installed' && ['downloading', 'verifying'].includes(before)) {
      toast(before === 'verifying' ? `「${game(gameId).name}」校验完成` : `「${game(gameId).name}」已就绪`);
    }
    if (state.update.info) renderUpdate();
  }
});
api.onGameRunning((gameId, running) => {
  if (running) state.running.add(gameId); else state.running.delete(gameId);
  syncStudio();
  if (gameId === state.selected) renderAction();
  if (state.update.info) renderUpdate();
});
let outdatedAt = 0;
window.addEventListener('launcher-outdated', () => {
  if (Date.now() - outdatedAt < 60_000) return;
  outdatedAt = Date.now();
  checkLauncherUpdate({ manual: true });
});
api.onGameStatus(({ games }) => {
  state.lobby.status = new Map(games.map((item) => [item.gameId, item]));
  renderQuickLinks();
  renderAction();
  if (state.modal?.type === 'lobby') { state.modal.keepScroll = true; renderModal(); }
});
function saveResultText(gameId, result, manual = false) {
  const name = game(gameId)?.name ?? gameId;
  switch (result.status) {
    case 'uploaded': return `「${name}」存档已备份到云端${result.label ? `（${result.label}）` : ''}`;
    case 'unchanged': return manual ? `「${name}」存档没有变化，云端已是最新` : '';
    // 自动上传超出频率时会在冷却后自动补传，不提示。
    case 'throttled': return manual ? `${result.message ?? '备份太频繁'}，${beijing(result.nextAllowedAt)} 后可以再备份` : '';
    case 'conflict': return `「${name}」的云端存档已被其他电脑更新，本次没有上传；下次开始游戏时可以选择`;
    case 'unsupported': return `「${name}」没有接入云存档`;
    default: return `「${name}」存档未能备份：${result.message ?? '请稍后重试'}`;
  }
}
api.onCloudSave((gameId, result) => {
  const text = saveResultText(gameId, result);
  if (text) toast(text);
  if (state.modal?.type === 'settings' && state.modal.tab === '云存档') loadSaves();
});
api.onLauncherUpdateProgress((downloaded, total) => {
  const u = state.update;
  if (u.phase !== 'downloading') return;
  u.downloaded = downloaded;
  u.total = total ?? null;
  if (total && downloaded >= total) u.phase = 'installing';
  renderUpdate();
});
// 服务端目录更新后重新渲染（新游戏的安装状态一并取回）。界面尚未初始化时，初始化会直接取到新目录。
api.onCatalog(async () => {
  if (!state.ready) return;
  const next = await api.state();
  state.catalog = next.catalog;
  state.games = next.games;
  if (!game(state.selected)) state.selected = state.catalog[0]?.id;
  renderAll();
  refreshLobby();
});

api.onDeepLink(openLink);

// ---------- 缩放：屏幕放不下 1280×720 时整体等比缩小 ----------
function fitToWindow() {
  const scale = Math.min(1, window.innerWidth / 1280, window.innerHeight / 720);
  document.documentElement.style.zoom = scale < 0.999 ? String(scale) : '';
}
window.addEventListener('resize', fitToWindow);
fitToWindow();

// ---------- 初始化 ----------
(async function init() {
  $('#settings-button').innerHTML = I.gear;
  $('#minimize-button').innerHTML = I.minimize;
  $('#close-button').innerHTML = I.close;
  const info = await api.state();
  state.info = info;
  state.catalog = info.catalog;
  state.games = info.games;
  state.settings = info.settings;
  state.settings.liveScene ??= true;
  state.running = new Set(info.running);
  state.selected = game(info.settings.selectedGame) ? info.settings.selectedGame : state.catalog[0]?.id;
  state.ready = true;
  document.body.classList.toggle('mac', info.platform === 'darwin');
  applySkin();
  el.home.classList.add('entering');
  refreshLobby();
  // 启动几秒后在后台检查启动器更新。
  setTimeout(() => checkLauncherUpdate(), 4000);
  setInterval(() => autoCheckLauncher(LAUNCHER_CHECK_EVERY - 60_000), LAUNCHER_CHECK_EVERY);
  window.addEventListener('focus', () => autoCheckLauncher(LAUNCHER_CHECK_ON_FOCUS));
  await restoreAccount(info.firstRun === true && !info.signedIn);
  if (info.pendingLink) openLink(info.pendingLink);
})();
