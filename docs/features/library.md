# 라이브러리와 곡 편집

[코드 지도](../CODEMAP.md) · [곡 추가](../../src/js/add-song-modal.js) · [목록 UI](../../src/js/ui/library.js) · [DB 저장](../DATABASE.md)

- 로컬 파일은 `pickLocalFile`과 `loadFilePath`, YouTube는 `fetchYoutubeMeta`에서 초안을 준비한다. `submitAdd`와 여러 파일을 처리하는 `addExtraLocalFiles`를 함께 확인한다. `saveLibrary(state.songLibrary)`에서 `save_library`로 이어진다.
- 목록 조회는 `library.rs`의 `load_library`와 `get_songs_internal`을 확인한다. 기존 연동 전용 곡 정리와 `library-meloming-purged` 알림도 `load_library` 경로에 있다. 단순 재조회인 `get_songs`와 구분한다.
- 검색·분류는 [library-filters.js](../../src/js/library-filters.js), 화면 적용은 `getFilteredSongs`와 `renderLibrary`, 개별 카드는 `addSongCard`에서 확인한다. 화면 순서가 [다음·이전 곡](playback.md)에 영향을 준다.
- 삭제는 `performDeleteSong` → `deleteSongFromDb` → `delete_song`으로 이어진다. 현재 채널과 연결된 곡은 삭제와 같은 트랜잭션에서 [노래책](songbook.md) 삭제 기록을 남긴다. MR 캐시 삭제 명령은 `delete_mr`이다.
- 다중 선택 작업은 `requestBatchAlignment`와 `requestBatchSongbookQueue`에서 갈라진다. 신청곡 등록은 `library-songbook-queue.js`의 `addLibrarySongsToRequests`에서 원격 곡 ID를 찾는다.

**회귀 확인** — `tests/library-filters.test.js`와 `tests/youtube-utils.test.js`를 확인한다. 앱에서는 같은 곡 재추가, 복수 태그·카테고리 편집 후 재시작, 필터 적용 중 삭제와 선택 해제를 점검한다.
