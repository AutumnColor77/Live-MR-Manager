import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { state } from '../src/js/state.js';
import { selectTrack } from '../src/js/player.js';
import { navigatePlaybackQueue } from '../src/js/playback-queue.js';
import { playTrack, checkMrSeparated, saveLibrary } from '../src/js/audio.js';
import { showNotification } from '../src/js/utils.js';
import { loadLyricsForTrack } from '../src/js/lyrics.js';

vi.mock('../src/js/audio.js', () => ({
  playTrack: vi.fn(), checkMrSeparated: vi.fn(), saveLibrary: vi.fn(async () => {}),
  setVolume: vi.fn(), setPitch: vi.fn(), setTempo: vi.fn(), toggleAiFeature: vi.fn(),
  getYoutubeMetadata: vi.fn(),
}));
vi.mock('../src/js/lyrics.js', () => ({loadLyricsForTrack: vi.fn(async () => [])}));
vi.mock('../src/js/lyric-drawer.js', () => ({syncLyricDrawerHeader: vi.fn(), updateLyrics: vi.fn()}));
vi.mock('../src/js/ui/components.js', () => ({
  updateThumbnailOverlay: vi.fn(), updatePlayButton: vi.fn(), updateAiTogglesState: vi.fn(),
}));
vi.mock('../src/js/utils.js', () => ({ showNotification: vi.fn() }));
vi.mock('../src/js/tauri-bridge.js', () => ({ invoke: vi.fn(), emit: vi.fn() }));

describe('playback of Songbook cards sharing an audio URL', () => {
  const url = 'https://youtu.be/abcdefghijk';
  const key = 'songbook:song:two';
  beforeEach(() => {
    vi.stubGlobal('document', { getElementById: () => null });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const first = {title:'Test', thumbnail:'image', source:'youtube', localUuid:'one',path:url,duration:'3:10'};
    const second = {...first,source:'songbook',localUuid:'two',path:key,originalUrl:url,duration:'0:00'};
    Object.assign(state,{songLibrary:[first,second],currentTrack:null,playbackSequence:0,rafId:null,autoSkipIntro:false});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it('plays the URL without changing either library key or queue identity', async () => {
    await selectTrack(1);
    expect(checkMrSeparated).toHaveBeenCalledWith(url);
    expect(loadLyricsForTrack).toHaveBeenCalledWith(url,190);
    expect(playTrack).toHaveBeenCalledWith(url,190000,true);
    expect(state.currentTrack.localUuid).toBe('two');
    expect(state.songLibrary.map(s=>s.path)).toEqual([url,key]);
    expect(saveLibrary).toHaveBeenCalledTimes(1);
    expect(saveLibrary).toHaveBeenCalledWith(state.songLibrary);
    expect(showNotification).not.toHaveBeenCalled();
    state.playbackQueue = [{path:url,localUuid:'one'}];
    expect(await navigatePlaybackQueue('next')).toBe(false);
    await selectTrack(0,{playNow:false});
    expect(playTrack).toHaveBeenLastCalledWith(url,190000,false);
  });
  it('retains promotion to a free path and handles a rejected save', async () => {
    state.songLibrary.shift();
    saveLibrary.mockRejectedValueOnce(new Error('LOCAL_CHANGED'));
    await selectTrack(0);
    expect(state.songLibrary[0].path).toBe(key);
    expect(showNotification).toHaveBeenCalledWith(expect.any(String),'error');
    expect(playTrack).not.toHaveBeenCalled();
    await selectTrack(0,{playNow:false});
    expect(state.songLibrary[0].path).toBe(url);
    expect(playTrack).toHaveBeenCalledWith(url,0,false);
  });
});
