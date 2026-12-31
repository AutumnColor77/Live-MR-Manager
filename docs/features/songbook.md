# 노래책 로그인·동기화·신청곡

[코드 지도](../CODEMAP.md) · [서버 연동과 스키마](../SONGBOOK_INTEGRATION.md) · [동기화 구현](../../src/js/songbook-sync.js)

## 로그인과 통신

`events/songbook-auth.js`와 `songbook_auth.rs`를 함께 본다. `begin_songbook_oauth` 이후 `handle_deep_link_urls`와 `poll_desktop_handoff` 두 경로를 확인한다. UI 갱신은 `songbook-auth-changed`, 실패 표시는 `songbook-auth-error`에서 시작한다. [songbook-api.js](../../src/js/songbook-api.js)의 브라우저 `fetch`와 데스크톱 `songbook_http`는 실행 경로가 다르다.

## 동기화 버튼

1. runSyncFromUi가 중복 실행을 차단한다. syncChannel은 로그인과 채널을 확인한 뒤 로컬 곡, 연결 정보, 웹 목록을 읽는다.
2. [비교 로직](../../src/js/songbook-plan.js)에서 validateCatalog가 v2와 채널을 검사하고 planSync가 연결 ID, 등록 요청 ID, 플레이스홀더, 영상 ID와 제목·가수 후보를 대조한다. compareFields는 각 필드의 마지막 성공 값과 현재 값을 비교한다.
3. batchWriter가 최대 20개씩 PUT 요청을 묶는다. 등록 요청 ID는 로컬 UUID다. 수정에는 expectedRevision을 전달한다. 성공한 곡은 songbook_commit에서 로컬 버전을 검사한 뒤 편집과 연결 정보를 함께 저장한다.
4. [확인 창](../../src/js/songbook-report.js)의 선택을 적용하기 전에 목록을 다시 조회한다. 이전 버전의 삭제 키에는 채널 정보가 없어 사용자 선택 없이 웹에 반영하지 않는다.

## 신청곡

[폴러](../../src/js/songbook-request-poller.js)의 `pollOnce`가 상태와 목록을 함께 조회해 `syncPlaybackQueueFromRequests`를 호출한다. `maybeAutoPlayFromRemote`의 `lastAutoPlayRequestId`로 같은 요청의 반복 재생을 점검한다. 신청 상태 변경은 `songbook-requests-api.js`의 `patchRequestStatus`와 [재생 대기열](playback.md)을 함께 본다.

**회귀 확인** — `tests/songbook-sync.test.js`를 확인한다. 테스트 채널에서 웹 전용 곡, 삭제 후 재추가, Push 성공 후 Pull 실패와 재시도, 같은 신청 ID의 반복 수신을 확인한다.
