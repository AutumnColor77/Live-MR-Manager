# OBS 오버레이와 가사 창

[코드 지도](../CODEMAP.md) · [서버](../../src-tauri/src/overlay_server.rs) · [브라우저 공통 코드](../../src/js/overlay/shared.js)

`start_overlay_server`가 WebSocket 14201을 먼저 열고 HTTP 14202를 연다. 첫 바인딩이 실패하면 HTTP 시작 전 반환한다. 페이지가 보이는데 내용이 멈춘 경우 WebSocket 연결과 `broadcast_overlay_state` 호출을 확인한다.

| HTTP 경로 | 화면 | 상태 입력 |
| --- | --- | --- |
| `/` 또는 `/overlay-info` | [곡 정보](../../src/overlay-info.html) | `player.js`, `events/backend.js` → `update_overlay_state` |
| `/queue` 또는 `/overlay-queue` | [대기열](../../src/overlay-queue.html) | `playback-queue.js` → `update_overlay_queue` |
| `/lyrics` 또는 `/overlay-lyrics` | [가사](../../src/overlay-lyrics.html) | `lyric-drawer.js` → `update_overlay_lyrics` |
| `/lyrics-view` | [가사 창](../../src/lyrics-view.html) | 전체 줄 `update_overlay_lyrics_full`과 현재 인덱스 |

`events/controls/overlay.js`와 `overlay-api.js`가 스타일과 LAN 설정을 다룬다. 서버는 `OverlayState`를 갱신해 WebSocket과 앱의 `overlay-state-update`로 전달한다. 로컬 썸네일 누락은 `ensure_thumbnail_data_uri`의 경로·파일 검사부터 확인한다.

**회귀 확인** — 기본 주소 `http://127.0.0.1:14202/`에서 곡 변경, 마커가 있는 가사, 빈 대기열, 새로고침 후 상태를 확인한다. LAN 허용은 재시작 후 바인딩을 `127.0.0.1`에서 `0.0.0.0`으로 바꾸므로 설정값과 실제 접속 범위를 구분한다.
