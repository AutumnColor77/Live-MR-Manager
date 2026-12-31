# MR 분리와 모델

[코드 지도](../CODEMAP.md) · [명령](../../src-tauri/src/model_commands.rs) · [작업 실행](../../src-tauri/src/separation/task.rs) · [모델 정책](../MODEL_LICENSING.md)

1. `events/controls/ai.js`, `separation-mode-modal.js`에서 선택한 옵션을 `audio.js`의 `startMrSeparation`까지 추적한다. `start_mr_separation`은 지정 모델 ID를 검증한 뒤 `SeparationTask`를 비동기로 실행한다.
2. `SeparationTask::run`은 `AI_QUEUE_LOCK`으로 작업을 순차 처리한다. 명시적 `model_override`와 `read_active_model_id` 기본 설정을 구분한다. 엔진 초기화는 `WaveformRemover::new_with_params`, 실제 분리는 `execute_separation`에서 찾는다.
3. 모델 목록과 준비 상태는 `model_manager.rs`, 사용자 모델은 `custom_models.rs`, 결과 인코딩과 캐시 형식은 `mr_encode.rs`, `mr_cache.rs`를 확인한다. 결과 정보는 `write_separation_info`, 파일 존재 판정은 `mr_separated_files_exist`로 추적한다.
4. `events/backend.js`는 `separation-progress`를 경로별 `state.activeTasks`에 반영한다. YouTube 준비 단계도 같은 이벤트를 보낸다. 재연결 시 `get_active_separations` 결과와 `readActiveTasksSnapshot`을 비교한다. [가사 정렬](alignment.md)은 별도 JS 대기열이다.

**회귀 확인** — 두 곡 등록 후 대기 중인 곡과 실행 중인 곡을 각각 취소해 본다. `cancel_separation` 이후 배지와 작업 목록, 재시도 결과, [캐시 경로](settings.md) 변경 후 기존 분리 파일 인식을 확인한다.
