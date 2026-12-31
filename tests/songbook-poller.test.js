import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { refreshSongbookRequestsNow as poll, resetSongbookPollerState as reset } from '../src/js/songbook-request-poller.js';
import { fetchAdminRequests, fetchPublicStatus } from '../src/js/songbook-requests-api.js';
import { playQueueItem, syncPlaybackQueueFromRequests } from '../src/js/playback-queue.js';
import { songbookChannelSlug } from '../src/js/companion-links.js';

vi.mock('../src/js/companion-links.js', () => ({ songbookChannelSlug: vi.fn() }));
vi.mock('../src/js/screenshot-library.js', () => ({ isPromoModeActive: () => false }));
vi.mock('../src/js/songbook-link-cache.js', () => ({ loadSongLinks: vi.fn() }));
vi.mock('../src/js/songbook-requests-api.js', () => ({
  fetchPublicStatus: vi.fn(), fetchAdminRequests: vi.fn(), getSongbookToken: () => 'test',
  SongbookAuthError: class extends Error {},
}));
vi.mock('../src/js/playback-queue.js', () => ({
  playQueueItem: vi.fn(), syncPlaybackQueueFromRequests: vi.fn(),
  findLibrarySong: () => ({ path:'a.wav' }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', {dispatchEvent:vi.fn()});
  vi.stubGlobal('document', {getElementById:()=>null});
  vi.stubGlobal('CustomEvent', class {});
  songbookChannelSlug.mockReturnValue('first');
  fetchAdminRequests.mockResolvedValue([]);
  fetchPublicStatus.mockResolvedValue({nowPlaying:{id:'old'}});
  reset();
});
afterEach(() => vi.unstubAllGlobals());

it('loads an existing playing request silently and plays a new one once', async () => {
  await poll();
  await poll();
  expect(syncPlaybackQueueFromRequests).toHaveBeenCalledTimes(2);
  expect(playQueueItem).not.toHaveBeenCalled();
  fetchPublicStatus.mockResolvedValue({nowPlaying:{id:'new'}});
  await poll();
  await poll();
  expect(playQueueItem).toHaveBeenCalledTimes(1);
  expect(playQueueItem).toHaveBeenCalledWith(expect.objectContaining({requestId:'new'}), expect.objectContaining({playNow:true}));
});

it('recognizes a new play after an idle snapshot, including the admin fallback', async () => {
  fetchPublicStatus.mockResolvedValue({});
  fetchAdminRequests.mockResolvedValue([{id:'old',status:'playing'}]);
  await poll();
  expect(playQueueItem).not.toHaveBeenCalled();
  fetchAdminRequests.mockResolvedValueOnce([]);
  await poll();
  await poll();
  expect(playQueueItem).toHaveBeenCalledTimes(1);
});

it('ignores stale responses and starts silently after auth or channel changes', async () => {
  let finish;
  fetchPublicStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = poll();
  await poll();
  finish({nowPlaying:{id:'stale'}});
  await first;
  songbookChannelSlug.mockReturnValue('second');
  fetchPublicStatus.mockResolvedValue({nowPlaying:{id:'other'}});
  await poll();
  reset();
  await poll();
  expect(playQueueItem).not.toHaveBeenCalled();
});
