import { invoke } from './tauri-bridge.js';
import { getSongbookChannels, pickOwnChannel } from './companion-links.js';

let channel, byLocal = new Map(), byRemote = new Map();
const active = () => pickOwnChannel(getSongbookChannels())?.id;

export async function loadSongLinks(force = false) {
  const id = active();
  if (!id || (id === channel && !force)) return;
  const rows = await invoke('songbook_links', {channelId:id});
  if (active() !== id || !Array.isArray(rows)) return;
  const linked = rows.filter(r => !r.deleted && r.remoteSongId && r.syncStatus !== 'detached');
  byLocal = new Map(linked.map(r => [r.localUuid,r.remoteSongId]));
  byRemote = new Map(linked.map(r => [r.remoteSongId,r.localUuid]));
  channel = id;
}

export const remoteIdFor = song => channel === active() && byLocal.get(song?.localUuid);
export const uuidFor = id => channel === active() && byRemote.get(id);
