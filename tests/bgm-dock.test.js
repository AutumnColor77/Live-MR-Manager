import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/js/utils.js', () => ({ showNotification: vi.fn() }));
vi.mock('../src/js/tauri-bridge.js', () => ({ invoke: vi.fn(), listen: vi.fn() }));

const one = 'https://youtu.be/aaaaaaaaaaa';
const two = 'https://youtu.be/bbbbbbbbbbb';
let ui, bgm, main, invoke, native, events;

async function setup(settings = {}, playlist = [one, two]) {
  vi.resetModules();
  const bridge = await import('../src/js/tauri-bridge.js');
  invoke = bridge.invoke;
  native = { playing: false, hasTrack: false, positionMs: 0 };
  events = {};
  bridge.listen.mockImplementation(async (name, fn) => { events[name] = fn; });
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'get_audio_output_state') return { active: {} };
    if (cmd === 'bgm_play') native = { url: args.url, playing: true, hasTrack: true, positionMs: args.startPositionMs || 0 };
    if (cmd === 'bgm_stop') native = { playing: false, hasTrack: false, positionMs: 0 };
    if (cmd.endsWith('pause')) native.playing = false;
    if (cmd.endsWith('resume')) native.playing = true;
    return { ...native };
  });
  const storage = new Map([
    ['bgm-playlist', JSON.stringify(playlist.map(url => ({url, title:'Track ' + url})))],
    ['bgm-settings', JSON.stringify(settings)],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  });
  ui = {};
  const find = id => {
    if (id === 'bgm-playlist') return null;
    return ui[id] ??= {
      dataset: {}, classList:{toggle:vi.fn()}, setAttribute:vi.fn(),
      addEventListener(type, fn) { this[type] = fn; },
    };
  };
  vi.stubGlobal('window', { addEventListener:vi.fn(), innerWidth:1319 });
  vi.stubGlobal('document', { getElementById:find, querySelector:()=>null, querySelectorAll:()=>[], addEventListener:vi.fn() });
  main = (await import('../src/js/state.js')).state;
  bgm = await import('../src/js/bgm.js');
  bgm.initBgmPage();
  await vi.advanceTimersByTimeAsync(850);
}

const click = async (id = 'bgm-dock-play') => {
  expect(ui[id].disabled).toBe(false);
  await ui[id].click();
};

describe('BGM control dock', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('waits for explicit play after restart even if MR starts and stops first', async () => {
    await setup({ currentUrl:one, pausedByUser:false, positionMs:23000, resumeOnPause:true });
    bgm.onBgmTabShown();
    main.isPlaying = true;
    await bgm.onMainPlaybackPlaying();
    main.isPlaying = false;
    const stopped = bgm.onMainPlaybackEndedOrStopped();
    await vi.advanceTimersByTimeAsync(6000);
    await stopped;
    expect(native.hasTrack).toBe(false);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).not.toContain('bgm_play');
    await click('bgm-page-play');
    expect(native).toMatchObject({ playing:true, url:one, positionMs:23000 });
  });

  it('keeps a manual pause across a main track and app restart', async () => {
    await setup();
    await click();
    native.positionMs = 12000;
    await click();
    main.isPlaying = true;
    await bgm.onMainPlaybackPlaying();
    expect(ui['bgm-dock-play'].disabled).toBe(true);
    main.isPlaying = false;
    await bgm.onMainPlaybackEndedOrStopped();
    await vi.advanceTimersByTimeAsync(4000);
    expect(native.playing).toBe(false);
    const saved = JSON.parse(localStorage.getItem('bgm-settings'));
    expect(saved).toMatchObject({ pausedByUser:true, positionMs:12000 });
    vi.clearAllTimers();
    await setup(saved);
    expect(native.hasTrack).toBe(false);
    await click();
    expect(native).toMatchObject({ playing:true, url:one, positionMs:12000 });
  });

  it('resumes in place, cancels automatic return on stop and restarts the last item', async () => {
    await setup({lastUrl:two});
    await click();
    expect(invoke).toHaveBeenCalledWith('bgm_play', expect.objectContaining({ fadeIn:true }));
    native.positionMs = 3000;
    await click('bgm-page-play');
    expect(invoke).toHaveBeenCalledWith('bgm_fade_pause', { durationMs:1500 });
    await click();
    expect(invoke).toHaveBeenCalledWith('bgm_fade_resume', { durationMs:1500 });
    main.isPlaying = true;
    await bgm.onMainPlaybackPlaying();
    main.isPlaying = false;
    const waiting = bgm.onMainPlaybackEndedOrStopped();
    await click('bgm-stop-btn');
    await vi.advanceTimersByTimeAsync(3500);
    await waiting;
    expect(native.hasTrack).toBe(false);
    await click();
    expect(native).toMatchObject({url:two,positionMs:0,playing:true});
  });

  it('resumes automatic holds after three seconds and blocks disconnected outputs', async () => {
    await setup({resumeOnPause:true});
    await click();
    main.isPlaying = true;
    await bgm.onMainPlaybackPlaying();
    main.isPlaying = false;
    const waiting = bgm.onMainPlaybackPaused();
    await vi.advanceTimersByTimeAsync(2999);
    expect(native.playing).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(native.playing).toBe(true);
    events['audio-output-changed']({payload:{active:null}});
    expect(ui['bgm-dock-play'].disabled).toBe(true);
    expect(ui['bgm-dock'].dataset.mode).toBe('blocked');
  });

  it('syncs volume, allows independent playback and falls back to the first available item', async () => {
    await setup({enabled:false,lastUrl:'removed'});
    main.isPlaying = true;
    await bgm.onMainPlaybackPlaying();
    await click('bgm-page-play');
    expect(native.url).toBe(one);
    expect(ui['bgm-dock-play'].title).toBe('BGM 일시정지');
    await click();
    expect(ui['bgm-page-play'].title).toBe('BGM 재생');
    ui['bgm-dock-volume'].input({target:{value:'23'}});
    expect(ui['bgm-volume'].value).toBe('23');
    ui['bgm-volume'].input({target:{value:'0'}});
    expect(ui['bgm-dock-value'].textContent).toBe('0');
    await click('bgm-dock-stop');
    expect(native.hasTrack).toBe(false);
  });

  it('disables playback with an empty playlist', async () => {
    await setup({}, []);
    expect(ui['bgm-dock-play'].disabled).toBe(true);
    expect(ui['bgm-dock'].dataset.mode).toBe('empty');
  });
});
