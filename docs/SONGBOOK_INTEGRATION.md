# Live MR Songbook 연동 (Pull / Push / 원격 재생)

앱 헤더 닉네임 메뉴(v0.7.4):

- **운영페이지** → `/c/{slug}/admin`
- **노래책페이지** → `/c/{slug}`
- **로그아웃**

로그인 후 헤더에는 **프로필 사진·닉네임**(또는 채널명)이 표시됩니다.

## OAuth (데스크톱 로그인)

앱 헤더/신청목록의 Google·네이버 버튼으로만 시작합니다.

1. `begin_songbook_oauth`가 nonce(`state`)와 Songbook base URL을 Settings DB에 저장합니다(약 180초).
2. 브라우저는 `desktop-connect` URL에 그 `state`를 실어 엽니다.
3. 딥링크 콜백 `live-mr-manager://oauth/callback?code=…`에서 pending state를 소비합니다. 콜백에 `state`가 있으면 반드시 일치해야 하고, Songbook이 `state`를 생략하면 로그인 창이 열려 있는 동안만 허용합니다.
4. 앱은 `POST /api/auth/desktop-exchange`로 일회용 `code` **또는** 로그인 시작 때 만든 `state`를 세션 토큰과 교환합니다. 딥링크에 세션 토큰(`?token=`)은 쓰지 않습니다. 브라우저가 커스텀 프로토콜을 막아도 앱이 `state`로 폴링해 로그인을 끝냅니다.
5. 앱에서 로그인을 시작하지 않은 딥링크, 만료된 요청, 불일치 `state`, 만료·재사용된 `code`는 거절됩니다.
6. 로그에는 `code`/`token`을 마스킹합니다 (`redact_oauth_url_for_log`).

구현: [`src-tauri/src/songbook_auth.rs`](../src-tauri/src/songbook_auth.rs), [`src-tauri/crates/lmrm-logic/src/oauth.rs`](../src-tauri/crates/lmrm-logic/src/oauth.rs).

라이브러리에서 **신청목록에 추가**는 시청자 신청 API(`POST /api/c/:slug/requests`)를 씁니다. 곡은 동기화로 노래책에 있어야 합니다.

## 채널이 없을 때 (v0.7.9)

앱은 `POST /api/me/channels`로 채널을 만들지 않습니다.

- 동기화, 설정·신청목록의 **채널 만들기**, 계정 메뉴에서 채널이 없으면 확인 모달(버튼 **Songbook 열기**)을 띄웁니다.
- 확인하면 `https://www.livemrsongbook.com/me`를 열고, 「브라우저에서 채널을 만든 뒤 다시 동기화해 주세요.」만 안내합니다.
- 취소하면 토스트 없이 닫습니다. 재생 URL 조회(`lookupSongbookPlayableUrl`)는 브라우저를 열지 않습니다.

## 동기화 v2

헤더와 설정에서 같은 동기화 버튼을 사용한다. [곡 매칭과 변경 비교](../src/js/songbook-plan.js), [SQLite 연결 기록](../src-tauri/src/songbook_sync.rs)을 함께 확인한다. 새 앱은 관리자 목록에서 syncVersion 2와 channelId를 확인해야 쓰기를 시작한다.

- 로컬 UUID와 웹 곡 ID의 연결은 채널별로 관리한다. 자동 매칭이 불확실하면 곡별 확인으로 넘긴다.
- UUID가 바뀌어도 삭제 기록이 없고 마지막 동기화에 성공한 공개 곡은 이전 로컬 제목·가수와 현재 후보가 일대일로 일치하면 연결을 복구한다. 이전 영상 ID와 충돌하거나 후보가 여러 개면 확인을 요청한다. 마지막 성공 값을 기준으로 변경을 비교하고, 저장에 성공할 때만 새 UUID로 연결을 옮긴다.
- 마지막 성공 시점과 비교해 양쪽의 독립적 수정을 합친다. 같은 필드의 충돌은 사용자 선택 전까지 보류한다. 로컬 경로와 재생 설정은 웹에 전송하지 않는다.
- 앱에서 명시적으로 삭제한 연결만 숨긴다. 원격에만 있는 활성 곡은 가져온다. 원격 영구 삭제는 앱에서 호출하지 않는다.
- 웹 관리자 목록은 비공개 곡도 포함한다. PUT /api/c/:slug/admin/songs/sync 응답 results의 순서와 각 status를 확인한다. 409는 다시 비교해야 하며 단순 재시도로 덮어쓰지 않는다.

## 재생 가능 URL 해석 (2026-09)

[`youtube-utils.js`](../src/js/youtube-utils.js) · [`player.js`](../src/js/player.js) · [`songbook-sync.js`](../src/js/songbook-sync.js)

- `resolvePlayableAudioPath`: `originalUrl`/`original_url`/`karaoke_url` 등 + scheme-less 유튜브 URL(`youtu.be/...`) 정규화. **YouTube 호스트만** 재생·다운로드합니다.
- `songbook:song:{id}`에 재생 URL이 없으면 Songbook 관리자 목록에서 다시 조회한다. 다른 카드가 같은 URL을 경로로 쓰면 기존 고유 경로를 유지하고 재생과 MR·가사 조회에 URL을 사용한다. 대기열에서는 로컬 UUID로 두 카드를 구분한다.
- Songbook에 URL이 **전혀 없으면** 재생 불가 → 토스트: 「이 곡은 웹에서 가져온 정보만 있습니다. 유튜브 URL이 없어 재생할 수 없습니다.」

## 웹 Admin 「재생」 → 앱 재생

앱 시작, 재로그인, 채널 전환 후 첫 조회에 성공하면 목록과 배지를 갱신하고 기존 재생 신청 ID만 기억한다. 이후 새로 재생 상태가 된 신청만 앱에서 자동 재생한다.

웹은 `PATCH status=playing`만 수행. 앱 [`songbook-request-poller.js`](../src/js/songbook-request-poller.js)가 약 4초마다 `nowPlaying`을 보고:

- 새 request id면 `findLibrarySong` → `playQueueItem` (`patchPlaying: false`)
- 플레이스홀더/`songbook:` path면 토스트만
- 이미 같은 곡 재생 중이면 스킵

## Songbook 스키마

- `songs.original_url` — 마이그레이션 `0018_song_original_url.sql`
- 배포: `npm run db:migrate:remote` 후 `npm run deploy`

- v2는 웹 저장소의 0022_song_sync.sql 적용 후 서버와 웹 관리 화면을 먼저 배포한다. 구형 앱의 제목 기반 요청에는 v2 보호가 적용되지 않는다.
