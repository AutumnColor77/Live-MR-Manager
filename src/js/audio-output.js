import { invoke, listen } from './tauri-bridge.js';
import { showNotification } from './utils.js';

let sequence = 0;
let switching = false;
let warned = false;

export function outputOptions(devices) {
  const counts = new Map();
  return [{ value: '', label: 'Windows 기본 장치' }, ...devices.map(d => {
    const count = (counts.get(d.name) || 0) + 1;
    counts.set(d.name, count);
    const duplicate = devices.some(other => other.id !== d.id && other.name === d.name);
    const label = d.name + (duplicate ? ' (' + count + ')' : '');
    return { value: d.id, label };
  })];
}

export function outputStatus({ selected, active }) {
  if (!active) return (selected?.name || 'Windows 기본 장치') + ' 사용 불가 · 출력 장치를 다시 선택해 주세요.';
  return '현재 출력 · ' + active.name + ' · ' + active.sampleRate.toLocaleString('ko-KR') + ' Hz · ' + active.channels + '채널';
}

export async function refreshAudioOutput() {
  const dropdown = document.getElementById('audio-output-dropdown');
  if (!dropdown || switching) return;
  const current = ++sequence;
  const status = document.getElementById('audio-output-status');
  try {
    const [devices, state] = await Promise.all([
      invoke('list_audio_output_devices'), invoke('get_audio_output_state'),
    ]);
    if (current !== sequence) return;
    const options = outputOptions(devices);
    const id = state.selected?.id ?? '';
    const text = dropdown.querySelector('.selected-text');
    text.textContent = options.find(o => o.value === id)?.label ?? state.selected?.name;
    text.title = text.textContent;
    dropdown.querySelector('input').value = id;
    dropdown.querySelector('.select-options').replaceChildren(...options.map(({ value, label }) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'option-item';
      item.classList.toggle('selected', !!state.active && value === id);
      item.textContent = label;
      item.dataset.value = value;
      return item;
    }));
    status.textContent = outputStatus(state);
    status.dataset.blocked = String(!state.active);
    if (!state.active && !warned) showNotification(status.textContent, 'warning');
    warned = !state.active;
  } catch {
    if (current === sequence) status.textContent = '출력 장치를 확인하지 못했습니다. 새로고침해 주세요.';
  }
}

export function initAudioOutput() {
  const dropdown = document.getElementById('audio-output-dropdown');
  if (!dropdown || dropdown.dataset.bound) return;
  dropdown.dataset.bound = '1';
  const refresh = document.getElementById('audio-output-refresh');
  refresh.onclick = refreshAudioOutput;
  dropdown.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      dropdown.classList.remove('active');
      dropdown.querySelector('.select-trigger').focus();
    }
  });
  dropdown.querySelector('input').onchange = async e => {
    if (switching) return;
    switching = true;
    sequence++;
    dropdown.inert = refresh.disabled = true;
    document.getElementById('audio-output-status').textContent = '출력 장치 전환 중…';
    try {
      await invoke('set_audio_output_device', { deviceId: e.target.value || null });
    } catch (err) {
      showNotification(String(err?.message || err), 'error');
    } finally {
      switching = false;
      dropdown.inert = refresh.disabled = false;
      await refreshAudioOutput();
    }
  };
  void listen('audio-output-changed', refreshAudioOutput).then(refreshAudioOutput);
}
