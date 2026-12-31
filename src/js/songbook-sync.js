import { compareFields, equal, planSync, validateCatalog } from './songbook-plan.js';
import { loadSongLinks } from './songbook-link-cache.js';
import { syncDialog } from './songbook-report.js';
import {
  getSongbookChannels,
  applySongbookChannels,
  pickOwnChannel,
  songbookBase,
  SONGBOOK_SLUG_RE,
} from './companion-links.js';
import { prepareSongbookThumbnail } from './songbook-thumbnail.js';
import { songbookFetch, songbookErrorMessage } from './songbook-api.js';
import { invoke } from './tauri-bridge.js';
import { showNotification } from './utils.js';
import { resolveMediaUrlFromRecord, pickSongbookPushOriginalUrl } from './youtube-utils.js';

const SYNC_CONCURRENCY = 20;
const DELETED_SONG_KEYS = 'songbook_deleted_keys';

export const CHANNEL_SETUP_REQUIRED = 'CHANNEL_SETUP_REQUIRED';
const CHANNEL_SETUP_TITLE = 'Songbook 채널이 필요합니다';
const CHANNEL_SETUP_MESSAGE = '동기화하려면 Songbook 채널이 필요합니다. 웹사이트에서 채널을 만든 뒤 다시 동기화해 주세요.';
const CHANNEL_SETUP_TOAST = '브라우저에서 채널을 만든 뒤 다시 동기화해 주세요.';

/** Run async work over items with a concurrency cap. */
async function mapPool(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  async function worker() {
    while (true) {
      const i = nextIndex;
      nextIndex += 1;
      if (i >= items.length) break;
      results[i] = await fn(items[i], i);
    }
  }

  const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  const failed = settled.find(r => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return tags.map(String).map((t) => t.trim()).filter(Boolean);
}

/** Songbook marks instrumentals with an "MR" tag; the app uses `isMr`. */
function hasMrTag(tags) {
  return normalizeTags(tags).some((t) => t.toUpperCase() === 'MR');
}

export function pushTags(song) {
  const tags = normalizeTags(song?.tags);
  const isMr = Boolean(song?.isMr || song?.is_mr);
  return isMr && !hasMrTag(tags) ? ['MR', ...tags] : tags;
}

function readDeletedSongKeys() {
  try {
    const raw = JSON.parse(localStorage.getItem(DELETED_SONG_KEYS) || '[]');
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((key) => typeof key === 'string' && key));
  } catch {
    return new Set();
  }
}

function tagsEqual(a, b) {
  const left = normalizeTags(a).slice().sort();
  const right = normalizeTags(b).slice().sort();
  if (left.length !== right.length) return false;
  return left.every((v, i) => v === right[i]);
}

/** 앱 큐레이션 카테고리 (인기/감성 등) */
function mapSongbookCategory(song) {
  const raw = String(
    song?.categories?.[0] || song?.curationCategory || song?.category || '',
  ).trim();
  return raw.slice(0, 40);
}

/** 앱 장르 (K-POP/Ballad 등) */
function mapSongbookGenre(song) {
  const raw = String(song?.genre || '').trim();
  return raw.slice(0, 40) || '미분류';
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

function mapSongbookDifficulty(song) {
  const raw = song?.difficulty;
  const n =
    typeof raw === 'number'
      ? raw
      : raw != null && raw !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 1 || rounded > 5) return null;
  return rounded;
}

function mapSongbookDonationAmount(song) {
  const raw = song?.donationAmount ?? song?.donation_amount;
  const n =
    typeof raw === 'number'
      ? raw
      : raw != null && raw !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 0 || rounded > 100_000_000) return null;
  return rounded;
}

/** YouTube http(s) only — never upload local file paths. */
function pickOriginalUrl(song) {
  return pickSongbookPushOriginalUrl(song);
}

function resolveRemoteMediaUrl(remote) {
  return resolveMediaUrlFromRecord(remote);
}

/**
 * Songbook placeholder(`songbook:song:*`) 재생 시 서버에 저장된 URL을 조회.
 * 로컬 Pull 이후 서버에 URL이 추가된 경우에도 재생 가능하게 한다.
 */
export async function lookupSongbookPlayableUrl(song) {
  const path = String(song?.path || '').trim();
  const match = /^songbook:song:(.+)$/.exec(path);
  if (!match) return null;


  try {
    const { token } = await getAuthOrThrow();
    const channel = await resolveOwnChannel(token);
    const base = songbookBase();
    const listUrl = `${base}/api/c/${encodeURIComponent(channel.slug)}/admin/songs`;
    const res = await songbookFetch(listUrl, { headers: authHeaders(token) });
    if (!res.ok) {

      return null;
    }
    const json = await res.json();
    const songs = Array.isArray(json?.songs) ? json.songs : [];
    const remoteId = match[1];
    const remote = songs.find((entry) => String(entry?.id || '') === remoteId);
    const url = resolveRemoteMediaUrl(remote);

    return url || null;
  } catch {

    return null;
  }
}

function resolveRemoteThumbnail(remoteThumb) {
  const value = String(remoteThumb || '').trim();
  if (!value) return '';
  if (value.startsWith('/api/media/thumbs/')) {
    return `${songbookBase()}${value}`;
  }
  return value;
}

function withoutEmptyOriginalUrl(payload) {
  if (!String(payload?.originalUrl || '').trim()) {
    const next = { ...payload };
    delete next.originalUrl;
    return next;
  }
  return payload;
}

function buildMetaPayload(song) {
  const title = String(song?.title || '').trim();
  const artist = String(song?.artist || '').trim() || 'Unknown';
  const bpmRaw = song?.bpm;
  const bpm =
    typeof bpmRaw === 'number' && Number.isFinite(bpmRaw)
      ? Math.round(bpmRaw)
      : bpmRaw != null && bpmRaw !== '' && Number.isFinite(Number(bpmRaw))
        ? Math.round(Number(bpmRaw))
        : null;
  return {
    title,
    artist,
    category: mapSongbookCategory(song),
    genre: mapSongbookGenre(song),
    tags: pushTags(song),
    songKey: song?.songKey ?? song?.song_key ?? null,
    bpm,
    difficulty: mapSongbookDifficulty(song),
    donationAmount: mapSongbookDonationAmount(song),
    originalUrl: pickOriginalUrl(song),
  };
}

async function buildPostPayload(song) {
  return {
    ...buildMetaPayload(song),
    thumbnail: await prepareSongbookThumbnail(song),
    enabled: true,
  };
}

/**
 * Meta fields for PATCH. Omits originalUrl when this app has no YouTube URL to send,
 * so a web-entered non-YouTube link is left alone.
 * @returns {object|null}
 */
export function buildSongbookMetaPatch(song, existing) {
  const meta = withoutEmptyOriginalUrl(buildMetaPayload(song));
  return needsMetaPatch(existing, meta) ? meta : null;
}

function needsMetaPatch(remote, localPayload) {
  if (
    String(remote.category || '')
      .trim()
      .toLowerCase() !==
    String(localPayload.category || '')
      .trim()
      .toLowerCase()
  ) {
    return true;
  }
  if (
    String(remote.genre || '')
      .trim()
      .toLowerCase() !==
    String(localPayload.genre || '')
      .trim()
      .toLowerCase()
  ) {
    return true;
  }
  if (!tagsEqual(remote.tags, localPayload.tags)) return true;
  const remoteKey = remote.songKey ?? null;
  const localKey = localPayload.songKey ?? null;
  if (String(remoteKey || '') !== String(localKey || '')) return true;
  const remoteBpm = remote.bpm ?? null;
  const localBpm = localPayload.bpm ?? null;
  if (remoteBpm !== localBpm) return true;
  const remoteDiff = remote.difficulty ?? null;
  const localDiff = localPayload.difficulty ?? null;
  if (remoteDiff !== localDiff) return true;
  const remoteDonation = remote.donationAmount ?? null;
  const localDonation = localPayload.donationAmount ?? null;
  if (remoteDonation !== localDonation) return true;
  const localUrl = String(localPayload.originalUrl || '').trim();
  // No local YouTube URL means "leave the remote link", including non-YouTube http(s).
  if (localUrl) {
    const remoteUrl = String(remote.originalUrl || remote.original_url || '').trim();
    if (remoteUrl !== localUrl) return true;
  }
  return false;
}

async function getAuthOrThrow() {
  const raw = await invoke('get_songbook_auth');
  const loggedIn = Boolean(raw?.loggedIn ?? raw?.logged_in);
  const token = raw?.token ?? null;
  if (!loggedIn || !token) {
    throw new Error('Songbook 로그인이 필요합니다.');
  }
  return { token, user: raw?.user ?? null };
}

async function fetchMeChannels(token) {
  const res = await songbookFetch(`${songbookBase()}/api/auth/me`, {
    headers: authHeaders(token),
  });
  if (res.status === 401) {
    throw new Error('AUTH_EXPIRED');
  }
  if (!res.ok) {
    throw new Error(`계정 채널 조회 실패 (${res.status})`);
  }
  const data = await res.json();
  const channels = Array.isArray(data.channels) ? data.channels : [];
  const primary = applySongbookChannels(channels);
  updateSongbookChannelLabel(primary, channels);
  return { user: data.user, channels, own: pickOwnChannel(channels) };
}

function confirmAsync(title, message, options = {}) {
  return new Promise(async (resolve) => {
    const { openConfirmModal } = await import('./ui/modals.js');
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openConfirmModal(title, message, () => finish(true), options);
    const cancelBtn =
      document.getElementById('confirm-cancel') || document.getElementById('confirm-no');
    const closeIcon = document.getElementById('confirm-close-icon');
    const modal = document.getElementById('confirm-modal');
    const wrapCancel = () => finish(false);
    if (cancelBtn) {
      const prev = cancelBtn.onclick;
      cancelBtn.onclick = () => {
        if (typeof prev === 'function') prev();
        wrapCancel();
      };
    }
    if (closeIcon) {
      const prev = closeIcon.onclick;
      closeIcon.onclick = () => {
        if (typeof prev === 'function') prev();
        wrapCancel();
      };
    }
    if (modal) {
      const prev = modal.onclick;
      modal.onclick = (e) => {
        if (typeof prev === 'function') prev(e);
        if (e.target === modal) wrapCancel();
      };
    }
  });
}

function channelSetupRequired() {
  const err = new Error(CHANNEL_SETUP_REQUIRED);
  err.code = CHANNEL_SETUP_REQUIRED;
  return err;
}

function isChannelSetupRequired(err) {
  return err?.code === CHANNEL_SETUP_REQUIRED || err?.message === CHANNEL_SETUP_REQUIRED;
}

async function openExternalUrl(url) {
  if (window.__TAURI__?.core?.invoke) {
    try {
      await window.__TAURI__.core.invoke('plugin:opener|open_url', { url });
      return;
    } catch (err) {
      console.warn('[SongbookSync] opener failed, fallback', err);
    }
    try {
      await invoke('open_app_update_page', { url });
      return;
    } catch (err) {
      console.warn('[SongbookSync] open_app_update_page failed', err);
    }
  }
  const opened = window.open(url, '_blank', 'noopener');
  if (!opened) throw new Error('팝업이 차단되었습니다.');
}

/** 채널이 없을 때 Songbook 내 계정 페이지를 열어 채널 생성을 안내한다. */
export async function promptOpenSongbookChannelSetup() {
  const ok = await confirmAsync(CHANNEL_SETUP_TITLE, CHANNEL_SETUP_MESSAGE, {
    confirmLabel: 'Songbook 열기',
  });
  if (!ok) return false;
  try {
    await openExternalUrl(`${songbookBase()}/me`);
  } catch (err) {
    console.error('[SongbookSync] open account failed', err);
    showNotification('Songbook 페이지를 열지 못했습니다.', 'error');
    return false;
  }
  showNotification(CHANNEL_SETUP_TOAST, 'info');
  return true;
}

async function resolveOwnChannel(token) {
  const { own } = await fetchMeChannels(token);
  if (own?.slug && own.slug !== 'demo') {
    if (!SONGBOOK_SLUG_RE.test(own.slug)) {
      throw new Error('채널 slug 형식이 올바르지 않습니다.');
    }
    return own;
  }
  throw channelSetupRequired();
}

export function applyRemoteMetaToLocal(local, remote) {
  const next = { ...local };
  next.title = String(remote.title || local.title || '').trim() || local.title;
  next.artist = String(remote.artist || local.artist || '').trim() || local.artist;
  next.songKey = remote.songKey ?? remote.song_key ?? local.songKey ?? null;
  next.bpm = remote.bpm ?? local.bpm ?? null;
  next.difficulty = remote.difficulty ?? local.difficulty ?? null;
  next.tags = normalizeTags(remote.tags?.length ? remote.tags : local.tags);
  // Only promote: older pushes never sent the MR tag, so its absence must not clear a local flag.
  if (hasMrTag(remote.tags)) {
    next.isMr = true;
    next.is_mr = true;
  }
  const category = String(remote.category || '').trim();
  if (category) {
    next.categories = [category];
    next.curationCategory = category;
  }
  const genre = String(remote.genre || '').trim();
  if (genre) next.genre = genre;
  const thumb = resolveRemoteThumbnail(remote.thumbnail);
  if (thumb) next.thumbnail = thumb;
  const url = resolveRemoteMediaUrl(remote);
  if (url) {
    next.originalUrl = url;
    next.original_url = url;
    const localPath = String(local.path || '').trim();
    const localIsHttp = /^https?:\/\//i.test(localPath);
    const shouldBindYoutube =
      !localPath
      || localPath.startsWith('songbook:')
      || localPath.startsWith('meloming:')
      || (!localIsHttp && String(local.source || '').toLowerCase() === 'youtube')
      || (!localIsHttp && !/\.(mp3|wav|flac|m4a|aac|ogg|wma|opus)$/i.test(localPath));
    if (shouldBindYoutube) {
      next.path = url;
      next.source = 'youtube';
    }
  }
  return next;
}

function buildImportedSong(remote) {
  const title = String(remote.title || '').trim();
  const artist = String(remote.artist || '').trim() || 'Unknown';
  const url = resolveRemoteMediaUrl(remote);
  const hasUrl = Boolean(url);
  const remoteId = String(remote.id || '').trim() || `unknown-${Date.now()}`;
  const category = String(remote.category || '').trim();
  const now = Math.floor(Date.now() / 1000);
  return {
    id: null,
    title,
    artist,
    path: hasUrl ? url : `songbook:song:${remoteId}`,
    source: hasUrl ? 'youtube' : 'songbook',
    thumbnail: resolveRemoteThumbnail(remote.thumbnail),
    duration: '0:00',
    pitch: 0,
    tempo: 1,
    volume: 100,
    tags: normalizeTags(remote.tags),
    genre: String(remote.genre || '').trim() || null,
    categories: category ? [category] : null,
    curationCategory: category || null,
    playCount: 0,
    dateAdded: now,
    isMr: hasMrTag(remote.tags),
    is_mr: hasMrTag(remote.tags),
    songKey: remote.songKey ?? remote.song_key ?? null,
    bpm: remote.bpm ?? null,
    difficulty: remote.difficulty ?? null,
    originalUrl: hasUrl ? url : null,
    original_url: hasUrl ? url : null,
  };
}

/** Push is the slow network half; pull and save share the rest so the bar only moves forward. */
const PUSH_PROGRESS_WEIGHT = 85;

/**
 * @param {{ phase?: string, index?: number, total?: number }} progress
 */
export function formatSongbookSyncProgress(progress) {
  const rawPhase = progress?.phase;
  const phase = rawPhase === 'pull' || rawPhase === 'save' || rawPhase === 'prepare'
    ? rawPhase
    : 'push';
  const total = Math.max(0, Number(progress?.total) || 0);
  const index = Math.min(total, Math.max(0, Number(progress?.index) || 0));
  const stageRatio = total > 0 ? index / total : (phase === 'prepare' ? 0 : 1);

  let overall = 0;
  if (phase === 'push') overall = stageRatio * PUSH_PROGRESS_WEIGHT;
  else if (phase === 'pull') overall = PUSH_PROGRESS_WEIGHT + stageRatio * (100 - PUSH_PROGRESS_WEIGHT);
  else if (phase === 'save') overall = 100;

  const pct = Math.round(overall);
  const indeterminate = phase === 'prepare';
  const phaseLabel = {
    prepare: '목록 확인 중',
    push: '동기화 중',
    pull: '가져오는 중',
    save: '저장 중',
  }[phase];
  const detail = phase === 'prepare' || phase === 'save' || total === 0
    ? phaseLabel
    : `${phaseLabel} ${index}/${total}`;

  return {
    phase,
    index,
    total,
    pct,
    indeterminate,
    phaseLabel,
    detail,
    buttonLabel: indeterminate ? '확인 중' : `${pct}%`,
  };
}

const SYNC_BUTTON_LABEL = '동기화';
let syncProgressFrame = 0;
let pendingSyncProgress = undefined;

export function paintSyncProgress(progress) {
  if (typeof document === 'undefined') return;
  const view = progress ? formatSongbookSyncProgress(progress) : null;
  document.querySelectorAll('[data-songbook-sync]').forEach((btn) => {
    const label = btn.querySelector('.songbook-sync-label');
    if (label) label.textContent = view ? view.buttonLabel : SYNC_BUTTON_LABEL;
    if (!btn.dataset.syncTitle) btn.dataset.syncTitle = btn.getAttribute('title') || '';
    if (view) {
      btn.title = view.detail;
      btn.setAttribute('aria-valuemin', '0');
      btn.setAttribute('aria-valuemax', '100');
      btn.setAttribute('aria-valuenow', String(view.pct));
      btn.setAttribute('aria-valuetext', view.detail);
    } else {
      btn.title = btn.dataset.syncTitle;
      btn.removeAttribute('aria-valuemin');
      btn.removeAttribute('aria-valuemax');
      btn.removeAttribute('aria-valuenow');
      btn.removeAttribute('aria-valuetext');
    }
    const meter = btn.querySelector('.songbook-sync-meter');
    const bar = btn.querySelector('.songbook-sync-meter-bar');
    if (meter) meter.hidden = !view;
    if (bar) {
      bar.style.width = view && !view.indeterminate ? `${view.pct}%` : '';
      bar.classList.toggle('is-indeterminate', Boolean(view?.indeterminate));
    }
  });

  const panel = document.getElementById('songbook-sync-progress');
  if (!panel) return;
  panel.hidden = !view;
  if (!view) return;
  const labelEl = document.getElementById('songbook-sync-progress-label');
  const pctEl = document.getElementById('songbook-sync-progress-pct');
  const barEl = document.getElementById('songbook-sync-progress-bar');
  const track = panel.querySelector('.songbook-sync-progress-track');
  if (labelEl) labelEl.textContent = view.detail;
  if (pctEl) pctEl.textContent = view.indeterminate ? '' : `${view.pct}%`;
  if (barEl) {
    barEl.style.width = view.indeterminate ? '' : `${view.pct}%`;
    barEl.classList.toggle('is-indeterminate', view.indeterminate);
  }
  if (track) {
    track.setAttribute('aria-valuenow', String(view.pct));
    track.setAttribute('aria-valuetext', view.detail);
  }
}

function setSyncProgress(progress) {
  if (!progress) {
    if (syncProgressFrame) cancelAnimationFrame(syncProgressFrame);
    syncProgressFrame = 0;
    pendingSyncProgress = undefined;
    paintSyncProgress(null);
    return;
  }
  pendingSyncProgress = progress;
  if (syncProgressFrame) return;
  syncProgressFrame = requestAnimationFrame(() => {
    syncProgressFrame = 0;
    if (pendingSyncProgress) paintSyncProgress(pendingSyncProgress);
  });
}

function setSyncBusy(busy) {
  document.querySelectorAll('[data-songbook-sync], [data-songbook-create-channel]').forEach((el) => {
    el.disabled = busy;
  });
  document.querySelectorAll('[data-songbook-sync]').forEach((el) => {
    el.classList.toggle('is-syncing', busy);
    el.setAttribute('aria-busy', busy ? 'true' : 'false');
  });
}

function renderSyncReport(channelId, lines) {
  const panel = document.getElementById('songbook-sync-report');
  if (!panel) return;
  const output = panel.querySelector('div');
  const key = 'songbook_last_sync:' + channelId;
  let value = '';
  if (channelId && lines) {
    value = [new Date().toLocaleString('ko-KR'), ...lines].join('\n');
    try { localStorage.setItem(key, value); } catch { /* Storage quota must not interrupt sync. */ }
  } else if (channelId) {
    try { value = localStorage.getItem(key) || ''; } catch { /* Storage unavailable. */ }
  }
  output.textContent = value;
  panel.hidden = !value;
}

export function setSongbookSyncVisible(visible) {
  renderSyncReport(visible && pickOwnChannel(getSongbookChannels())?.id);
  document.querySelectorAll('[data-songbook-sync-visible]').forEach((el) => {
    el.hidden = !visible;
  });
  refreshChannelActionVisibility();
}

export function updateSongbookChannelLabel(channel, channels) {
  const el = document.getElementById('songbook-channel-label');
  const list = Array.isArray(channels) ? channels : null;
  const own = list ? pickOwnChannel(list) : pickOwnChannel(
    (() => {
      try {
        return JSON.parse(localStorage.getItem('songbook_channels') || '[]');
      } catch {
        return [];
      }
    })(),
  );

  if (el) {
    if (own?.slug) {
      el.textContent = `${own.name || own.slug} · /c/${own.slug}`;
    } else if (channel?.slug === 'demo' || !own) {
      el.textContent = '연결된 채널이 없습니다. 채널을 만들어 주세요.';
    } else if (channel?.slug) {
      el.textContent = `${channel.name || channel.slug} · /c/${channel.slug}`;
    } else {
      el.textContent = '로그인하면 연결된 채널이 표시됩니다.';
    }
  }
  renderSyncReport(own?.id);
  refreshChannelActionVisibility(own);
}

function refreshChannelActionVisibility(ownOverride) {
  const own =
    ownOverride !== undefined
      ? ownOverride
      : pickOwnChannel(
          (() => {
            try {
              return JSON.parse(localStorage.getItem('songbook_channels') || '[]');
            } catch {
              return [];
            }
          })(),
        );
  const loggedIn = document.getElementById('songbook-login-btn')?.dataset?.loggedIn === '1';
  document.querySelectorAll('[data-songbook-create-channel]').forEach((el) => {
    el.hidden = !(loggedIn && !own?.slug);
  });
  document.querySelectorAll('[data-songbook-sync]').forEach((el) => {
    if (el.hasAttribute('data-songbook-sync-visible')) {
      el.hidden = !loggedIn;
    }
  });
}

async function handleAuthExpired() {
  try {
    await invoke('clear_songbook_auth');
  } catch {
    /* ignore */
  }
  setSongbookSyncVisible(false);
  updateSongbookChannelLabel(null);
  showNotification('세션이 만료되었습니다. 다시 로그인해 주세요.', 'error');
}

async function reloadLibraryAfterPull() {
  const { loadLibrary } = await import('./audio.js');
  const { state } = await import('./state.js');
  const { renderLibrary } = await import('./ui/library.js');
  const { refreshFilterDropdowns } = await import('./ui/core.js');
  state.songLibrary = (await loadLibrary()) || [];
  await refreshFilterDropdowns();
  renderLibrary();
}

async function handleSyncError(err, stage) {
  if (isChannelSetupRequired(err)) {
    await promptOpenSongbookChannelSetup();
    return;
  }
  if (['REQUEST','NETWORK'].includes(err?.message)) {
    showNotification('노래책에 연결하지 못했습니다. 연결 상태를 확인한 뒤 다시 동기화해 주세요.', 'error');
    return;
  }
  if (err?.message === 'CHANNEL_CHANGED') {
    showNotification('계정 또는 채널이 변경되어 동기화를 중단했습니다.', 'warning');
    return;
  }
  if (err?.message === 'AUTH_EXPIRED') {
    await handleAuthExpired();
    return;
  }
  console.error('[SongbookSync]', stage, err);
  const fallback = stage === 'pull'
    ? 'Songbook 가져오기에 실패했습니다.'
    : 'Songbook 동기화에 실패했습니다.';
  showNotification(songbookErrorMessage(err, fallback), 'error');
}

let syncing = false;
const fieldNames = {
  title: '제목', artist: '가수', genre: '장르', category: '카테고리', tags: '태그',
  songKey: '키', bpm: 'BPM', difficulty: '난이도', donationAmount: '신청 가격',
  originalUrl: '원본 링크', thumbnail: '썸네일',
};

function localFields(song) {
  const meta = buildMetaPayload(song);
  meta.originalUrl ||= null;
  return { ...meta, tags: meta.tags.slice().sort(), thumbnail: song.thumbnail || '' };
}

function remoteFields(song) {
  return Object.fromEntries(Object.keys(fieldNames).map(k => [k, k === 'tags' ? normalizeTags(song.tags).sort()
    : k === 'thumbnail' ? resolveRemoteThumbnail(song.thumbnail) : song[k] ?? null]));
}

function applyFields(song, changes, usedPaths) {
  const next = { ...song };
  for (const [k, value] of Object.entries(changes)) {
    if (k === 'category') {
      next.categories = [...new Set([value, ...(song.categories || []).slice(1)].filter(Boolean))];
      next.curationCategory = value || null;
    } else if (k === 'originalUrl') {
      next.originalUrl = value;
      if (value && song.path.startsWith('songbook:')) {
        const url = resolveRemoteMediaUrl({originalUrl:value});
        if (url && !usedPaths.has(url)) {
          usedPaths.add(url);
          next.path = url;
          next.source = 'youtube';
        }
      }
    } else next[k] = value;
  }
  if (hasMrTag(next.tags)) next.isMr = true;
  return next;
}

async function requestJson(url, headers, method = 'GET', data, guard) {
  for (let attempt = 0; ; attempt++) {
    if (guard) await guard();
    let response;
    try {
      response = await songbookFetch(url, { headers, method, body: data && JSON.stringify(data) });
    } catch {
      if (attempt >= 3) throw new Error('NETWORK');
    }
    if (response?.ok) return response.json();
    if (response?.status === 401) throw new Error('AUTH_EXPIRED');
    if (response?.status === 409) throw new Error('CONFLICT');
    if (attempt >= 3 || (response && response.status < 500 && response.status !== 429)) throw new Error('REQUEST');
    await new Promise(resolve => setTimeout(resolve, response?.status === 429 ? 61000 : 500 * 2 ** attempt));
  }
}

// Queue nearby writes together without exceeding the desktop IPC body limit.
function batchWriter(url, headers, channelId, guard) {
  let queue = [], timer;
  async function flush() {
    const batch = queue;
    queue = [];
    timer = null;
    try {
      const result = await requestJson(url + '/sync', headers, 'PUT', {
        syncVersion:2, channelId, songs:batch.map(job => job.payload),
      }, guard);
      if (result.syncVersion !== 2 || result.results?.length !== batch.length) throw new Error('REQUEST');
      for (const [index, job] of batch.entries()) {
        const item = result.results[index];
        if (item?.status === 409 || item?.status === 404) job.reject(new Error('CONFLICT'));
        else if (item?.status === 503 && job.attempt < 3) {
          setTimeout(() => enqueue({ ...job, attempt:job.attempt + 1 }), 500 * 2 ** job.attempt);
        } else if (item?.status !== 200 && item?.status !== 201) job.reject(new Error('REQUEST'));
        else job.resolve(item);
      }
    } catch (e) {
      batch.forEach(job => job.reject(e));
    }
  }
  function enqueue(job) {
    if (queue.length && (queue.length >= 20 || queue.reduce((sum,j) => sum+j.size, job.size) > 480000)) {
      clearTimeout(timer);
      void flush();
    }
    queue.push(job);
    timer ??= setTimeout(flush, 35);
  }
  return payload => new Promise((resolve,reject) => enqueue({
    payload, resolve, reject, attempt:0, size:new TextEncoder().encode(JSON.stringify(payload)).length,
  }));
}

async function syncChannel(only = null) {
  const { token } = await getAuthOrThrow();
  const channel = await resolveOwnChannel(token);
  const channelId = channel.id;
  if (!channelId) throw new Error('채널 ID가 없어 동기화를 중단했습니다.');
  if (only && only.channelId !== channelId) throw new Error('CHANNEL_CHANGED');
  const headers = authHeaders(token);
  const url = songbookBase() + '/api/c/' + encodeURIComponent(channel.slug) + '/admin/songs';
  const [catalog, local, links] = await Promise.all([
    requestJson(url, headers), invoke('get_songs'), invoke('songbook_links', { channelId }),
  ]);
  const remote = validateCatalog(catalog, channelId);
  const taskId = t => t.song?.localUuid || t.link?.localUuid || t.web.id;
  const tasks = planSync(local, remote, links, readDeletedSongKeys()).filter(t => !only || only.ids.has(taskId(t)));
  const counts = { created:0, imported:0, changed:0, hidden:0, skipped:0 };
  const errors = [], conflicts = [], retry = new Set();
  const hides = tasks.filter(t => t.kind === 'hide').length;
  const allowHide = !hides || (hides < 10 && hides < remote.filter(s => s.enabled).length * 0.2)
    || await syncDialog('웹 곡 숨김 확인', [channel.name + ' · 앱에서 삭제한 ' + hides + '곡을 웹에서도 숨길까요?'],
      [['yes','숨기기'],['','다음에']]);
  const first = tasks.some(t => t.kind === 'create' && !t.link) &&
    (!links.length || localStorage.getItem('songbook_upload_consent:' + channelId) !== 'yes');
  const allowCreate = !first || await syncDialog('노래책 연결', [
    '채널 /' + channel.slug + '에 앱의 미연결 곡 ' + tasks.filter(t => t.kind === 'create').length + '곡을 공개 등록할까요?',
  ], [['yes','등록'],['','보류']]);
  if (first && allowCreate) localStorage.setItem('songbook_upload_consent:' + channelId, 'yes');
  const issues = [];
  const usedPaths = new Set(local.map(s => s.path));
  const localIds = new Set(local.map(s => s.localUuid));
  const taken = new Set(links.filter(l => localIds.has(l.localUuid)).map(l => l.remoteSongId));
  let done = 0, stopped = false;

  async function guard() {
    if (stopped || (await invoke('get_songbook_auth'))?.token !== token ||
        pickOwnChannel(getSongbookChannels())?.id !== channelId) {
      stopped = true;
      throw new Error('CHANNEL_CHANGED');
    }
  }

  const write = batchWriter(url, headers, channelId, guard);

  async function process(task, choice = '') {
    const { song, link, kind } = task;
    let web = task.web;
    const localUuid = song?.localUuid || link?.localUuid || crypto.randomUUID();
    const expectedVersion = song?.localVersion ?? null;
    const title = song?.title || web?.title || '삭제된 곡';
    const commit = async (status, updated = null, snapshot = link?.baseSnapshot, deleted = !!link?.deleted) => {
      await guard();
      return invoke('songbook_commit', { channelId, expectedVersion, song: updated, link: {
        localUuid, remoteSongId: web?.id || link?.remoteSongId || null,
        remoteRevision: ['ok','hidden'].includes(status) ? web?.revision ?? null : link?.remoteRevision ?? null,
        baseSnapshot: snapshot ?? null, syncStatus: status, deleted,
        lastError: status === 'failed' ? '동기화 실패' : null,
      }});
    };
    const defer = (lines, actions) => {
      issues.push({ task, lines, actions, title });
    };
    const patch = async fields => {
      await guard();
      const result = await write({ ...fields, id:web.id, expectedRevision:web.revision });
      if (result.song?.id !== web.id || result.song.revision !== web.revision + 1) throw new Error('CONFLICT');
      web = result.song;
    };

    try {
      if (kind === 'ambiguous') {
        const candidates = task.candidates.filter(candidate => !taken.has(candidate.id));
        if (!candidates.length) {
          conflicts.push(title + ' · 이미 연결된 곡이거나 웹 곡을 찾지 못했습니다.');
          return;
        }
        return defer(['연결할 웹 곡을 선택하세요. 같은 이름의 다른 MR일 수 있습니다.',
          ...candidates.map((s,i) => (i+1) + '. ' + s.artist + ' · ' + s.title + ' · ' + (s.originalUrl || s.id))],
          candidates.map((s,i) => [s.id, (i+1) + '번 연결']));
      }
      if (kind === 'missing' && !choice) return defer(['웹에서 삭제된 곡입니다. 로컬 곡은 유지됩니다.'],
        [['create','웹에 다시 등록'],['detach','연결 해제']]);
      if (choice === 'detach') { await commit('detached', null, null, false); return; }
      if (kind === 'ack') { await commit('hidden', null, undefined, false); return; }
      if (kind === 'legacy' && !choice) return defer(['이전 버전에 같은 제목의 삭제 기록이 있습니다. 현재 채널의 곡인지 확인해 주세요.'],
        [['import','앱으로 가져오기'],['hide','웹에서 숨기기']]);
      if ((kind === 'hide' && choice !== 'restore') || choice === 'hide') {
        if (!allowHide && kind === 'hide') { counts.skipped++; return; }
        if (task.conflict && !choice) return defer(['앱에서 삭제한 뒤 웹에서 수정된 곡입니다.'],
          [['hide','웹에서도 숨기기'],['restore','웹 곡 복원']]);
        await patch({enabled:false});
        await commit('hidden', null, undefined, false);
        counts.hidden++;
        return;
      }
      let next = song, changed = false;
      if (!song) {
        next = { ...buildImportedSong(web), localUuid, donationAmount: web.donationAmount ?? null };
        if (usedPaths.has(next.path)) {
          next.path = 'songbook:song:' + web.id;
          next.source = 'songbook';
        }
        usedPaths.add(next.path);
        changed = true;
      } else if (!web) {
        if (!allowCreate) { counts.skipped++; return; }
        const payload = await buildPostPayload(song);
        await guard();
        if (!link) await commit('pending');
        const result = await write({ ...payload, requestId:localUuid });
        if (!result.song?.id || !result.song.revision) throw new Error('REQUEST');
        web = result.song;
        if (result.status === 200 && !equal(remoteFields(web), localFields(song))) throw new Error('CONFLICT');
      } else {
        const a = localFields(song), b = remoteFields(web);
        const base = task.recoveryBase ?? (link?.baseSnapshot ? JSON.parse(link.baseSnapshot) : null);
        const { push, pull, conflicts: fields } = compareFields(a, b, base, choice);
        if (task.restored && !choice && !fields.length) return defer(['숨긴 곡과 연결할 수 있습니다. 웹 공개 상태를 선택하세요.'],
          [['publish','다시 공개'],['private','숨김 유지']]);
        if (fields.length && choice !== 'local' && choice !== 'remote') {
          const show = (k,v) => k === 'thumbnail' ? (v ? '이미지 있음' : '없음') : String(v ?? '없음').slice(0,150);
          return defer(fields.map(k => fieldNames[k] + '　앱 ' + show(k,a[k]) + '　/　웹 ' + show(k,b[k])),
            [['local','앱 내용 유지'],['remote','노래책 내용 유지']]);
        }
        if (choice === 'publish' || task.publish) push.enabled = true;
        if ('thumbnail' in push && push.thumbnail) {
          push.thumbnail = await prepareSongbookThumbnail(song);
          if (!push.thumbnail) throw new Error('THUMBNAIL');
        }
        if (Object.keys(push).length) { await patch(push); changed = true; }
        if (Object.keys(pull).length) { next = applyFields(song, pull, usedPaths); changed = true; }
        if (!changed && link?.syncStatus === 'ok' && link.remoteRevision === web.revision) {
          counts.skipped++;
          return;
        }
      }
      await commit('ok', next === song ? null : next, JSON.stringify({local:localFields(next),remote:remoteFields(web)}), false);
      if (!song) counts.imported++;
      else if (!task.web) counts.created++;
      else if (changed) counts.changed++;
      else counts.skipped++;
    } catch (e) {
      if (['AUTH_EXPIRED','CHANNEL_CHANGED'].includes(e?.message)) { stopped = true; throw e; }
      const conflict = e?.message === 'CONFLICT' || e === 'LOCAL_CHANGED';
      if (conflict) conflicts.push(title + ' · 변경 감지, 다시 동기화해 주세요.');
      else { errors.push(title + ' · 저장 또는 통신 실패'); retry.add(taskId(task)); }
      if (!task.restored && !task.recoveryBase && (song || link)) await commit(conflict ? 'conflict' : 'failed').catch(() => {});
    }
  }

  await mapPool(tasks, SYNC_CONCURRENCY, async task => {
    if (stopped) return;
    await process(task);
    setSyncProgress({phase:'push',index:++done,total:tasks.length});
  });
  if (issues.length) {
    const resolve = await syncDialog('확인이 필요한 곡 ' + issues.length + '개', issues.map(i => i.title),
      [['review','곡별 확인'],['','나중에']]);
    for (const { task, title, lines, actions } of issues) {
      let choice = resolve && await syncDialog(title, lines, [...actions,['','나중에']]);
      if (task.restored && !task.web?.enabled && ['remote','local'].includes(choice)) {
        const visibility = await syncDialog(title, ['웹 공개 상태를 선택하세요.'],
          [['publish','다시 공개'],['private','숨김 유지'],['','나중에']]);
        if (!visibility) choice = '';
        task.publish = visibility === 'publish';
      }
      if (!choice) {
        conflicts.push(title + ' · 보류');
        if (task.link) {
          await guard();
          await invoke('songbook_commit', {channelId, expectedVersion:task.song?.localVersion ?? null,
            song:null, link:{...task.link, syncStatus:'conflict'}}).catch(() => {});
        }
        continue;
      }
      await guard();
      if (task.kind === 'ambiguous') {
        if (taken.has(choice)) { conflicts.push(title + ' · 다른 곡에 이미 연결됨'); continue; }
        task.web = task.candidates.find(s => s.id === choice);
        task.kind = 'merge';
        task.restored = !task.web.enabled;
        taken.add(choice);
      }
      const current = validateCatalog(await requestJson(url, headers), channelId);
      const localNow = await invoke('get_songs');
      if (current.find(s => s.id === task.web?.id)?.revision !== task.web?.revision ||
          (task.song && localNow.find(s => s.localUuid === task.song.localUuid)?.localVersion !== task.song.localVersion)) {
        conflicts.push(title + ' · 변경 감지, 다시 동기화해 주세요.');
        continue;
      }
      await process(task, task.candidates?.some(s => s.id === choice) ? '' : choice);
    }
  }
  setSyncProgress({phase:'save',index:1,total:1});
  await reloadLibraryAfterPull();
  await loadSongLinks(true);
  const summary = ['웹 등록 ' + counts.created + ' · 가져오기 ' + counts.imported + ' · 수정 ' + counts.changed,
    '숨김 ' + counts.hidden + ' · 건너뜀 ' + counts.skipped + ' · 보류 ' + conflicts.length + ' · 실패 ' + errors.length];
  await guard();
  renderSyncReport(channelId, [only ? '실패 항목 재시도' : '전체 동기화', ...summary, ...conflicts, ...errors]);
  if (errors.length || conflicts.length) {
    const again = await syncDialog('동기화 결과', [...summary,...conflicts,...errors],
      [...(retry.size ? [['retry','실패 항목 재시도']] : []), ['','닫기']]);
    if (again) { await guard(); return { ids:retry, channelId }; }
  } else showNotification(summary.join(' · '), 'success');
  return null;
}

async function runSyncFromUi(trigger) {
  if (syncing || trigger?.disabled) return;
  syncing = true;
  setSyncBusy(true);
  try {
    let only = null;
    do {
      setSyncProgress({phase:'prepare',index:0,total:0});
      only = await syncChannel(only);
    } while (only);
  } catch (err) {
    await reloadLibraryAfterPull().catch(() => {});
    await handleSyncError(err, 'sync');
  } finally {
    setSyncProgress(null);
    setSyncBusy(false);
    syncing = false;
  }
}


async function runCreateChannelFromUi(trigger) {
  if (trigger?.disabled) return;
  setSyncBusy(true);
  try {
    const { token } = await getAuthOrThrow();
    const existing = await fetchMeChannels(token);
    if (existing.own?.slug) {
      showNotification(`이미 채널이 있습니다: /c/${existing.own.slug}`, 'info');
      return;
    }
    await promptOpenSongbookChannelSetup();
  } catch (err) {
    console.error('[SongbookSync] create channel', err);
    if (err?.message === 'AUTH_EXPIRED') {
      await handleAuthExpired();
    } else {
      showNotification(songbookErrorMessage(err, 'Songbook 페이지를 열지 못했습니다.'), 'error');
    }
  } finally {
    setSyncBusy(false);
  }
}

export function initSongbookSync() {
  updateSongbookChannelLabel(null);

  document.querySelectorAll('[data-songbook-sync]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      void runSyncFromUi(btn);
    });
  });

  document.querySelectorAll('[data-songbook-create-channel]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      void runCreateChannelFromUi(btn);
    });
  });

  void invoke('get_songbook_auth')
    .then((state) => {
      setSongbookSyncVisible(Boolean(state?.loggedIn ?? state?.logged_in));
    })
    .catch(() => setSongbookSyncVisible(false));
}
