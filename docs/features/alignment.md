# 가사 정렬과 분석

[코드 지도](../CODEMAP.md) · [일괄 처리](../../src/js/alignment-queue.js) · [편집기](../../src/js/alignment-viewer.js) · [네이티브 처리](../../src-tauri/src/alignment.rs)

## 일괄 정렬

`enqueueAlignment` → `runQueue` → `processOne` 순으로 `state.alignmentQueue`를 처리한다. 진행률은 `ensureProgressListener`가 `alignment-progress`로 받는다.

1. LRC를 읽고 `parseLrc`와 `getSyncText`로 대상 줄을 찾는다. 텍스트가 없으면 `no-lyrics`, 텍스트가 있는 줄 중 시작과 끝이 모두 0인 줄이 없으면 이미 동기화된 것으로 처리한다.
2. `resolveAlignmentModels`가 언어에 맞는 모델을 찾는다. `run_forced_alignment`의 각 결과에서 `lines`를 모아 `mergeAlignmentResult`로 반영한다.
3. `extractMarkerLines`로 보컬 시작과 간주 마커를 보존하고 `encodeLrc` → `save_lrc_file`로 저장한다. [읽기 우선순위](lyrics.md)에 따라 다시 열어 확인한다.

## 편집기와 모델

`ForcedAlignmentViewer`는 파형 조회와 재생 이벤트 구독, LRC 저장을 담당한다. 팝업을 반복해서 열 때 기존 구독 해제를 확인한다. 키·BPM 분석은 `analyze_key_bpm` → `key_bpm.rs`로 이어진다. 모델 다운로드는 `events/controls/alignment-model.js`와 `alignment-model-download-progress`를 확인한다.

**회귀 확인** — `tests/alignment-model.test.js`를 확인한다. 빈 가사, 이미 정렬된 곡, 혼합 언어, 대기 항목 취소와 실행 항목 취소를 구분한다. `cancel_forced_alignment` 이후 다음 곡의 진행률과 저장 파일을 확인한다.
