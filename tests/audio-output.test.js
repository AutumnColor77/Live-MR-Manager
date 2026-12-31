import { describe, expect, it } from 'vitest';
import { outputOptions, outputStatus } from '../src/js/audio-output.js';
import { invoke } from '../src/js/tauri-bridge.js';

describe('audio output settings', () => {
  it('keeps the system default separate from named endpoints with identical labels', () => {
    const options = outputOptions([{id:'a',name:'USB'}, {id:'b',name:'USB'}]);
    expect(options.map(o => o.value)).toEqual(['','a','b']);
    expect(options[1].label).not.toBe(options[2].label);
    expect(outputOptions([])[0].value).toBe('');
  });

  it('shows the pinned name while disconnected and the active format while connected', () => {
    const selected = {id:'a', name:'Headphones'};
    expect(outputStatus({selected,active:null})).toContain('Headphones 사용 불가');
    expect(outputStatus({selected:null,active:null})).toContain('다시 선택');
    expect(outputStatus({selected:null,active:{...selected,sampleRate:44100,channels:2}}))
      .toContain('Headphones · 44,100 Hz · 2채널');
  });

  it('keeps the active device on failed switch and restores default mode', async () => {
    const list = await invoke('list_audio_output_devices');
    const choose = deviceId => invoke('set_audio_output_device',{deviceId});
    const pinned = await choose(list[1].id);
    expect(pinned.active.id).toBe(list[1].id);
    await expect(choose('missing')).rejects.toThrow();
    expect(await invoke('get_audio_output_state')).toEqual(pinned);
    expect(await choose(null)).toMatchObject({selected:null,active:{isDefault:true}});
  });
});
