# 배포 가이드

[English](releasing.md) | **한국어**

`pi-packages` 공개 패키지의 공통 CI와 배포 절차입니다.

## 공통 CI

[`.github/workflows/pi-packages.yml`](../.github/workflows/pi-packages.yml)이 공개 패키지의 CI와 npm 배포를 담당합니다. 공개 패키지는 `pi` 매니페스트가 있는 비공개가 아닌 `apps/*` 패키지와, 비공개가 아닌 `packages/*` 패키지(현재 `@buyong/redact`)입니다.

- PR과 `main` push에서 변경된 공개 패키지마다 빌드, 패키징, 린트, 타입 검사, 단위 테스트를 실행합니다.
- 잠금 파일, 워크스페이스 catalog, 공용 코드, 공통 검사 설정, 워크플로가 바뀌면 모든 공개 패키지를 검증합니다.
- `pi-codex-auto-review`에 영향을 주는 변경(또는 `pi-codex` 배포)은 macOS·Windows 검사를 추가로 실행하며, `pi-ollama-cloud` 변경은 최신 Pi 호환성 검사를 추가로 실행합니다.
- `pnpm release`처럼 `main` 커밋에 패키지 배포 태그가 함께 push되면 태그 실행이 해당 패키지를 검증하므로 `main` 실행에서는 건너뜁니다.
- 수동(`workflow_dispatch`) 실행은 검증만 수행하며 배포하지 않습니다.

## 배포 전 확인

- `origin/main`을 추적하는 `main` 브랜치에서 추적 파일과 Git index가 깨끗한 상태로 배포합니다.
- `package.json`의 `repository.url`이 `buYoung/pi-packages`를 가리켜야 하며, npm Trusted Publisher가 `buYoung/pi-packages`와 워크플로 `pi-packages.yml`로 설정되어 있어야 합니다.
- 의존 패키지를 먼저 배포합니다.
  - `@buyong/redact` → `@buyong/pi-codex-auto-review`, `@buyong/pi-codex-memory`, `@buyong/pi-redact`
  - 변경된 Codex 구성 요소 → `@buyong/pi-codex`
- 누락된 변경 이력 초안을 자동으로 작성하려면 로그인된 Claude Code의 `claude` CLI가 필요합니다. CLI가 없거나 초안 작성에 실패하면 기존 변경 이력 파일을 그대로 두며, 두 파일의 미배포 절 짝이 이미 맞을 때만 배포를 이어 갈 수 있습니다.

## 배포 절차

1. 저장소 루트에서 `pnpm release`를 실행하고 패키지를 고릅니다.
2. `claude -p`(Sonnet, medium effort)가 직전 배포 태그 이후 커밋으로 빠진 변경 이력 초안을 만들고, 확인 후 `CHANGELOG.md`와 `CHANGELOG.ko.md`의 미배포 절에 추가합니다. 사용자에게 보이는 변경이 없고 두 미배포 절이 비어 있으면 `### Fixed`에 `Other bug fixes`(`### 해결된 것`에 `기타 버그 수정`)를 제안합니다.
3. 두 파일의 미배포 절 짝이 맞아야 버전을 고를 수 있습니다. 모든 항목은 `### New`, `### Improved`, `### Fixed`, `### Removed`(`### 새로워진 것`, `### 달라진 것`, `### 해결된 것`, `### 제거된 것`) 아래에 있어야 하며, 두 파일의 하위 절 구성과 항목 수가 같아야 합니다.
4. 버전을 고른 뒤 커밋, 태그, push를 하나씩 확인합니다. 취소하면 남은 단계는 멈추고 이미 바뀐 로컬 상태는 남습니다.

터미널 없이 미리 확인하려면 다음 명령을 사용합니다.

```bash
pnpm release:dry-run --app <폴더명> --version <버전|patch|minor|...>
```

`<폴더명>`에는 `pi-codex`, `redact`처럼 패키지 디렉터리 이름을 넣습니다. 파일·Git·원격을 바꾸지 않고 `ready`, `blockers`, 실행할 Git 명령을 JSON으로 출력합니다. `--checks`를 붙이면 배포 전 검사도 함께 실행합니다.

공통 배포 스크립트는 [`scripts/release/`](../scripts/release/)에, 패키지별 설정은 각 패키지의 `.release-it.json`에 있습니다.

## 배포 태그

`<폴더명>-v<버전>` 태그를 push하면 해당 패키지 하나만 검증·패키징·배포합니다. 태그 이름에 폴더명을 쓰므로 `apps/`와 `packages/` 전체에서 폴더명이 겹치면 안 됩니다.

배포에는 다음이 필요합니다.

- 태그와 일치하는 `package.json` 버전
- `CHANGELOG.md`와 `CHANGELOG.ko.md`의 해당 버전 항목(GitHub Release 본문에 두 언어가 함께 들어감)
- 위와 일치하는 `repository.url` 및 npm Trusted Publisher 설정

## 패키지별 참고 사항

- **Codex 패키지와 `@buyong/redact`:** 컴파일된 `dist/`를 배포합니다. `@buyong/pi-codex`는 배포 태그 시점의 작업 공간 코드로 5개 구성 확장을 `bundleDependencies`로 묶으며, CI에서는 `pnpm pack --config.node-linker=hoisted`로 패키징합니다. 바뀐 구성 요소를 `@buyong/pi-codex`보다 먼저 배포하고, `@buyong/redact`를 npm에서 설치하는 패키지보다 먼저 배포하세요(필요한 버전이 npm에 없으면 `pnpm release`와 dry-run이 멈춥니다).
- **`@buyong/pi-claude-bridge`:** 자동 upstream 동기화가 없습니다. 원본 변경 반영은 [upstream 갱신 가이드](../apps/pi-claude-bridge/docs/upstream.md)를 참고하세요.
- **`@buyong/pi-ollama-cloud`:** 생성 데이터 갱신과 배포는 [유지보수 가이드](../apps/pi-ollama-cloud/docs/maintaining.md)를 참고하세요.
