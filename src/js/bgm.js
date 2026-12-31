/**
 * Broadcast BGM — playlist page + duck/resume against main playback.
 */
import { invoke, listen } from './tauri-bridge.js';
import { state as main } from './state.js';
import { getYoutubeMetadata } from './audio.js';
import { showNotification } from './utils.js';

const PLAYLIST_KEY = 'bgm-playlist';
const SETTINGS_KEY = 'bgm-settings';

const defaultSettings = () => ({
  enabled: true,
  volume: 40,
  loop: true,
  resumeOnPause: false,
  currentUrl: null,
  lastUrl: null,
  pausedByUser: false,
  positionMs: 0,
});

/** @type {ReturnType<typeof defaultSettings>} */
let settings = defaultSettings();
/** @type {Array<{ url: string, title: string, artist: string, thumbnail: string }>} */
let playlist = [];
/** BGM was paused because the main track is active (or held through pause). */
let bgmHeld = false;
let autoBusy = false;
let playing = false;
let pending = false;
let outputAvailable = true;
let outputInterrupted = false;
let initialized = false;
let statusListening = false;
let positionPersistTimer = null;
/** @type {import('sortablejs').default | null} */
let bgmSortable = null;
let advancingPlaylist = false;
/** Cancels in-flight post-song gap + fade-in when a new song starts. */
let handoffEpoch = 0;

const BGM_GAP_MS = 3000;
const BGM_FADE_MS = 1500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockedByMain() {
  return settings.enabled && main.isPlaying;
}

function dockStatus() {
  if (!outputAvailable) return ['blocked', '출력 없음', '출력 없음'];
  if (pending) return ['loading', '준비 중', '준비'];
  if (!playlist.length && !settings.currentUrl) return ['empty', '목록 없음', '없음'];
  if (lockedByMain()) return ['held', 'MR 재생 중', 'MR 중'];
  if (settings.pausedByUser || outputInterrupted) return ['paused', '일시정지', '일시정지'];
  if (bgmHeld || autoBusy) return ['held', '자동 대기', '대기'];
  if (playing) return ['playing', '재생 중', '재생'];
  return ['stopped', '정지', '정지'];
}

function renderNowPlaying(item, mode, label) {
  const page = document.querySelector('.bgm-page');
  if (!page) return;
  page.dataset.mode = mode;
  document.getElementById('bgm-page-status').textContent = label;
  const title = document.getElementById('bgm-now-title');
  title.textContent = item?.title || settings.currentUrl || '재생 중인 BGM 없음';
  title.title = title.textContent;
  document.getElementById('bgm-now-artist').textContent = item?.artist || '';
  const thumb = document.getElementById('bgm-now-thumb');
  if (!item?.thumbnail) {
    thumb.hidden = true;
    thumb.removeAttribute('src');
  } else if (thumb.getAttribute('src') !== item.thumbnail) {
    thumb.onerror = () => { thumb.hidden = true; };
    thumb.hidden = false;
    thumb.src = item.thumbnail;
  }
}

function renderDock() {
  const dock = document.getElementById('bgm-dock');
  if (!dock) return;
  const [mode, label, short] = dockStatus();
  dock.dataset.mode = mode;
  const status = document.getElementById('bgm-dock-status');
  const item = playlist.find(i => i.url === settings.currentUrl);
  const title = item?.title || '';
  renderNowPlaying(item, mode, label);
  status.textContent = window.innerWidth < 1200 ? short : label;
  status.title = title ? label + ' · ' + title : label;
  document.getElementById('bgm-dock-link').title = title || 'BGM 관리 화면 열기';
  const canPlay = outputAvailable && !pending && !lockedByMain() && !autoBusy;
  for (const id of ['bgm-dock-play', 'bgm-page-play']) {
    const play = document.getElementById(id);
    play.disabled = !canPlay || mode === 'empty';
    play.classList.toggle('is-playing', mode === 'playing');
    play.title = play.disabled ? label : mode === 'playing' ? 'BGM 일시정지' : 'BGM 재생';
    play.setAttribute('aria-label', play.title);
  }
  for (const id of ['bgm-dock-stop', 'bgm-stop-btn']) {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = pending || !settings.currentUrl;
  }
  document.querySelectorAll('#bgm-playlist .bgm-play-btn').forEach(btn => { btn.disabled = !canPlay; });
  document.querySelectorAll('#bgm-playlist .bgm-remove-btn').forEach(btn => { btn.disabled = pending; });
  document.getElementById('bgm-dock-volume').value = String(settings.volume);
  document.getElementById('bgm-dock-value').textContent = String(settings.volume);
}

async function persistPlaybackPosition() {
  if (!settings.currentUrl) return;
  const epoch = handoffEpoch;
  try {
    const state = await invoke('bgm_get_state');
    if (epoch !== handoffEpoch || !state?.hasTrack || state.url !== settings.currentUrl || pending) return;
    if (playing !== state.playing) {
      playing = state.playing;
      renderDock();
    }
    const ms = Math.max(0, Math.floor(Number(state.positionMs) || 0));
    if (ms === settings.positionMs) return;
    settings.positionMs = ms;
    saveSettings();
  } catch {
    /* ignore */
  }
}

function startPositionPersist() {
  if (positionPersistTimer) return;
  positionPersistTimer = setInterval(() => {
    persistPlaybackPosition();
  }, 2000);
}

function stopPositionPersist() {
  if (positionPersistTimer) {
    clearInterval(positionPersistTimer);
    positionPersistTimer = null;
  }
}

export function loadBgmSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    settings = { ...defaultSettings(), ...raw };
  } catch {
    settings = defaultSettings();
  }
  return settings;
}

export function getBgmSettings() {
  return { ...settings };
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

function loadPlaylist() {
  try {
    const raw = JSON.parse(localStorage.getItem(PLAYLIST_KEY) || '[]');
    playlist = Array.isArray(raw) ? raw.filter((i) => i && i.url) : [];
  } catch {
    playlist = [];
  }
}

function savePlaylist() {
  localStorage.setItem(PLAYLIST_KEY, JSON.stringify(playlist));
}

function syncPageControls() {
  const enabled = document.getElementById('toggle-bgm-enabled');
  const loop = document.getElementById('toggle-bgm-loop');
  const volume = document.getElementById('bgm-volume');
  const volumeVal = document.getElementById('bgm-volume-val');
  const resume = document.getElementById('toggle-bgm-resume-on-pause-page');
  if (enabled) enabled.checked = !!settings.enabled;
  if (loop) loop.checked = !!settings.loop;
  if (volume) volume.value = String(settings.volume ?? 40);
  if (volumeVal) volumeVal.textContent = `${settings.volume ?? 40}`;
  if (resume) resume.checked = !!settings.resumeOnPause;
  renderDock();
}

function destroyBgmSortable() {
  if (bgmSortable) {
    try {
      bgmSortable.destroy();
    } catch {
      /* ignore */
    }
    bgmSortable = null;
  }
}

function bindBgmSortable(list) {
  if (!list) return;
  destroyBgmSortable();
  const SortableCtor = window.Sortable;
  if (typeof SortableCtor !== 'function') {
    console.warn('[BGM] Sortable.js unavailable');
    return;
  }
  bgmSortable = new SortableCtor(list, {
    animation: 150,
    handle: '.bgm-drag-handle',
    draggable: '.bgm-row',
    ghostClass: 'bgm-row-ghost',
    chosenClass: 'bgm-row-chosen',
    dragClass: 'bgm-row-drag',
    filter: 'button, input, label, .switch',
    preventOnFilter: true,
    forceFallback: true,
    fallbackOnBody: true,
    fallbackTolerance: 4,
    onEnd: (evt) => {
      if (evt.oldIndex == null || evt.newIndex == null || evt.oldIndex === evt.newIndex) {
        return;
      }
      const [moved] = playlist.splice(evt.oldIndex, 1);
      if (!moved) return;
      playlist.splice(evt.newIndex, 0, moved);
      savePlaylist();
      renderPlaylist();
    },
  });
}

function renderPlaylist() {
  const list = document.getElementById('bgm-playlist');
  const empty = document.getElementById('bgm-empty');
  if (!list) return renderDock();
  document.getElementById('bgm-count').textContent = playlist.length + '곡';
  destroyBgmSortable();
  list.innerHTML = '';
  if (!playlist.length) {
    renderDock();
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;

  playlist.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'bgm-row';
    row.dataset.url = item.url;
    if (settings.currentUrl === item.url) row.classList.add('is-current');
    row.innerHTML = `
      <span class="bgm-drag-handle" title="드래그하여 순서 변경" aria-hidden="true">⋮⋮</span>
      <div class="bgm-thumb">
        ${item.thumbnail ? `<img src="${escapeAttr(item.thumbnail)}" alt="">` : '<div class="bgm-thumb-fallback"></div>'}
        <span class="bgm-meter" aria-hidden="true"><i></i><i></i><i></i></span>
      </div>
      <div class="bgm-info">
        <div class="bgm-title"></div>
        <div class="bgm-meta"></div>
      </div>
      <div class="bgm-actions">
        <button type="button" class="secondary-btn action-btn is-inline bgm-play-btn">재생</button>
        <button type="button" class="control-btn bgm-remove-btn" title="목록에서 제거">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>
          </svg>
        </button>
      </div>
    `;
    row.querySelector('.bgm-title').textContent = item.title || item.url;
    row.querySelector('.bgm-title').title = item.title || item.url;
    row.querySelector('.bgm-remove-btn').setAttribute('aria-label', (item.title || item.url) + ' 목록에서 제거');
    row.querySelector('.bgm-meta').textContent = item.artist || item.url;
    row.querySelector('.bgm-play-btn').addEventListener('click', () => playBgmUrl(item.url));
    row.querySelector('.bgm-remove-btn').addEventListener('click', () => removeBgmAt(index));
    list.appendChild(row);
  });

  bindBgmSortable(list);
  renderDock();
}

function escapeAttr(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function nextPlaylistUrl(currentUrl) {
  if (playlist.length < 2) return null;
  const idx = playlist.findIndex((i) => i.url === currentUrl);
  const nextIdx = idx < 0 ? 0 : (idx + 1) % playlist.length;
  return playlist[nextIdx]?.url || null;
}

async function playNextAfterEnded(endedUrl) {
  if (settings.loop || advancingPlaylist || pending || settings.pausedByUser || outputInterrupted) return;
  playing = false;
  const next = nextPlaylistUrl(endedUrl || settings.currentUrl);
  if (!next) {
    settings.currentUrl = null;
    bgmHeld = false;
    saveSettings();
    renderPlaylist();
    return;
  }
  advancingPlaylist = true;
  try {
    await playBgmUrl(next, { silent: true, fadeIn: false });
  } finally {
    advancingPlaylist = false;
  }
}

function cancelAutoResume() {
  handoffEpoch++;
  autoBusy = false;
}

async function runControl(action) {
  if (pending) return false;
  cancelAutoResume();
  pending = true;
  renderDock();
  try {
    await action();
    saveSettings();
    return true;
  } catch (err) {
    showNotification('BGM 제어 실패: ' + err, 'error');
    return false;
  } finally {
    pending = false;
    document.querySelectorAll('#bgm-playlist .bgm-row').forEach(row => {
      row.classList.toggle('is-current', row.dataset.url === settings.currentUrl);
    });
    renderDock();
  }
}

async function startBgm(url, startMs, resume, fadeIn = true) {
  const current = resume ? await invoke('bgm_get_state') : null;
  if (!outputAvailable || lockedByMain()) return;
  playing = false;
  const result = current?.hasTrack && current.url === url
    ? await invoke('bgm_fade_resume', { durationMs: BGM_FADE_MS })
    : await invoke('bgm_play', {
        url, loopEnabled: !!settings.loop, volume: settings.volume, startPositionMs: startMs || null, fadeIn,
      });
  settings.currentUrl = settings.lastUrl = url;
  settings.positionMs = result?.positionMs ?? startMs;
  settings.pausedByUser = false;
  outputInterrupted = bgmHeld = false;
  playing = !!result?.playing;
  bgmHeld = !playing;
  startPositionPersist();
  // The main track can start while a YouTube download is still in progress.
  if (!outputAvailable || lockedByMain()) {
    await invoke('bgm_pause');
    playing = false;
    bgmHeld = outputAvailable;
    outputInterrupted = !outputAvailable;
  }
}

export async function playBgmUrl(url, { silent = false, startMs = 0, fadeIn = true } = {}) {
  if (!url || !outputAvailable || lockedByMain()) return;
  return runControl(async () => {
    if (!silent) showNotification('BGM을 준비하는 중…', 'info');
    await startBgm(url, startMs, false, fadeIn);
    if (!silent && playing) showNotification('BGM 재생', 'success');
  });
}

function toggleDockPlayback() {
  if (!outputAvailable || lockedByMain() || autoBusy) return;
  return runControl(async () => {
    if (playing && !bgmHeld) {
      const result = await invoke('bgm_fade_pause', { durationMs: BGM_FADE_MS });
      settings.positionMs = result?.positionMs ?? settings.positionMs;
      settings.pausedByUser = true;
      playing = bgmHeld = false;
      return;
    }
    const url = settings.currentUrl || playlist.find(i => i.url === settings.lastUrl)?.url || playlist[0]?.url;
    if (url) await startBgm(url, settings.currentUrl ? settings.positionMs : 0, !!settings.currentUrl);
  });
}

function stopBgm() {
  return runControl(async () => {
    await invoke('bgm_stop');
    settings.lastUrl = settings.currentUrl || settings.lastUrl;
    settings.currentUrl = null;
    settings.positionMs = 0;
    settings.pausedByUser = false;
    playing = bgmHeld = outputInterrupted = false;
    stopPositionPersist();
  });
}

async function removeBgmAt(index) {
  const item = playlist[index];
  if (!item || pending) return;
  if (settings.currentUrl === item.url && !(await stopBgm())) return;
  if (settings.lastUrl === item.url) {
    settings.lastUrl = null;
    saveSettings();
  }
  playlist.splice(index, 1);
  savePlaylist();
  renderPlaylist();
}

async function addBgmFromUrl() {
  const input = document.getElementById('bgm-url-input');
  const url = (input?.value || '').trim();
  if (!url) {
    showNotification('유튜브 URL을 입력하세요.', 'error');
    return;
  }
  if (playlist.some((i) => i.url === url)) {
    showNotification('이미 목록에 있는 URL입니다.', 'info');
    return;
  }
  const btn = document.getElementById('bgm-add-btn');
  if (btn) btn.disabled = true;
  try {
    const meta = await getYoutubeMetadata(url);
    playlist.push({
      url: meta.path || url,
      title: meta.title || 'Unknown',
      artist: meta.artist || '',
      thumbnail: meta.thumbnail || '',
    });
    savePlaylist();
    renderPlaylist();
    if (input) input.value = '';
    showNotification('BGM 목록에 추가했습니다.', 'success');
  } catch (err) {
    console.error(err);
    showNotification(`추가 실패: ${err}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function setResumeOnPause(value) {
  settings.resumeOnPause = !!value;
  saveSettings();
  syncPageControls();
}

export async function onMainPlaybackPlaying() {
  cancelAutoResume();
  const epoch = handoffEpoch;
  renderDock();
  if (!settings.enabled || settings.pausedByUser || outputInterrupted || !settings.currentUrl) return;
  bgmHeld = true;
  try {
    const current = await invoke('bgm_get_state');
    if (epoch !== handoffEpoch) return;
    if (current?.playing) await invoke('bgm_fade_pause', { durationMs: BGM_FADE_MS });
    if (epoch !== handoffEpoch) return;
    playing = false;
    renderDock();
    await persistPlaybackPosition();
  } catch (err) {
    console.warn('[BGM] duck on play failed', err);
  }
}

export function cancelBgmHandoff() {
  cancelAutoResume();
  bgmHeld = playing = false;
  outputInterrupted = !!settings.currentUrl;
  renderDock();
}

async function scheduleResume() {
  if (!settings.enabled || !settings.currentUrl || settings.pausedByUser ||
      !outputAvailable || outputInterrupted || pending || autoBusy || lockedByMain()) return;
  autoBusy = true;
  const epoch = ++handoffEpoch;
  renderDock();
  try {
    await sleep(BGM_GAP_MS);
    if (epoch !== handoffEpoch) return;
    const current = await invoke('bgm_get_state');
    if (epoch !== handoffEpoch || lockedByMain()) return;
    if (current?.hasTrack) {
      const resumed = current.playing ? current : await invoke('bgm_fade_resume', { durationMs: BGM_FADE_MS });
      if (epoch !== handoffEpoch) return;
      playing = !!resumed?.playing;
      bgmHeld = !playing;
    } else {
      await playBgmUrl(settings.currentUrl, { silent: true, startMs: settings.positionMs });
    }
  } catch (err) {
    console.warn('[BGM] resume failed', err);
  } finally {
    if (epoch === handoffEpoch) autoBusy = false;
    renderDock();
  }
}

export async function onMainPlaybackPaused() {
  renderDock();
  if (settings.resumeOnPause && bgmHeld) await scheduleResume();
}

export async function onMainPlaybackEndedOrStopped({ queueAdvanced = false } = {}) {
  renderDock();
  if (queueAdvanced) {
    cancelAutoResume();
    bgmHeld = !!settings.currentUrl && !settings.pausedByUser && settings.enabled;
    renderDock();
    return;
  }
  if (!playing || bgmHeld) await scheduleResume();
}

async function ensureStatusListener() {
  if (statusListening) return;
  statusListening = true;
  await listen('bgm-status', (event) => {
    const payload = event?.payload || {};
    if (payload.status === 'ended' && settings.currentUrl && !pending &&
        (!payload.url || payload.url === settings.currentUrl)) {
      settings.positionMs = 0;
      saveSettings();
      playNextAfterEnded(payload.url || settings.currentUrl);
    }
  });
}

export function initBgmPage() {
  if (initialized) {
    syncPageControls();
    renderPlaylist();
    return;
  }
  initialized = true;
  loadBgmSettings();
  // Restore the cursor only. MR handoffs must wait for an explicit BGM start.
  if (settings.currentUrl) {
    settings.pausedByUser = true;
    settings.positionMs = Math.max(0, Math.floor(Number(settings.positionMs) || 0));
  }
  loadPlaylist();
  syncPageControls();
  renderPlaylist();
  invoke('bgm_set_auto_enabled', { enabled: !!settings.enabled }).catch(() => {});
  ensureStatusListener().catch((err) => console.warn('[BGM] status listen failed', err));

  const flushPosition = () => {
    persistPlaybackPosition();
  };
  window.addEventListener('pagehide', flushPosition);
  window.addEventListener('beforeunload', flushPosition);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPosition();
  });

  document.getElementById('bgm-add-btn')?.addEventListener('click', () => addBgmFromUrl());
  document.getElementById('bgm-url-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addBgmFromUrl();
  });
  document.getElementById('toggle-bgm-enabled')?.addEventListener('change', async (e) => {
    settings.enabled = !!e.target.checked;
    cancelAutoResume();
    if (!settings.enabled) bgmHeld = false;
    renderDock();
    saveSettings();
    try {
      await invoke('bgm_set_auto_enabled', { enabled: !!settings.enabled });
      if (lockedByMain()) await onMainPlaybackPlaying();
    } catch (_) {}
  });
  document.getElementById('toggle-bgm-loop')?.addEventListener('change', async (e) => {
    settings.loop = !!e.target.checked;
    saveSettings();
    try {
      await invoke('bgm_set_loop', { loopEnabled: !!settings.loop });
    } catch (_) {}
  });
  document.getElementById('toggle-bgm-resume-on-pause-page')?.addEventListener('change', (e) => {
    setResumeOnPause(e.target.checked);
  });
  const changeVolume = e => {
    settings.volume = Math.max(0, Math.min(100, Number(e.target.value) || 0));
    syncPageControls();
    saveSettings();
    invoke('bgm_set_volume', { volume: settings.volume }).catch(err => console.warn('[BGM] volume', err));
  };
  for (const id of ['bgm-volume', 'bgm-dock-volume']) {
    document.getElementById(id)?.addEventListener('input', changeVolume);
  }
  for (const id of ['bgm-stop-btn', 'bgm-dock-stop']) {
    document.getElementById(id)?.addEventListener('click', stopBgm);
  }
  document.getElementById('bgm-dock-link')?.addEventListener('click', () => {
    document.getElementById('nav-bgm')?.click();
  });
  for (const id of ['bgm-dock-play', 'bgm-page-play']) {
    document.getElementById(id)?.addEventListener('click', toggleDockPlayback);
  }
  window.addEventListener('resize', renderDock);
  const syncOutput = output => {
    if (!output) return;
    outputAvailable = !!output.active;
    if (!outputAvailable) cancelBgmHandoff();
    renderDock();
  };
  listen('audio-output-changed', e => syncOutput(e.payload))
    .then(() => invoke('get_audio_output_state')).then(syncOutput)
    .catch(err => console.warn('[BGM] output state', err));
}

export function onBgmTabShown() {
  initBgmPage();
}
