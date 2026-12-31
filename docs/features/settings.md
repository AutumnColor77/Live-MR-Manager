# 설정·백업·복구

[코드 지도](../CODEMAP.md) · [설정 조작](../../src/js/events/controls/settings.js) · [설정 API](../../src/js/settings-api.js) · [저장 구조](../DATABASE.md)

## 변경한 설정이 되돌아올 때

- 테마는 `src/main.js`의 `initTheme` → `applyTheme`에서 `themeMode`를 처리한다. 볼륨과 보기 옵션은 `state.js`의 초기값과 컨트롤의 저장 코드를 대조한다.
- MR 포맷은 `applyMrCacheFormat`, `getMrCacheFormat`과 Rust `mr_cache.rs`의 `set_format`, `load_persisted_format`을 따라간다. WebView 값과 SQLite `Settings.mr_cache_format` 키를 비교한다.
- [캐시 경로](../../src-tauri/src/cache_settings.rs)는 폴더 선택 → `check_mr_cache_path` → `set_mr_cache_path` 순이다. 선택한 폴더 아래 `separated` 쓰기 검사를 거쳐 설정을 저장한다. 기존 파일은 자동 이동하지 않는다. `null`은 사용자 경로를 해제한다.
- 시작 시 `AppPaths::from_handle`이 지정 경로를 만들 수 없으면 기본 경로를 사용한다. `get_mr_cache_path_info`로 설정과 실행 경로를 비교한다. 호출마다 `AppPaths`를 다시 만드는 코드와 시작 시 등록한 경로를 쓰는 코드가 있어 재시작 전후 결과를 구분한다.

## 데이터 이동과 업데이트

[system.rs](../../src-tauri/src/system.rs)의 `export_backup`은 곡 목록을 JSON으로 내보낸다. 설정·모델·음원 파일은 포함되지 않는다. `import_backup`은 가져오기 직전의 경로 집합에 없는 곡을 기존 목록에 추가하고 `save_library_internal`로 저장한다. 같은 경로의 기존 곡은 유지한다.

스프레드시트 변환은 `spreadsheet.rs`, 캐시·로컬 복구는 `rescue.rs`에서 확인한다. 업데이트 자동 알림은 `updater.rs` → `app-update-available` → `update-check.js`, 수동 확인은 `checkForAppUpdate`에서 시작한다.

**회귀 확인** — 테스트 데이터에서 같은 JSON을 두 번 가져온 후 곡 수와 메타데이터를 비교한다. 폴더 선택 취소, 접근 불가 경로, 기본 경로 복귀, 재시작 후 포맷과 경로를 점검한다.
