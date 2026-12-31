# 저장 구조와 호환성

[코드 지도](CODEMAP.md) · [초기화와 마이그레이션](../src-tauri/src/state.rs) · [곡 읽기·쓰기](../src-tauri/src/library.rs)

## 저장 위치

`AppPaths::from_handle`이 Tauri `app_local_data_dir()`를 루트로 사용한다. `library.db`, `app_config.json`, `models/`, `temp/`, `cache/`가 이 루트를 기준으로 정해진다. 분리 결과는 기본 `cache/separated/` 또는 사용자 지정 폴더 아래 `separated/`에 둔다.

| 저장소 | 내용 | 변경 시 함께 확인할 곳 |
| --- | --- | --- |
| `Tracks` | `id` 기본 키, `path` 고유·필수, `title` 필수, 재생 설정과 메타데이터 | [SongMetadata](../src-tauri/src/types.rs), `get_songs_internal`, `save_library_internal` |
| `Genres` | `Tracks.genre_id`가 참조하는 장르 | 이름으로 조회·추가하는 저장 로직 |
| `Categories`, `Track_Category_Map` | 곡별 복수 카테고리 | `map_track_to_categories`, `curation_category` |
| `Tags`, `Track_Tag_Map` | 곡별 복수 태그 | `metadata_fetcher.rs`, 검색·필터 |
| `Settings` | 키·값, 활성 모델과 노래책 인증 정보 등 | `songbook_auth.rs`, `mr_cache.rs`. 진단 자료에 토큰을 포함하지 않는다 |
| `CustomModels` | 사용자 모델 등록 정보 | [custom_models.rs](../src-tauri/src/custom_models.rs)의 별도 테이블 생성 |
| `app_config.json` | `mr_separated_path`, `overlay_allow_lan` | [설정](features/settings.md), 앱 재시작 시 실제 경로와 바인딩 |
| WebView `localStorage` | 테마, 마스터 볼륨, 필터, 작업 표시 스냅샷 등 | [state.js](../src/js/state.js)와 기능별 저장 코드 |

## 곡 수정 시 주의점

저장 시 write_songs가 path 기준 UPSERT로 기존 ID를 유지한다. local_uuid가 같은 곡은 같은 트랜잭션에서 경로를 변경한다. 다른 UUID가 대상 경로를 사용 중이면 저장을 취소한다. 태그와 카테고리는 전달된 경우에만 재작성한다.

[동기화 DB](../src-tauri/src/songbook_sync.rs)의 init이 기존 곡에 local_uuid와 local_version을 부여한다. SongbookSyncMap은 채널별 로컬 UUID와 웹 ID에 각각 유일성을 부여하고 양쪽 기준값과 원격 revision을 보관한다. SongbookDeletions는 명시적 삭제를 기록한다. 곡 행이 사라져도 이 두 테이블은 남는다. JSON 백업에 로컬 UUID는 포함되며 채널 연결 기록은 포함되지 않는다.

`categories`가 있으면 첫 항목을 다듬어 `curation_category`로 쓴다. 빈 배열은 이 값을 비우며, 필드 자체가 없을 때는 기존 입력의 `curation_category`를 사용한다.

## 스키마 변경 확인 순서

1. `init_db`의 최초 생성문, `PRAGMA table_info(Tracks)`, 구형 `category` → `genre_id` 재생성 분기와 후속 `ADD COLUMN`을 함께 확인한다. 키·BPM, 난이도, 링크, 이전 연동 및 동기화 열은 생성문만 보면 빠진다.
2. 읽기 SELECT, 저장 열과 값의 순서, JS 직렬화, [노래책 병합](features/songbook.md), JSON과 스프레드시트 변환까지 추적한다. 새 필드는 최초 삽입과 기존 행 갱신 양쪽의 저장 SQL에 반영한다.
3. 빈 DB와 이전 버전 DB 복사본에서 각각 두 번 시작하고 같은 곡을 두 번 저장한다. 경로별 곡 수, 장르·태그·카테고리, 새 필드, 기존 필드와 재시작 결과를 비교한다. [JSON 백업](features/settings.md)의 범위는 곡 목록이다.
