# 재생과 대기열

[코드 지도](../CODEMAP.md) · [곡 선택](../../src/js/player.js) · [이벤트 수신](../../src/js/events/backend.js) · [오디오 명령](../../src-tauri/src/audio_commands.rs)

## 오디오 출력 장치

[설정 화면](../../src/js/audio-output.js)에서 장치 ID를 선택하면 [출력 관리](../../src-tauri/src/audio_output.rs)가 새 장치의 렌더링 시작을 확인한 뒤 `app_config.json`의 `audio_output`에 ID와 이름을 저장한다. 값이 없거나 null이면 Windows 기본 출력을 따른다.

MR과 BGM은 48 kHz 스테레오 믹서를 공유한다. 활성 스트림만 믹서에서 샘플을 가져가고 rodio가 장치 형식으로 변환한다. 장치 전환 시 두 재생 큐와 재생 위치는 유지된다. 지정 장치를 잃으면 두 플레이어를 일시정지하고 진행 중이던 재생 요청을 무효화한다. `playback-status`의 `output-lost` 메시지는 일반 일시정지에 따른 BGM 재개를 차단한다.

## 곡을 선택하면

`events/controls/playback.js`에서 조작을 찾고 `player.js`의 `selectTrack`으로 이동한다. `ensurePlayableSongPath`와 메타데이터 보완, 가사 로드, MR 확인 중 다른 곡이 선택될 수 있다. `mySequence`와 `state.playbackSequence` 비교가 있는 지점과 새로 추가한 비동기 처리의 반환 시점을 확인한다.

피치·템포·보컬·볼륨 적용 뒤 `audio.js`의 `playTrack`이 `play_track`을 호출한다. `playNow`가 거짓이면 준비만 하는 경로도 있다. Rust 준비 단계의 `IS_PREPARING_PLAYBACK`과 JS의 `isLoading`, `playbackInvokePending`은 서로 다른 시점에 바뀐다.

`start_playback_progress_loop`가 보낸 위치를 `events/backend.js`에서 `targetProgressMs`로 저장하고 `updateProgressBar`가 `currentProgressMs`를 보간한다. 탐색 중에는 진행 이벤트 반영과 일부 종료·일시정지 처리를 건너뛴다.

## 곡이 바뀌는 조건

| 진입점 | [대기열](../../src/js/playback-queue.js) 처리 | 대기열 이동이 없을 때 |
| --- | --- | --- |
| 다음·이전 버튼 | `handleNextTrack` 또는 `handlePrevTrack` → `navigatePlaybackQueue` | `filteredTracks`가 있으면 화면 순서로 순환 |
| `playback-status`의 `finished` | `advanceQueueAfterFinished` → 신청 상태 갱신과 다음 곡 준비 | 현재 곡을 `playTrack(..., false)`로 다시 준비하고 0:00 표시 |

자연 종료 후 다음 신청곡이 있으면 원격 상태를 `playing`으로 바꾸는 요청을 보내고 로컬에서는 `playNow: false`로 곡을 준비한다. 수동 이동은 `playNow: true`를 넘긴다. 원격 상태만으로 실제 소리가 시작됐는지 판단하기 어렵다.

자연 종료 시 `bgm.js`의 `onMainPlaybackEndedOrStopped`에 `queueAdvanced`가 전달된다. BGM 자체 종료는 `bgm-status`와 `playNextAfterEnded`를 확인한다.

## 하단 BGM 제어

일시정지에서 복귀할 때 Rust의 `toggle_playback`은 `before_main_resume`에서 자동 전환이 켜진 경우 BGM 페이드아웃을 기다린다. 새 곡 시작 시 적용하는 3초 대기는 생략한다. 전환 중 다른 곡을 선택하거나 정지하면 이전 재생 요청을 취소한다.

[bgm.js](../../src/js/bgm.js)가 하단 재생바와 관리 화면의 재생 상태, 정지, 볼륨을 함께 관리한다. `bgm-settings`의 `pausedByUser`는 직접 일시정지한 상태를 보존한다. 정지하면 `currentUrl`과 재생 위치를 비우고 `lastUrl`을 다음 재생에 사용한다. 앱 초기화 시 저장된 currentUrl이 있으면 pausedByUser를 true로 설정한다. 사용자가 직접 재생하기 전까지 MR 종료로도 자동 복귀하지 않는다.

직접 재생은 bgm_play의 fadeIn을 켜고, 재개와 일시정지는 bgm_fade_resume과 bgm_fade_pause를 호출한다. 수동 페이드는 1.5초이며 자동 다음 곡과 정지에는 적용하지 않는다. MR에 따른 자동 대기는 메모리의 `bgmHeld`로 구분한다. 수동 조작과 출력 장치 분리는 예약된 자동 복귀를 취소한다. [BGM 명령](../../src-tauri/src/bgm_commands.rs)은 직접 조작 시 이전 페이드를 취소한다.

**회귀 확인** — 빠른 연속 선택, 끝부분 탐색, 신청곡이 있을 때와 없을 때의 자연 종료, 수동 다음 곡, BGM 자동 복귀를 각각 확인한다. 하단 제어 회귀 테스트는 `tests/bgm-dock.test.js`에 있다.

### BGM 수동 조작 검증

1. BGM 재생 중 앱을 종료하고 다시 연다. MR을 재생하고 정지해도 BGM은 대기해야 한다.
2. 하단 재생바에서 BGM을 재생한다. 저장 위치에서 시작하고 3초 대기 없이 약 1.5초 동안 설정 음량까지 올라가야 한다.
3. BGM 관리 화면에서 일시정지를 누른다. 약 1.5초 동안 소리가 작아진 뒤 재생 위치가 멈춰야 한다. 하단 재생바에서 다시 재생하면 그 위치부터 페이드인한다.
4. 정지 버튼으로 즉시 멈춘 뒤 다시 재생하면 마지막 곡의 처음부터 페이드인한다.

Windows에서 기본 출력 장치로 무음 샘플을 재생하는 `bgm_dock_transport` 테스트는 기본 검사에서 제외된다. `cargo test --manifest-path src-tauri/Cargo.toml -p tauri-app bgm_dock_transport -- --ignored`로 실행한다. 테스트 실행 파일이 `0xc0000139`로 시작에 실패하면 `TaskDialogIndirect`를 제공하는 Windows Common Controls v6 매니페스트가 테스트 실행 파일에 포함됐는지 확인한다.
