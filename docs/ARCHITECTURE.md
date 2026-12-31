# 구조와 초기화

[코드 지도](CODEMAP.md) · [개발 환경과 기술 스택](../README.md)

## 창이 열릴 때

1. [lib.rs](../src-tauri/src/lib.rs)의 `setup`이 메인 창과 `AppPaths`를 등록한다. `APP_PATHS` 설정 후 지연 초기화되는 `DB`에 접근하고 MR 캐시 포맷을 복원한다.
2. 재생 진행 루프, 오버레이 서버, 업데이트 검사기를 시작한다. 데스크톱에서는 시작 시 받은 URL과 이후 열린 딥 링크를 모두 `songbook_auth::handle_deep_link_urls`로 넘긴다. FFmpeg 준비는 백그라운드 작업이다.
3. [index.html](../src/index.html)이 [main.js](../src/main.js)를 모듈로 불러온다. `initApp`에서 테마 적용, 메타데이터 초기화와 사전 동기화, `loadLibrary` 결과의 `state.songLibrary` 할당, `initAllEvents` 호출 순서를 확인한다.
4. [initAllEvents](../src/js/events/index.js)는 컨트롤과 모달, 노래책 화면을 연결하고 BGM을 동적 로드한다. 신청곡 폴러 초기화를 기다린 뒤 `setupBackendListeners`를 호출한다. `initApp`은 `initAllEvents()`를 기다리지 않으므로 초기 화면이 보여도 이벤트 구독이 끝났다고 가정할 수 없다.

## 수정 위치

- DOM 참조는 `src/js/ui/elements.js`, 공통 표시 요소는 `ui/components.js`, 탭 전환은 `events/navigation.js`, 조작 등록은 `events/controls/index.js`에서 찾는다. 모달 표시와 클릭 처리는 `ui/modals.js`와 `events/modals.js`를 함께 확인한다.
- 화면 상태는 [state.js](../src/js/state.js)에 모인다. 직접 import가 보이지 않는 콜백은 [app-context.js](../src/js/app-context.js)의 `registerAppHandler`와 `callAppHandler` 양쪽에서 같은 이름을 검색한다.
- [브리지](../src/js/tauri-bridge.js)가 `window.__TAURI__` 유무로 실행 환경을 선택한다. 모의 `invoke`는 일부 명령만 응답하며 기본값은 `null`이다. 빈 라이브러리나 로그인 전 화면 확인과 실제 저장·오디오 검증을 구분한다.
- Rust 명령 등록은 `lib.rs`, 공유 자료형은 `types.rs`, 경로와 DB는 `state.rs`가 담당한다. Tauri에 의존하지 않는 입력 검증, URL 처리, 버전 비교는 [lmrm-logic](../src-tauri/crates/lmrm-logic/src/lib.rs)을 확인한다. [리뷰 규칙](../.github/ai-review-rules.md)도 함께 적용한다.
