# Tauri 명령과 이벤트

[코드 지도](CODEMAP.md) · [등록부](../src-tauri/src/lib.rs) · [JS 브리지](../src/js/tauri-bridge.js) · [공유 타입](../src-tauri/src/types.rs)

## 명령

`generate_handler!`에 등록한 앱 명령을 구현 모듈별로 묶었다. 각 링크에서 함수명으로 검색하면 인자와 반환형을 확인할 수 있다. 플러그인 자체 명령은 별도다.

### [audio_output.rs](../src-tauri/src/audio_output.rs)

`list_audio_output_devices`는 ID, 이름, 샘플레이트, 채널 수, 기본 장치 여부를 반환한다. `get_audio_output_state`와 `set_audio_output_device({ deviceId })`는 선택 설정과 실제 출력 장치를 반환한다. `deviceId`가 null이면 Windows 기본 장치를 따른다. `audio-output-changed` 이벤트를 받으면 장치 목록과 상태를 다시 조회한다.

### [audio_commands.rs](../src-tauri/src/audio_commands.rs)

`get_model_settings`, `update_model_settings`, `play_track`, `toggle_playback`, `stop_playback`, `seek_to`, `set_pitch`, `set_tempo`, `set_volume`, `set_master_volume`, `set_vocal_balance`, `toggle_ai_feature`, `youtube_preview_audio`, `get_playback_state`, `get_ai_engine_status`, `get_alignment_sync_state`

### [bgm_commands.rs](../src-tauri/src/bgm_commands.rs)

`bgm_play`, `bgm_pause`, `bgm_resume`, `bgm_fade_resume`, `bgm_fade_pause`, `bgm_stop`, `bgm_set_volume`, `bgm_set_loop`, `bgm_set_auto_enabled`, `bgm_get_state`, `bgm_prepare`

`bgm_play`의 선택 인자 `fadeIn`은 기본값이 false다. true이면 재생 직전 음량을 0으로 설정하고 1.5초 동안 지정 음량으로 올린다.

### [model_commands.rs](../src-tauri/src/model_commands.rs)

`check_mr_separated`, `get_separation_info`, `delete_mr`, `start_mr_separation`, `youtube_metadata_fetcher`, `search_youtube`, `list_model_presets`, `list_all_models`, `list_custom_models`, `add_custom_model`, `remove_custom_model`, `check_ai_runtime`, `check_model_ready`, `download_ai_model`, `cancel_separation`, `set_broadcast_mode`, `get_mr_cache_format`, `set_mr_cache_format`, `delete_ai_model`, `get_gpu_recommendation`, `get_active_separations`

### [library.rs](../src-tauri/src/library.rs)

`get_audio_metadata`, `save_library`, `load_library`, `get_songs`, `get_categories`, `get_genres`, `get_track_count`, `add_category`, `delete_category`, `delete_song`, `map_track_to_categories`, `update_song_metadata`

### [system.rs](../src-tauri/src/system.rs)

`get_audio_devices`, `open_cache_folder`, `get_app_paths`, `export_backup`, `import_backup`, `export_library_spreadsheet`, `import_library_spreadsheet`, `pick_audio_files`, `remote_js_log`

### [rescue.rs](../src-tauri/src/rescue.rs)

`run_cache_rescue`, `run_local_rescue`

### [key_bpm.rs](../src-tauri/src/key_bpm.rs)

`analyze_key_bpm`

### [alignment.rs](../src-tauri/src/alignment.rs)

`get_separated_audio_list`, `run_forced_alignment`, `cancel_forced_alignment`, `read_audio_file`, `apply_alignment_tuning`, `get_waveform_summary`, `get_model_list`, `save_lrc_file`, `load_lrc_file`, `list_alignment_models`, `download_alignment_model`, `cancel_alignment_model_download`, `delete_alignment_model`

### [updater.rs](../src-tauri/src/updater.rs)

`check_for_app_update`, `peek_app_update`, `open_app_update_page`

### [metadata_fetcher.rs](../src-tauri/src/metadata_fetcher.rs)

`search_track_metadata`, `fetch_and_process_tags`, `init_metadata_context`, `get_unclassified_tags`, `update_custom_dictionary`, `sync_dictionary_to_db`

### [overlay_server.rs](../src-tauri/src/overlay_server.rs)

`update_overlay_state`, `update_overlay_queue`, `update_overlay_style`, `update_overlay_lyrics`, `update_overlay_lyrics_full`, `get_overlay_state`, `get_lan_addresses`

### [cache_settings.rs](../src-tauri/src/cache_settings.rs)

`get_mr_cache_path_info`, `check_mr_cache_path`, `set_mr_cache_path`, `pick_mr_cache_folder`, `get_overlay_lan_setting`, `set_overlay_lan_setting`

### [songbook_auth.rs](../src-tauri/src/songbook_auth.rs)

`get_songbook_auth`, `begin_songbook_oauth`, `set_songbook_user`, `clear_songbook_auth`

### [songbook_sync.rs](../src-tauri/src/songbook_sync.rs)

`songbook_links`, `songbook_commit`

### [songbook_api.rs](../src-tauri/src/songbook_api.rs)

`songbook_http`

## 이벤트

아래 JS 파일은 `src/js/` 기준이다. Rust의 문자열 리터럴 `emit`과 JS의 `listen`을 대조했다. Tauri 이벤트와 외부 브라우저의 WebSocket 전송은 별개다.

| 이름 | 발행 모듈 | 수신 위치 또는 용도 |
| --- | --- | --- |
| `playback-status` | audio_commands, model_commands | events/backend.js, alignment-viewer.js, youtube-search.js. `status`, `message` 확인 |
| `playback-progress` | audio_commands | events/backend.js, lyric-drawer.js, alignment-viewer.js. `positionMs`, `durationMs` |
| `bgm-status` | bgm_commands | bgm.js |
| `separation-progress` | separation/task, model_commands, youtube | events/backend.js의 경로별 작업 표시 |
| `model-download-progress` | model_manager | events/backend.js |
| `custom-model-download-progress` | model_commands | events/controls/custom-models.js |
| `alignment-progress` | alignment | alignment-queue.js |
| `alignment-model-download-progress` | alignment | alignment-viewer.js, events/controls/alignment-model.js |
| `youtube-download-progress` | youtube | alignment-viewer.js |
| `overlay-state-update` | overlay_server | src/overlay-info.html, src/overlay-queue.html |
| `songbook-auth-changed`, `songbook-auth-error` | songbook_auth | events/songbook-auth.js |
| `app-update-available` | updater | update-check.js |
| `library-meloming-purged` | library | events/backend.js |
| `sys-log`, `youtube-download-finished` | audio_player, youtube 순 | 직접 연결된 JS `listen`은 확인되지 않음 |
| `tauri://drag-drop` | Tauri | events/backend.js |
| `ai_model_status_update` | 앱 Rust 코드에서 동일 이름의 직접 발행 미확인 | events/backend.js |

## 변경 확인

1. Rust 함수, `lib.rs` 등록, JS 호출부, 브리지 모의 응답을 함께 확인한다. 예를 들어 `load_lrc_file`의 JS 인자는 `audioPath`, Rust 인자는 `audio_path`다. 별도 구조체의 필드명은 해당 `serde` 속성을 확인한다.
2. 이벤트 변경 시 다른 창과 동적 import도 검색한다. 한 이벤트를 여러 화면에서 받으므로 단일 수신부만 확인하면 누락될 수 있다.
3. 저장소 루트에서 다음 검색으로 실제 등록·발행·수신 지점을 찾는다. 여러 줄 호출은 함수명 주변까지 읽는다.

```powershell
rg -n -A 100 'generate_handler!' src-tauri/src/lib.rs
rg -n '\.emit(_to)?\(' src-tauri/src
rg -n '\b(invoke|listen)\(' src -g '!**/libs/**'
```
