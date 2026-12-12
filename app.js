'use strict';

/* =========================================================
 * 設定値（環境に合わせて差し替えてください）
 * ======================================================= */
const LIFF_ID = '2013137449-ErctNLWN';
const GAS_API_URL = 'https://script.google.com/macros/s/AKfycbxhAF8ZXugpg4ABJ03yW9s3ZGIQHg7WTZGntUALndITnELtWrYBH2eDa_y-rwrrH-T6/exec';

/* 動作設定 */
const REQUIRE_LOGIN_ON_LOAD = false;   // true: 表示時点でLINEログイン必須 / false: クーポン利用時のみ必須（初期仕様）
const REQUEST_TIMEOUT_MS = 20000;      // API通信タイムアウト
const USED_ELAPSED_WARNING_MIN = 30;   // 使用済み画面で「時間経過」を警告表示するまでの分数

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

const ERROR_MESSAGES = {
  INVALID_REQUEST: 'リクエスト内容に誤りがあります。ページを再読み込みしてください。',
  SHOP_NOT_FOUND: 'この店舗は見つかりませんでした。',
  SHOP_INACTIVE: 'この店舗は現在クーポンを提供していません。',
  COUPON_NOT_FOUND: 'このクーポンは見つかりませんでした。',
  COUPON_UNPUBLISHED: 'このクーポンは現在公開されていません。',
  COUPON_EXPIRED: 'このクーポンは有効期限が切れています。',
  SHOP_COUPON_MISMATCH: '店舗とクーポンの組み合わせが正しくありません。',
  DUPLICATE_USE: 'このクーポンはすでに利用済みです。',
  AUTH_FAILED: 'LINEログインの確認に失敗しました。もう一度ログインしてください。',
  SERVER_ERROR: 'サーバーでエラーが発生しました。時間をおいて再度お試しください。',
  NETWORK_ERROR: '通信に失敗しました。電波状況をご確認のうえ再試行してください。',
};

class ApiError extends Error {
  constructor(code, message) {
    const c = code || 'SERVER_ERROR';
    super(ERROR_MESSAGES[c] || message || ERROR_MESSAGES.SERVER_ERROR);
    this.code = c;
  }
}

/* =========================================================
 * 状態（userIdはメモリ上のみで保持し、localStorage等には保存しない）
 * ======================================================= */
const state = {
  shopId: '',
  liffReady: false,
  userId: null,
  coupons: [],
  used: new Map(),        // couponId -> 利用結果（このページ表示中のみ）
  duplicated: new Set(),  // サーバーで利用済みと判定されたcouponId
  selected: null,
  submitting: false,
  filters: { area: '', genre: '' },
  clockRaf: 0,
  usedAtMs: NaN,
  wakeLock: null,
};

const $ = (id) => document.getElementById(id);
const dom = {};

document.addEventListener('DOMContentLoaded', init);

/* =========================================================
 * 初期化
 * ======================================================= */
async function init() {
  cacheDom();
  buildClockTicks();
  bindEvents();

  if (!GAS_API_URL || GAS_API_URL.includes('YOUR_')) {
    showErrorView('設定エラー', 'GAS WebアプリURLが未設定です。app.js冒頭の設定値を確認してください。', false);
    return;
  }

  showLoading(true, '読み込み中…');
  await initLiff();

  // liff.init後のURL（liff.stateから復元されたURL）からパラメータを読む
  const params = new URLSearchParams(location.search);
  state.shopId = sanitizeId(params.get('shop_id'));
  const pendingUse = sanitizeId(params.get('use'));

  if (REQUIRE_LOGIN_ON_LOAD && state.liffReady && !state.userId) {
    liff.login({ redirectUri: buildAppUrl() });
    return;
  }

  // LIFFのクエリ・利用予約パラメータを除去し、shop_idのみ残す
  try { history.replaceState(null, '', buildAppUrl()); } catch (_) { /* noop */ }

  await loadCoupons();

  // ログインから戻ってきた場合は、選んでいたクーポンの利用確認を再表示
  if (pendingUse && state.userId) {
    const c = state.coupons.find((x) => x.couponId === pendingUse);
    if (c && usageState(c) === 'available') openConfirm(c);
  }
}

function cacheDom() {
  [
    'filterBar', 'areaFilter', 'genreFilter', 'prioritySection', 'priorityList', 'listSection',
    'listTitle', 'couponList', 'emptyMessage', 'errorView', 'errorTitle', 'errorText', 'retryButton',
    'detailModal', 'detailShop', 'detailArea', 'detailGenre', 'detailTitle', 'detailBenefit',
    'detailConditions', 'detailExpires', 'detailInstagram', 'detailUseButton',
    'confirmModal', 'confirmTitle', 'confirmShop', 'confirmBenefit', 'confirmConditions', 'confirmButton',
    'messageModal', 'messageTitle', 'messageText', 'messageActions',
    'usedScreen', 'usedNow', 'usedShop', 'usedCoupon', 'usedBenefit', 'usedAt', 'usedLogId',
    'usedElapsed', 'usedCloseButton', 'hourHand', 'minuteHand', 'secondHand', 'clockTicks',
    'loading', 'loadingText',
  ].forEach((id) => { dom[id] = $(id); });
}

function bindEvents() {
  dom.retryButton.addEventListener('click', loadCoupons);
  dom.areaFilter.addEventListener('change', () => { state.filters.area = dom.areaFilter.value; render(); });
  dom.genreFilter.addEventListener('change', () => { state.filters.genre = dom.genreFilter.value; render(); });

  [dom.detailModal, dom.confirmModal].forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) closeModal(modal);
    });
  });

  dom.detailUseButton.addEventListener('click', () => {
    if (state.selected) openConfirm(state.selected);
  });
  dom.confirmButton.addEventListener('click', confirmUse);

  dom.usedCloseButton.addEventListener('click', hideUsedScreen);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!dom.confirmModal.hidden && !state.submitting) closeModal(dom.confirmModal);
    else if (!dom.detailModal.hidden) closeModal(dom.detailModal);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !dom.usedScreen.hidden) requestWakeLock();
  });
}

/* =========================================================
 * LIFF
 * ======================================================= */
async function initLiff() {
  if (!window.liff || !LIFF_ID || LIFF_ID.includes('YOUR_')) {
    console.warn('LIFFが未設定のため、閲覧のみ可能です。');
    return;
  }
  try {
    await liff.init({ liffId: LIFF_ID });
    state.liffReady = true;
    if (liff.isLoggedIn()) await loadIdentity();
  } catch (err) {
    console.error('LIFF初期化エラー', err);
  }
}

/**
 * 匿名userIdのみ取得する。
 * 優先順：IDトークンのsub → LIFFコンテキスト → getProfile（userId以外は参照・保持しない）
 */
async function loadIdentity() {
  let uid = null;
  try {
    const decoded = liff.getDecodedIDToken();
    if (decoded && decoded.sub) uid = decoded.sub;
  } catch (_) { /* noop */ }
  if (!uid) {
    try {
      const ctx = liff.getContext();
      if (ctx && ctx.userId) uid = ctx.userId;
    } catch (_) { /* noop */ }
  }
  if (!uid) {
    try {
      const profile = await liff.getProfile();
      uid = profile.userId;
    } catch (_) { /* noop */ }
  }
  state.userId = uid || null;
}

function currentIdToken() {
  try { return liff.getIDToken() || ''; } catch (_) { return ''; }
}

function buildAppUrl(useCouponId) {
  const u = new URL(location.origin + location.pathname);
  if (state.shopId) u.searchParams.set('shop_id', state.shopId);
  if (useCouponId) u.searchParams.set('use', useCouponId);
  return u.toString();
}

function startLogin(couponId) {
  if (!state.liffReady) {
    showMessage('ログインできません', 'LINEログインを開始できませんでした。LINEアプリからページを開き直してください。');
    return;
  }
  liff.login({ redirectUri: buildAppUrl(couponId) });
}

function relogin(couponId) {
  if (!state.liffReady) { location.reload(); return; }
  if (liff.isInClient()) {
    // LINE内ブラウザでは再読み込みでトークンが更新される
    location.href = buildAppUrl(couponId);
    return;
  }
  try { liff.logout(); } catch (_) { /* noop */ }
  liff.login({ redirectUri: buildAppUrl(couponId) });
}

/* =========================================================
 * API通信
 * ======================================================= */
async function request(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { ...options, signal: controller.signal, redirect: 'follow', cache: 'no-store' });
  } catch (_) {
    throw new ApiError('NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new ApiError('SERVER_ERROR');
  try {
    return await res.json();
  } catch (_) {
    throw new ApiError('SERVER_ERROR');
  }
}

async function loadCoupons() {
  showLoading(true, 'クーポンを読み込み中…');
  dom.errorView.hidden = true;
  try {
    const url = new URL(GAS_API_URL);
    url.searchParams.set('action', 'getCoupons');
    if (state.shopId) url.searchParams.set('shop_id', state.shopId);
    const res = await request(url.toString(), { method: 'GET' });
    if (!res || !res.success) throw new ApiError(res && res.errorCode, res && res.message);
    state.coupons = Array.isArray(res.data) ? res.data : [];
    buildFilters();
    render();
  } catch (err) {
    console.error(err);
    showErrorView('クーポンを読み込めませんでした', err.message, true);
  } finally {
    showLoading(false);
  }
}

async function useCoupon(c) {
  const payload = {
    action: 'useCoupon',
    shopId: c.shopId,
    couponId: c.couponId,
    userId: state.userId,
    idToken: currentIdToken(),
  };
  const res = await request(GAS_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
  });
  if (!res || !res.success) throw new ApiError(res && res.errorCode, res && res.message);
  return res.data;
}

/* =========================================================
 * 一覧描画
 * ======================================================= */
function buildFilters() {
  const areas = uniq(state.coupons.map((c) => c.area));
  const genres = uniq(state.coupons.map((c) => c.genre));
  fillSelect(dom.areaFilter, areas, state.filters.area);
  fillSelect(dom.genreFilter, genres, state.filters.genre);
  state.filters.area = dom.areaFilter.value;
  state.filters.genre = dom.genreFilter.value;
}

function fillSelect(select, values, current) {
  const existing = [...select.options].map((o) => o.value).filter(Boolean);
  const merged = uniq([...existing, ...values]);
  select.replaceChildren(el('option', { value: '' }, 'すべて'), ...merged.map((v) => el('option', { value: v }, v)));
  select.value = merged.includes(current) ? current : '';
}

function matchFilter(c) {
  const { area, genre } = state.filters;
  return (!area || c.area === area) && (!genre || c.genre === genre);
}

function render() {
  const priority = state.coupons.filter((c) => c.isPriority);
  const others = state.coupons.filter((c) => !c.isPriority && matchFilter(c));
  const filterActive = !!(state.filters.area || state.filters.genre);

  dom.priorityList.replaceChildren(...priority.map((c) => renderCard(c, true)));
  dom.prioritySection.hidden = priority.length === 0;

  dom.couponList.replaceChildren(...others.map((c) => renderCard(c, false)));
  dom.listTitle.textContent = priority.length ? 'その他のクーポン' : 'クーポン一覧';

  if (state.coupons.length === 0) {
    dom.emptyMessage.textContent = '現在公開中のクーポンはありません。';
    dom.emptyMessage.hidden = false;
    dom.listSection.hidden = false;
  } else if (others.length === 0) {
    dom.emptyMessage.textContent = '条件に合うクーポンはありません。';
    dom.emptyMessage.hidden = !filterActive;
    dom.listSection.hidden = !filterActive && priority.length > 0;
  } else {
    dom.emptyMessage.hidden = true;
    dom.listSection.hidden = false;
  }

  dom.filterBar.hidden = state.coupons.length === 0;
  dom.errorView.hidden = true;
}

function renderCard(c, isPriority) {
  const st = usageState(c);
  const insta = safeInstagramUrl(c.instagramUrl);

  let primary;
  if (st === 'used') {
    primary = el('button', { type: 'button', class: 'btn btn--accent', onclick: () => showUsedScreen(state.used.get(c.couponId)) }, '使用済み画面を表示');
  } else if (st === 'duplicate') {
    primary = el('button', { type: 'button', class: 'btn', disabled: true }, '利用済み');
  } else if (st === 'expired') {
    primary = el('button', { type: 'button', class: 'btn', disabled: true }, '期限切れ');
  } else {
    primary = el('button', { type: 'button', class: 'btn btn--primary', onclick: () => openConfirm(c) }, '利用する');
  }

  return el('article', { class: `card${isPriority ? ' card--priority' : ''}${st === 'expired' || st === 'duplicate' ? ' card--inactive' : ''}` },
    isPriority ? el('span', { class: 'badge badge--priority' }, 'この店舗のおすすめクーポン') : null,
    el('div', { class: 'card__meta' },
      c.area ? el('span', { class: 'chip' }, c.area) : null,
      c.genre ? el('span', { class: 'chip chip--genre' }, c.genre) : null,
    ),
    el('p', { class: 'card__shop' }, c.shopName || ''),
    el('h3', { class: 'card__title' }, c.couponTitle || ''),
    el('p', { class: 'card__benefit' }, c.benefit || ''),
    el('p', { class: `card__expiry${st === 'expired' ? ' card__expiry--expired' : ''}` },
      st === 'expired' ? '期限切れ' : `有効期限：${formatExpiry(c.expiresAt)}`),
    insta ? el('a', { class: 'insta-link', href: insta, target: '_blank', rel: 'noopener noreferrer' }, '店舗Instagram') : null,
    el('div', { class: 'card__actions' },
      el('button', { type: 'button', class: 'btn btn--secondary', onclick: () => openDetail(c) }, '詳細を見る'),
      primary,
    ),
  );
}

function usageState(c) {
  if (state.used.has(c.couponId)) return 'used';
  if (state.duplicated.has(c.couponId)) return 'duplicate';
  if (isExpired(c)) return 'expired';
  return 'available';
}

/* =========================================================
 * 詳細・利用確認
 * ======================================================= */
function openDetail(c) {
  state.selected = c;
  dom.detailShop.textContent = c.shopName || '';
  dom.detailArea.textContent = c.area || '';
  dom.detailArea.hidden = !c.area;
  dom.detailGenre.textContent = c.genre || '';
  dom.detailGenre.hidden = !c.genre;
  dom.detailTitle.textContent = c.couponTitle || '';
  dom.detailBenefit.textContent = c.benefit || '—';
  dom.detailConditions.textContent = c.conditions || '特になし';
  dom.detailExpires.textContent = formatExpiry(c.expiresAt);

  const insta = safeInstagramUrl(c.instagramUrl);
  dom.detailInstagram.hidden = !insta;
  if (insta) dom.detailInstagram.href = insta; else dom.detailInstagram.removeAttribute('href');

  const st = usageState(c);
  dom.detailUseButton.disabled = st === 'duplicate' || st === 'expired';
  dom.detailUseButton.textContent = st === 'used' ? '使用済み画面を表示'
    : st === 'duplicate' ? '利用済み'
      : st === 'expired' ? '期限切れ' : 'このクーポンを使う';
  openModal(dom.detailModal);
}

function openConfirm(c) {
  closeModal(dom.detailModal);
  const st = usageState(c);
  if (st === 'used') { showUsedScreen(state.used.get(c.couponId)); return; }
  if (st !== 'available') return;

  state.selected = c;
  dom.confirmTitle.textContent = c.couponTitle || '';
  dom.confirmShop.textContent = c.shopName || '';
  dom.confirmBenefit.textContent = c.benefit || '—';
  dom.confirmConditions.textContent = c.conditions || '特になし';
  dom.confirmButton.textContent = state.userId ? '利用を確定する' : 'LINEでログインして利用する';
  openModal(dom.confirmModal);
}

async function confirmUse() {
  const c = state.selected;
  if (!c || state.submitting) return;

  if (isExpired(c)) {
    closeModal(dom.confirmModal);
    showMessage('ご利用いただけません', ERROR_MESSAGES.COUPON_EXPIRED);
    return;
  }
  if (!state.userId) {
    startLogin(c.couponId);
    return;
  }

  setSubmitting(true);
  try {
    const data = await useCoupon(c);
    const result = { ...data, benefit: c.benefit };
    state.used.set(c.couponId, result);
    closeModal(dom.confirmModal);
    render();
    showUsedScreen(result);
  } catch (err) {
    handleUseError(err, c);
  } finally {
    setSubmitting(false);
  }
}

function handleUseError(err, c) {
  const code = err instanceof ApiError ? err.code : 'SERVER_ERROR';
  const msg = err instanceof ApiError ? err.message : ERROR_MESSAGES.SERVER_ERROR;

  switch (code) {
    case 'DUPLICATE_USE':
      state.duplicated.add(c.couponId);
      closeModal(dom.confirmModal);
      render();
      showMessage('すでに利用済みです', msg);
      break;
    case 'AUTH_FAILED':
      showMessage('再ログインが必要です', msg, [
        { label: 'LINEで再ログイン', primary: true, onClick: () => relogin(c.couponId) },
        { label: '閉じる' },
      ]);
      break;
    case 'NETWORK_ERROR':
    case 'SERVER_ERROR':
      showMessage('通信エラー', msg, [
        { label: '再試行', primary: true, onClick: confirmUse },
        { label: '閉じる' },
      ]);
      break;
    default:
      closeModal(dom.confirmModal);
      showMessage('ご利用いただけません', msg, [
        { label: 'クーポン一覧を更新', primary: true, onClick: loadCoupons },
        { label: '閉じる' },
      ]);
  }
}

function setSubmitting(on) {
  state.submitting = on;
  dom.confirmButton.disabled = on;
  dom.confirmButton.classList.toggle('is-busy', on);
  dom.confirmModal.querySelectorAll('[data-close]').forEach((b) => { if (b.tagName === 'BUTTON') b.disabled = on; });
}

/* =========================================================
 * 使用済み画面・リアルタイム秒針時計
 * ======================================================= */
function showUsedScreen(r) {
  if (!r) return;
  closeModal(dom.detailModal);
  closeModal(dom.confirmModal);

  dom.usedShop.textContent = r.shopName || '';
  dom.usedCoupon.textContent = r.couponTitle || '';
  dom.usedBenefit.textContent = r.benefit || '—';
  dom.usedLogId.textContent = r.logId || '';
  state.usedAtMs = Date.parse(r.usedAt);
  dom.usedAt.textContent = Number.isNaN(state.usedAtMs) ? (r.usedAt || '') : formatJP(jstParts(state.usedAtMs));

  dom.usedScreen.hidden = false;
  dom.usedScreen.scrollTop = 0;
  document.body.classList.add('is-locked');
  startClock();
  requestWakeLock();
}

function hideUsedScreen() {
  dom.usedScreen.hidden = true;
  stopClock();
  releaseWakeLock();
  if (!anyModalOpen()) document.body.classList.remove('is-locked');
}

function buildClockTicks() {
  const NS = 'http://www.w3.org/2000/svg';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 60; i++) {
    const major = i % 5 === 0;
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', '100');
    line.setAttribute('y1', major ? '8' : '9');
    line.setAttribute('x2', '100');
    line.setAttribute('y2', major ? '20' : '15');
    line.setAttribute('class', major ? 'clock__tick clock__tick--major' : 'clock__tick');
    line.setAttribute('transform', `rotate(${i * 6} 100 100)`);
    frag.appendChild(line);
  }
  [[12, 0], [3, 90], [6, 180], [9, 270]].forEach(([n, deg]) => {
    const rad = (deg * Math.PI) / 180;
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', String(100 + 66 * Math.sin(rad)));
    t.setAttribute('y', String(100 - 66 * Math.cos(rad)));
    t.setAttribute('class', 'clock__num');
    t.textContent = String(n);
    frag.appendChild(t);
  });
  dom.clockTicks.appendChild(frag);
}

function startClock() {
  stopClock();
  let lastSec = -1;
  const tick = () => {
    const now = Date.now();
    const p = jstParts(now);
    const sec = p.s + p.ms / 1000;       // 滑らかに回転
    const min = p.mi + sec / 60;
    const hour = (p.h % 12) + min / 60;
    rotate(dom.secondHand, sec * 6);
    rotate(dom.minuteHand, min * 6);
    rotate(dom.hourHand, hour * 30);
    if (p.s !== lastSec) {
      lastSec = p.s;
      dom.usedNow.textContent = formatJP(p);
      updateElapsed(now);
    }
    state.clockRaf = requestAnimationFrame(tick);
  };
  tick();
}

function stopClock() {
  if (state.clockRaf) cancelAnimationFrame(state.clockRaf);
  state.clockRaf = 0;
}

function rotate(node, deg) {
  node.setAttribute('transform', `rotate(${deg.toFixed(2)} 100 100)`);
}

function updateElapsed(now) {
  if (Number.isNaN(state.usedAtMs)) { dom.usedElapsed.textContent = ''; return; }
  const diff = Math.max(0, Math.floor((now - state.usedAtMs) / 1000));
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  const s = diff % 60;
  const label = h > 0 ? `${h}時間${m}分${s}秒` : `${m}分${s}秒`;
  const warn = diff >= USED_ELAPSED_WARNING_MIN * 60;
  dom.usedElapsed.textContent = `利用から ${label} 経過${warn ? '（利用から時間が経過しています）' : ''}`;
  dom.usedElapsed.classList.toggle('used__elapsed--warn', warn);
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    }
  } catch (_) { /* 非対応環境では無視 */ }
}

function releaseWakeLock() {
  try { if (state.wakeLock) state.wakeLock.release(); } catch (_) { /* noop */ }
  state.wakeLock = null;
}

/* =========================================================
 * 共通UI
 * ======================================================= */
function openModal(modal) {
  modal.hidden = false;
  document.body.classList.add('is-locked');
  const first = modal.querySelector('.btn:not(:disabled)');
  if (first) first.focus({ preventScroll: true });
}

function closeModal(modal) {
  if (modal.hidden) return;
  modal.hidden = true;
  if (!anyModalOpen() && dom.usedScreen.hidden) document.body.classList.remove('is-locked');
}

function anyModalOpen() {
  return !dom.detailModal.hidden || !dom.confirmModal.hidden || !dom.messageModal.hidden;
}

function showMessage(title, text, actions = [{ label: '閉じる' }]) {
  dom.messageTitle.textContent = title;
  dom.messageText.textContent = text;
  dom.messageActions.replaceChildren(...actions.map((a) =>
    el('button', {
      type: 'button',
      class: `btn btn--block ${a.primary ? 'btn--primary' : 'btn--ghost'}`,
      onclick: () => {
        closeModal(dom.messageModal);
        if (typeof a.onClick === 'function') a.onClick();
      },
    }, a.label)));
  openModal(dom.messageModal);
}

function showErrorView(title, text, retryable) {
  dom.prioritySection.hidden = true;
  dom.listSection.hidden = true;
  dom.filterBar.hidden = true;
  dom.errorTitle.textContent = title;
  dom.errorText.textContent = text;
  dom.retryButton.hidden = !retryable;
  dom.errorView.hidden = false;
}

function showLoading(on, text) {
  if (text) dom.loadingText.textContent = text;
  dom.loading.hidden = !on;
}

/* =========================================================
 * ユーティリティ
 * ======================================================= */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.entries(props).forEach(([k, v]) => {
    if (v == null || v === false) return;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  });
  children.flat().forEach((c) => {
    if (c != null && c !== false) node.append(c); // 文字列はテキストノードとして追加（XSS対策）
  });
  return node;
}

function sanitizeId(v) {
  const s = (v || '').trim();
  return ID_PATTERN.test(s) ? s : '';
}

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

function safeInstagramUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && /(^|\.)instagram\.com$/.test(u.hostname)) return u.href;
  } catch (_) { /* noop */ }
  return '';
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** 端末のタイムゾーンに依存せず日本時間の各要素を返す */
function jstParts(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: d.getUTCMilliseconds(),
  };
}

function formatJP(p) {
  return `${p.y}年${p.mo}月${p.d}日 ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`;
}

function todayKeyJST() {
  const p = jstParts(Date.now());
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

function isExpired(c) {
  return !!c.expiresAt && c.expiresAt < todayKeyJST();
}

function formatExpiry(key) {
  if (!key) return '期限なし';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  return m ? `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日まで` : key;
}
