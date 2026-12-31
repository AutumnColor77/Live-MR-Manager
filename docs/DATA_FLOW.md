# 상태와 데이터 흐름

[코드 지도](CODEMAP.md) · [IPC](IPC_REFERENCE.md) · [저장 구조](DATABASE.md)

| 증상 | 상태가 전달되는 순서 | 먼저 비교할 값 |
| --- | --- | --- |
| 저장한 곡이 안 보임 | `load_library` → `state.songLibrary` → `getFilteredSongs` → `renderLibrary` | DB의 `path`, 메모리의 곡 목록, 화면 필터 |
| 곡 전환 후 이전 곡 표시 | `selectTrack` → 비동기 메타데이터·가사·MR 확인 → `play_track` → `playback-status` | `playbackSequence`, `currentTrack.path`, `ignoreStalePlaybackEvents` |
| 진행 막대와 가사 불일치 | Rust `playback-progress` → `events/backend.js`와 `lyric-drawer.js`에서 각각 수신 | 이벤트의 `positionMs`, 보간한 `currentProgressMs`, LRC 초 단위 시간 |
| 재시작 후 분리 작업 표시 이상 | `get_active_separations` → 경로별 스냅샷 보완 → `state.activeTasks` | 실제 실행 경로와 로컬 표시 정보 |
| 신청곡과 OBS 순서 불일치 | `pollOnce` → `syncPlaybackQueueFromRequests` → `state.playbackQueue` → `pushOverlayQueuePreview` | 채널, 신청 ID, 곡 경로, 대기열 표시 설정 |
| 동기화 후 편집 내용 불일치 | runSyncFromUi → syncChannel → planSync → compareFields → songbook_commit | 채널 ID, 로컬 UUID, 웹 ID와 revision, 양쪽 기준값 |

## 작업 완료의 기준

- `start_mr_separation`은 작업을 등록하고 반환한다. [분리](features/separation.md) 완료 여부는 경로별 진행 이벤트로 판단한다.
- [가사 정렬](features/alignment.md)은 JS가 한 항목씩 처리한다. 추론 반환 후 LRC 저장이 별도로 진행되므로 저장 실패도 확인한다.
- [재생](features/playback.md)의 자연 종료와 사용자의 다음 곡 조작은 서로 다른 함수로 들어간다. [노래책](features/songbook.md) 상태 변경과 BGM 전환도 확인한다.
