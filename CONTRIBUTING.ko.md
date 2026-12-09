# pi-packages 기여 가이드

[English](CONTRIBUTING.md) | **한국어**

`pi-packages`에 관심을 가져 주셔서 감사합니다. 이 저장소는 독립적으로 버전을 관리하는 Pi 확장(`apps/*`)과 공용 패키지(`packages/*`)를 함께 개발하는 pnpm + Turborepo 모노레포입니다.

## 시작하기 전에

- 중복 작업을 줄이기 위해 기존 [이슈](https://github.com/buYoung/pi-packages/issues)와 [PR](https://github.com/buYoung/pi-packages/pulls)을 먼저 확인해 주세요.
- 규모가 큰 변경이나 새 기능은 구현 전에 이슈를 열어 방향과 범위를 먼저 논의해 주세요.
- 가능하면 PR 하나에 한 가지 변경이나 한 패키지만 담아 주세요.

## 개발 환경

Node.js 22.19 이상과 pnpm([`package.json`](package.json)의 `packageManager` 참고)이 필요합니다.

```bash
pnpm install
```

### 자주 쓰는 명령어

```bash
pnpm check                                       # 전체 패키지 typecheck·lint 실행 (필요한 워크스페이스 의존성 먼저 빌드)
pnpm build                                       # dist/를 배포하는 패키지 빌드 (pi-codex 계열, pi-devin, pi-redact, redact)
pnpm format                                      # Biome으로 지원 파일 포맷
pnpm --filter <package> run --if-present test:unit
pi -e ./apps/<folder>                            # Pi에서 앱을 한 세션 동안 직접 로드
```

개별 패키지의 스크립트를 직접 실행할 때, 다른 워크스페이스 패키지에 의존한다면 의존 패키지를 먼저 빌드하세요(예: `pi-codex-auto-review`, `pi-codex-memory`, `pi-redact`는 빌드된 `@buyong/redact`를 사용합니다).

```bash
pnpm --filter "<package>..." run --if-present build
```

컴파일된 `dist/`를 배포하는 패키지(`pi-codex` 계열, `pi-devin`, `pi-redact`, `packages/redact`)는 테스트하거나 Pi에서 로드하기 전에 빌드해야 합니다.

## 저장소 규칙

- **패키지별 안내:** 수정하는 패키지의 `README.md`(있다면 `AGENTS.md` 포함)에서 패키지별 규칙과 검증 방법을 확인하세요.
- **Pi 호스트 의존성:** Pi 호스트 패키지(`@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `@sinclair/typebox`)는 필요 시 `peerDependencies`(`"*"`)와 `devDependencies`(워크스페이스 catalog)에 선언하며, `dependencies`에는 절대 넣지 않습니다.
- **공유 상태:** Pi는 설치된 패키지마다 별도의 모듈 루트로 로드하므로, `packages/` 코드는 앱 간 모듈 수준 공유 상태에 의존하지 않습니다.
- **문자열과 주석:** Pi 패키지 코드의 사용자 메시지, UI 문구, 오류, CLI 출력, 주석은 영어로 작성합니다(한국어 처리 데이터·테스트 입력은 예외).
- **버전과 변경 이력:** 버전 올리기와 배포는 유지보수자가 `pnpm release`로 진행합니다. `package.json` 버전은 직접 올리지 말아 주세요. 변경 이력(`CHANGELOG.md`, `CHANGELOG.ko.md`) 작성은 요청이 없는 한 선택 사항입니다.

## PR 올리기

1. `main`에서 브랜치를 분기해 이슈나 기능에 맞게 변경 범위를 유지합니다.
2. 패키지에 테스트가 있다면 동작 변경이나 버그 수정에 맞는 테스트를 추가하거나 갱신합니다.
3. `pnpm check`와 변경한 패키지의 `test:unit`(그리고 `dist/`를 배포하는 패키지라면 `build`)을 실행합니다.
4. `main`을 대상으로 PR을 열고, 관련 이슈(예: `Fixes #123`)와 검증 내용을 간단히 적어 주세요.

공통 CI(`.github/workflows/pi-packages.yml`)가 변경된 모든 공개 패키지의 빌드, 패키징, 린트, 타입 검사, 단위 테스트를 자동으로 실행합니다.
