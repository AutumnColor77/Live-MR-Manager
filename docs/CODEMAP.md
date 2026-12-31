# 기능별 코드 지도

증상에 맞는 행에서 시작한다. JS 경로는 [src/js](../src/js), Rust 경로는 [src-tauri/src](../src-tauri/src) 기준이다. 각 기능 문서 끝에 회귀 확인 항목이 있다.

| 작업 | 첫 진입점 | 이어서 확인할 곳 |
| --- | --- | --- |
| 시작 오류, 탭, 공통 UI | [main.js](../src/main.js) → `events/index.js` | [구조와 초기화](ARCHITECTURE.md) |
| 버튼, 모달, 입력 간격, 테마 | [공통 컴포넌트](../src/styles/components.css) · [모달](../src/styles/modals.css) | [UI 작성 기준](UI_GUIDELINES.md) |
| 곡 전환, 탐색, BGM | `player.js` → `events/backend.js` | [재생과 대기열](features/playback.md) |
| 곡 추가, 필터, 태그, 삭제 | `add-song-modal.js`, `ui/library.js` → `library.rs` | [라이브러리](features/library.md) |
| YouTube 검색·미리듣기 | `events/controls/youtube.js`, `youtube-search.js` | `model_commands.rs`, `audio_commands.rs`, `youtube.rs` |
| MR 작업, 모델, 캐시 | `events/controls/ai.js` → `model_commands.rs` | [음원 분리](features/separation.md) |
| 가사 표시, 전주 건너뛰기 | `lyric-drawer.js`, `lyrics.js` | [LRC와 시간 동기화](features/lyrics.md) |
| 가사 편집, 일괄 정렬, 키·BPM | `alignment-viewer.js`, `alignment-queue.js` | [정렬과 분석](features/alignment.md) |
| 로그인, 동기화, 신청곡 | `events/songbook-auth.js`, `songbook-sync.js`, `songbook-request-poller.js` | [노래책](features/songbook.md) |
| OBS, 가사 창, LAN | `events/controls/overlay.js` → `overlay_server.rs` | [오버레이](features/overlay.md) |
| 테마, 캐시 경로, 백업, 업데이트 | `events/controls/settings.js`, `settings-api.js` | [설정과 복구](features/settings.md) |

여러 기능이 얽히면 [데이터 흐름](DATA_FLOW.md)에서 상태가 바뀌는 지점을 찾는다. 호출 이름은 [IPC 목록](IPC_REFERENCE.md), 영속화는 [저장 구조](DATABASE.md), 알림은 [메시지 문서](NOTIFICATION_MESSAGES.md)를 참조한다. 검증 명령은 [개발 지침](../AGENTS.md)에 있다.
