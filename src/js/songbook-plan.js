import { extractYoutubeVideoId } from './youtube-utils.js';

const key = s => [s.title, s.artist || 'Unknown'].map(v => String(v).trim().toLowerCase().replace(/\s+/g,' ')).join('\0');
const video = s => extractYoutubeVideoId(s.originalUrl || s.path || '');
export const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function validateCatalog(data, channelId) {
  const ids = new Set(), requests = new Set();
  if (!channelId || data?.syncVersion !== 2 || data.channelId !== channelId || !Array.isArray(data.songs)) {
    throw new Error('노래책 서버의 동기화 버전과 채널을 확인해 주세요.');
  }
  for (const s of data.songs) {
    if (!s || typeof s.id !== 'string' || !s.id || ids.has(s.id) || typeof s.enabled !== 'boolean'
      || typeof s.title !== 'string' || !s.title.trim() || typeof s.artist !== 'string'
      || !Array.isArray(s.tags) || s.tags.some(t => typeof t !== 'string')
      || (s.requestId != null && (typeof s.requestId !== 'string' || !s.requestId || requests.has(s.requestId)))
      || !Number.isSafeInteger(s.revision) || s.revision < 1) {
      throw new Error('노래책 곡 목록이 올바르지 않아 동기화를 중단했습니다.');
    }
    ids.add(s.id);
    if (s.requestId) requests.add(s.requestId);
  }
  return data.songs;
}

function indexBy(list, field) {
  const index = new Map();
  for (const item of list) {
    const k = field(item);
    if (!k) continue;
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(item);
  }
  return index;
}

// Reserve established links first. Never let two candidates claim the same row.
export function planSync(local, remote, links, legacy = new Set()) {
  if (!Array.isArray(local) || !Array.isArray(links) || local.some(s => !s?.localUuid || !s.path || !s.title?.trim())
    || new Set(local.map(s => s.localUuid)).size !== local.length) throw new Error('로컬 곡 목록을 확인해 주세요.');
  const byId = new Map(remote.map(s => [s.id, s]));
  const byUuid = new Map(local.map(s => [s.localUuid, s]));
  const linked = new Set(links.map(l => l.localUuid));
  const reserved = new Set(links.map(l => l.remoteSongId));
  const byRequest = new Map(remote.filter(s => s.requestId).map(s => [s.requestId, s]));
  const tasks = [];
  const orphan = new Set();
  const recoveryBases = new Map();
  const previousNames = new Map();
  const paths = new Set(local.map(s => s.path));
  const free = local.filter(s => !linked.has(s.localUuid));
  const newNames = indexBy(free, key);
  const newVideos = indexBy(free, video);
  for (const link of links) {
    const song = byUuid.get(link.localUuid);
    const web = link.remoteSongId ? byId.get(link.remoteSongId) : byRequest.get(link.localUuid);
    if (web) reserved.add(web.id);
    if (link.syncStatus === 'detached') continue;
    if (!song) {
      // A library rewrite can replace UUIDs without a deletion. Match against
      // the last local value too, since the web title may have changed since.
      if (web && !link.deleted && link.syncStatus === 'ok' && link.baseSnapshot) {
        let base;
        try { base = JSON.parse(link.baseSnapshot); } catch { /* require confirmation */ }
        if (base?.local?.title && base.remote && newNames.has(key(base.local))) {
          const name = key(base.local);
          if (!previousNames.has(name)) previousNames.set(name, []);
          previousNames.get(name).push(web);
          recoveryBases.set(web.id, base);
          orphan.add(web.id);
          reserved.delete(web.id);
          continue;
        }
      }
      if (web && (newNames.has(key(web)) || newVideos.has(video(web)))) {
        orphan.add(web.id);
        reserved.delete(web.id);
        continue;
      }
      if (link.deleted && web?.enabled) {
        tasks.push({ kind: 'hide', link, web, conflict: link.remoteRevision !== web.revision });
      } else if (link.deleted) tasks.push({ kind: 'ack', link, web });
      continue;
    }
    const kind = web ? 'merge' : link.remoteSongId ? 'missing' : 'create';
    tasks.push({ kind, song, web, link, restored: link.deleted || link.syncStatus === 'hidden' });
  }
  const names = indexBy(remote, key);
  const videos = indexBy(remote, video);
  const claims = new Map();
  for (const song of free) {
    const id = /^songbook:song:(.+)$/.exec(song.path)?.[1];
    const exact = byId.get(id) || byRequest.get(song.localUuid);
    const previous = previousNames.get(key(song));
    const matches = videos.get(video(song)) || names.get(key(song)) || [];
    const candidates = exact ? [exact] : previous ? [...new Set([...matches, ...previous])] : matches;
    const web = candidates[0];
    const ambiguous = (id && !exact) || candidates.length > 1 || (web && (reserved.has(web.id)
      || (!exact && video(song) && video(web) && video(song) !== video(web))));
    const task = { kind: ambiguous ? 'ambiguous' : web ? 'merge' : 'create', song, web, candidates,
      restored: web && (orphan.has(web.id) || web.enabled === false) };
    tasks.push(task);
    for (const candidate of candidates) {
      const previous = claims.get(candidate.id);
      if (previous) previous.kind = task.kind = 'ambiguous';
      claims.set(candidate.id, task);
    }
  }
  // Only reuse the comparison baseline after checking all competing claims.
  // Keep it separate from a live link until the new UUID commits successfully.
  for (const task of tasks) {
    if (task.kind !== 'merge' || task.link || !task.web.enabled) continue;
    const prior = previousNames.get(key(task.song));
    if (prior?.length !== 1 || prior[0] !== task.web || newNames.get(key(task.song)).length !== 1) continue;
    const base = recoveryBases.get(task.web.id);
    if (video(base.local) && video(task.song) && video(base.local) !== video(task.song)) {
      task.kind = 'ambiguous';
      continue;
    }
    task.recoveryBase = base;
    task.restored = false;
  }
  for (const web of remote) {
    if (!web.enabled || reserved.has(web.id) || claims.has(web.id)) continue;
    if (paths.has('songbook:song:' + web.id)) continue;
    tasks.push({ kind: legacy.has(key(web)) ? 'legacy' : 'import', web });
  }
  return tasks;
}

// Local and remote snapshots are separate because category, thumbnail and URL formats differ.
export function compareFields(local, remote, base, choice) {
  const push = {}, pull = {}, conflicts = [];
  for (const k of Object.keys(local)) {
    const a = local[k], b = remote[k];
    if (equal(a, b)) continue;
    const left = !base || !equal(a, base.local[k]);
    const right = !base || !equal(b, base.remote[k]);
    if (!left && !right) continue;
    if (left && right && !choice) { conflicts.push(k); continue; }
    if (left && (!right || choice === 'local')) {
      if (k !== 'originalUrl' || a) push[k] = a;
    } else pull[k] = b;
  }
  return { push, pull, conflicts };
}
