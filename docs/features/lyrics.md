# 가사 표시와 전주 건너뛰기

[코드 지도](../CODEMAP.md) · [LRC 파서](../../src/js/lrc-parser.js) · [가사 패널](../../src/js/lyric-drawer.js) · [파일 처리](../../src-tauri/src/alignment.rs)

## 가사가 없거나 다른 파일이 열릴 때

`lyrics.js`의 `loadLyricsForTrack` → `load_lrc_file` → `read_lrc_content` 순으로 확인한다. `lrc_search_paths`는 다음 순서로 후보를 만든다.

- URL은 `youtube_url_variants`의 각 주소를 인코딩한 분리 폴더에서 `lyric.lrc`, `vocal.lrc` 순으로 찾는다.
- 로컬은 원본과 같은 이름의 `.lrc`, 경로 기반 캐시, 정규화한 경로의 캐시, 원본 폴더의 `lyric.lrc`와 `vocal.lrc` 순이다.

목록의 동기화 상태는 `classify_lyric_sync_status`가 파일 앞부분과 수정 시각 캐시로 판정한다. 전체 내용이 열리는지와 배지 판정은 별도로 확인한다.

## 시간이 맞지 않을 때

`parseLrc`로 만든 구간과 `parseMarkers`의 보컬 시작·간주 정보를 구분한다. `player.js`의 자동 전주 건너뛰기는 `autoSkipIntro`와 `lyrics.js`의 `getIntroSkipTarget`을 확인한다. `syncLyricsWithTime`은 가사 표시를 담당한다. [오버레이](overlay.md)에 전체 줄을 보내는 시점과 현재 줄을 갱신하는 시점도 비교한다.

**회귀 확인** — `tests/parse-lrc.test.js`, `tests/lrc-parser-markers-triplets.test.js`를 확인한다. 가사가 없는 곡으로 전환, 간주 전후 탐색, [재정렬](alignment.md) 후 마커 보존을 점검한다.
