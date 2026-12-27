# 변경 이력

## [Unreleased]

## [0.8.3] - 2026-12-27

### 달라진 것

- `/persistent on`을 켜면 Pi가 GPT-6.3 Astra에 추가 질문에 답한 뒤 남은 작업으로 돌아가고, 끝내기 전에 요청받은 일을 모두 마쳤는지 확인하도록 지시합니다.
- Codex에서 Persistent 모드로 작업하는 동안 모델에 현재 시각을 알려 줍니다.
- Codex에서 `codex_sleep`으로 한 번에 기다리는 시간이 최대 12시간으로 줄었습니다.

### 해결된 것

- Codex에서 모델이 도구를 호출하지 않고 아직 턴이 끝나지 않았다고 알려도 Persistent 모드가 멈추지 않습니다.

## [0.8.2] - 2026-12-26

### 새로워진 것

- Fast Mode가 지원하는 Hive 작업자 모델에도 선택한 속도를 적용합니다. 부모 세션의 상태는 바뀌지 않습니다.

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.12.0을 사용합니다.

### 해결된 것

- Memory를 끄면 모델에서 메모리 도구와 지침, 이전 메모리 호출과 결과를 숨깁니다. 저장된 기록은 삭제하지 않습니다.

## [0.8.1] - 2026-12-23

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.11.0을 사용합니다.

## [0.8.0] - 2026-12-21

### 새로워진 것

- 번들에 `@buyong/pi-codex-persistent`를 추가했습니다. Pi 1.10.0 이상에서 GPT-6.3 Astra를 선택한 뒤 `/persistent on`으로 켤 수 있습니다.

## [0.7.8] - 2026-12-12

### 새로워진 것

- Auto Review가 MCP 도구에서 고른 **Allow for this session**을 Pi 세션과 함께 저장합니다. 같은 세션을 이어가거나 다시 불러와도 다시 묻지 않습니다(포함된 `@buyong/pi-codex-auto-review`).

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.10.0을 사용합니다.
- 모델 카탈로그를 읽지 못할 때 쓰는 Fast 모드 내장 목록에 `openai-codex`의 `gpt-6.3-astra`를 추가했습니다(포함된 `@buyong/pi-codex-fast-mode`).

## [0.7.7] - 2026-12-10

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.9.0을 사용합니다.

## [0.7.6] - 2026-12-06

### 달라진 것

- Auto Review 패키지에 테스트 증거를 검증하는 테스트 전용 코드를 더 이상 넣지 않습니다(포함된 `@buyong/pi-codex-auto-review`).

### 해결된 것

- 기타 버그 수정(포함된 `@buyong/pi-codex-computer-use`, `@buyong/pi-codex-image-gen`, `@buyong/pi-codex-memory`).

## [0.7.5] - 2026-12-04

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.8.0을 사용합니다.

## [0.7.4] - 2026-11-28

### 새로워진 것

- 이미지 설정 파일에 `"gif": true`를 넣으면 이미지 생성이 간단한 애니메이션 GIF를 만듭니다(포함된 `@buyong/pi-codex-image-gen`).
- Auto Review의 `.rules` 파일에서 Codex `rust-v0.172.0`의 `prefix_rule(..., canonical_matching=True)`를 쓸 수 있습니다(포함된 `@buyong/pi-codex-auto-review`).

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.7.0을 사용합니다.
- Pi 1.6.1 이상에서는 프로그램 상태(OSC 7501)를 표시하는 터미널에 Auto Review와 Computer Use 승인 대화상자를 권한 대기로 알립니다.
- Auto Review가 Codex `rust-v0.172.0`의 Guardian 정책을 따릅니다. 이전 버전에서 저장한 허용 규칙은 다시 묻습니다(포함된 `@buyong/pi-codex-auto-review`).
- 모델 카탈로그를 읽지 못할 때 쓰는 Fast 모드 내장 목록에 `openai-codex`의 `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`를 추가했습니다(포함된 `@buyong/pi-codex-fast-mode`).
- 모델 카탈로그를 읽지 못할 때 쓰는 Fast 모드 내장 목록에서 Codex가 없앤 `gpt-5.4`를 뺐습니다(포함된 `@buyong/pi-codex-fast-mode`).

### 해결된 것

- Codex Desktop 26.1120 이후에도 Browser Use가 `The browser access host is unavailable`로 실패하지 않습니다.

## [0.7.2] - 2026-11-21

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.6.0을 사용합니다.

## [0.7.1] - 2026-11-17

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.5.2를 사용하며, 메모리 확장이 `typebox` peer 의존성 없이 일반 JSON Schema로 도구 스키마를 선언합니다.

## [0.7.0] - 2026-11-11

### 새로워진 것

- `/codex-memory-settings`의 **Stop a model call after**로 기억 요청이나 요약 요청 하나가 실행될 수 있는 시간을 정합니다. 기본값은 10분입니다(포함된 `@buyong/pi-codex-memory` 0.3.0).

### 달라진 것

- **호환성이 깨지는 변경:** 기억 DB 버전이 2로 오르며, 이전 버전의 메모리 확장은 이 DB를 열지 못합니다. 업데이트한 뒤 열린 Pi 세션을 모두 다시 시작하거나 각 세션에서 `/reload`를 실행하세요(포함된 `@buyong/pi-codex-memory` 0.3.0).
- 모델 호출 한 번에 담기지 않는 긴 대화를 compaction 지점에서 구간으로 나누고, 구간마다 기억을 따로 만듭니다(포함된 `@buyong/pi-codex-memory` 0.3.0).

### 해결된 것

- 스크린샷이 많은 긴 대화처럼 16 MiB를 넘는 세션 파일도 기억이 되고, 요약이 모델 호출 한 번에 들어가는 기억만이 아니라 모든 기억을 반영합니다(포함된 `@buyong/pi-codex-memory` 0.3.0).

## [0.6.5] - 2026-11-10

### 새로워진 것

- `/codex-memory`의 **Memory model**과 **Summary model**에서 추론 강도도 고르고, **Use current Pi model**은 Pi 세션의 추론 강도를 따릅니다(포함된 `@buyong/pi-codex-memory` 0.2.0).

### 달라진 것

- 쓰이지 않은 기억이 요약을 비우지 않고 다음 요약 갱신 때 빠지며, 요약을 보고 인용한 답도 기억 사용으로 칩니다(포함된 `@buyong/pi-codex-memory` 0.2.0).

## [0.6.4] - 2026-11-07

### 달라진 것

- Computer Use가 `@earendil-works/pi-mcp` 1.5.0을 사용합니다(포함된 `@buyong/pi-codex-computer-use` 0.3.3).

## [0.6.3] - 2026-11-06

### 해결된 것

- 최신 Codex Desktop 빌드에서 Computer Use가 네이티브 서비스에 다시 연결됩니다(포함된 `@buyong/pi-codex-computer-use` 0.3.2).

## [0.6.2] - 2026-11-02

### 달라진 것

- `/codex-imagen`, `image_gen` 호출·결과 줄과 그 오류 메시지를 영어로 보여 줍니다(포함된 `@buyong/pi-codex-image-gen` 0.3.3).

## [0.6.1] - 2026-11-02

### 새로워진 것

- Pi 1.5.0 이상에서는 이 패키지를 업데이트한 뒤 무엇이 바뀌었는지 보여 줍니다.

### 달라진 것

- 패키지 크기가 약 60% 줄었습니다. 함께 담는 구성 요소와 그 의존성에 Pi가 불러오는 파일만 넣고, 타입 정의, 소스맵, README, 문서는 넣지 않습니다.

## [0.6.0] - 2026-10-29

### 새로워진 것

- Computer Use가 켜져 있으면 `/computer-use-check`가 임시 런타임으로 네이티브 서비스에 접속해 앱 목록을 한 번 조회합니다. 앱을 조작하거나 세션의 서버를 건드리지 않습니다.

### 달라진 것

- Auto Review 0.8.0, Computer Use 0.3.0, Memory 0.1.1을 포함합니다.

### 해결된 것

- Auto Review가 다른 MCP 확장과 함께 MCP 서버를 두 번 시작하거나 `/mcp`를 중복 등록하던 문제를 해결했습니다. 서버 연결은 호스트의 MCP 지원이 맡고, Auto Review는 Pi의 `tool_call` 훅에서 호출을 검토합니다.
- Browser Use 작업이 `The browser access host is unavailable`로 더는 실패하지 않습니다. 런타임 승인 대화상자는 그대로 동작합니다.

### 제거된 것

- Auto Review의 내장 MCP 설정을 없앴습니다. `createGuardExtension()`은 이제 MCP 검토를 끄는 `mcp: false`만 받습니다. MCP 연결에는 Pi 내장 지원이나 pi-mcp-adapter 같은 대체 확장이 필요합니다.
- Auto Review가 MCP 승인 요청(`elicitation/create`)에 답하거나 검토한 입력을 전송 단계에서 묶던 기능을 없앴습니다. Auto Review보다 나중에 로드한 확장은 검토 뒤에 MCP 입력을 바꿀 수 있습니다.

## [0.5.0] - 2026-10-28

### 새로워진 것

- `/codex-memory` 관리, 범위별 조회와 선택적으로 켜는 자동 생성을 갖춘 Codex memory v2를 포함합니다(`@buyong/pi-codex-memory` 0.1.0). Pi 1.4.0 이상과 Node.js 22.19 이상이 필요합니다.
- Fast·Ultrafast 지원 여부를 OpenAI Codex 모델 카탈로그로 정하므로, `gpt-6.1-terra` 같은 모델을 확장 업데이트 없이 선택할 수 있습니다(포함된 `@buyong/pi-codex-fast-mode` 0.5.0).

### 달라진 것

- 통합 패키지에 들어 있는 메모리 확장이 Pi 1.4.0 API를 사용하므로, 통합 패키지는 이제 Pi 1.4.0 이상이 필요합니다(기존 1.0.0 이상). 나머지 구성 요소의 호환성 기준은 그대로입니다.

## [0.4.1] - 2026-10-21

### 달라진 것

- README에 설치 후 `pi list`가 표시하는 결과를 적었고, 함께 담긴 구성 요소에도 고친 문서가 들어갑니다.

## [0.4.0] - 2026-10-21

### 새로워진 것

- 자동 검토가 Pi의 Windows `powershell` 도구를 `bash`처럼 보호합니다(포함된 `@buyong/pi-codex-auto-review` 0.7.0).
- `/codex-fast session`으로 저장 설정을 바꾸지 않고 현재 세션의 속도만 덮어쓸 수 있습니다(포함된 `@buyong/pi-codex-fast-mode` 0.4.0).
- `image_gen` 호출이 클릭할 수 있는 저장 경로와 함께 간단한 요약을 보여 주고, 생성된 이미지를 클릭하면 터미널 높이에 맞게 확대됩니다(포함된 `@buyong/pi-codex-image-gen` 0.3.0).

### 달라진 것

- Computer Use가 세션 시작이 아니라 처음 도구를 호출할 때 `cua_repl` 서버를 시작합니다. Computer Use를 쓰지 않는 세션과 하위 에이전트는 서버를 띄워 두지 않습니다(포함된 `@buyong/pi-codex-computer-use` 0.2.0).
- 이미지 생성이 큰 백엔드 응답에 상한을 두고, 비어 있거나 잘못된 이미지 데이터를 오류로 반환하며, 로컬 참조를 읽을 때 취소를 반영합니다.
- JSON에서 끝나지 않은 개인 키 시작 표식이 반복되거나, 의료 행정번호 탐지를 켠 상태에서 공백이 긴 비일치 입력이 와도 자동 검토의 가림이 느려지지 않습니다(포함된 `@buyong/redact` 0.1.4).

### 해결된 것

- 자동 검토가 Windows 경로 형식과 대소문자·유니코드 정규화 차이에도 보호 경로를 계속 거부하고, 일시적인 실패 뒤 검토 요청을 다시 보내며, 실행 중인 다른 Pi 세션이 저장한 규칙과 승인을 유지합니다.
- Computer Use가 크기 제한을 넘는 MCP 응답을 무한히 기다리지 않고 오류로 끝내며, 예기치 않은 서버 종료와 시작 실패를 표시합니다.
- 여러 Pi 세션이 설정을 동시에 저장해도 Fast 모드가 다른 모델의 변경을 잃지 않습니다.

## [0.3.3] - 2026-10-20

### 달라진 것

- 자동 검토의 보호 CLI와 SDK가 Pi 1.0.0 이상에서 시작합니다(포함된 `@buyong/pi-codex-auto-review` 0.6.0). 1.0.0·1.1.0이 아닌 Pi 버전도 더는 `UNSUPPORTED_PI`로 실패하지 않으며, 1.0.0 미만은 계속 거부합니다.
- 소스 코드, 이슈, 릴리스 노트를 [pi-packages](https://github.com/buYoung/pi-packages) 저장소로 옮겼습니다.
