# pi-packages

[English](README.md) | **한국어**

[Pi 코딩 에이전트](https://pi.dev)용 확장과 라이브러리를 모아 둔 저장소입니다. 패키지마다 독립적으로 버전을 관리하고 npm에 배포합니다.

## 패키지

### Pi 확장

| 패키지 | 설명 |
| --- | --- |
| [`@buyong/pi-claude-bridge`](apps/pi-claude-bridge) | Claude Code와 Agent SDK를 통해 Pi에서 Claude 모델 사용 |
| [`@buyong/pi-devin`](apps/pi-devin) | Devin 모델용 비공식 공급자 |
| [`@buyong/pi-ollama-cloud`](apps/pi-ollama-cloud) | Ollama Cloud 공급자, 웹 도구, 사용량 조회 |
| [`@buyong/pi-refuseless`](apps/pi-refuseless) | API 키 로그인을 지원하는 Refuseless 모델 공급자 |
| [`@buyong/pi-hive`](apps/pi-hive) | Boost·Teamwork 작업 위임, Swarm 로컬 게시판, Learn 규칙·스킬 변경 검토 |
| [`@buyong/pi-audio-input`](apps/pi-audio-input) | GPT-6.3 Astra와 Gemini 모델의 오디오 입력 (Pi 1.10.0+) |
| [`@buyong/pi-background-exec`](apps/pi-background-exec) | 완료 시 에이전트를 깨우는 백그라운드 셸 작업과 Herdr 상태 연동 |
| [`@buyong/pi-mcp-adapter`](apps/pi-mcp-adapter) | 출력 한도 설정과 도구 `_meta`를 지원하는 MCP 어댑터 (Pi 1.4.0+) |
| [`@buyong/pi-codex`](apps/pi-codex/README.ko.md) | Codex 확장 6개와 `imagegen` 스킬을 묶은 패키지 (Pi 1.10.0+) |
| [`@buyong/pi-codex-auto-review`](apps/pi-codex-auto-review) | Codex의 "Approve for me"를 참고한 자동 실행 승인 검토 |
| [`@buyong/pi-codex-computer-use`](apps/pi-codex-computer-use) | Codex Desktop 런타임을 통한 Computer Use·Browser Use |
| [`@buyong/pi-codex-fast-mode`](apps/pi-codex-fast-mode) | OpenAI Fast·Ultrafast 서비스 등급 |
| [`@buyong/pi-codex-image-gen`](apps/pi-codex-image-gen) | Codex 호환 `image_gen` 도구와 `imagegen` 스킬 |
| [`@buyong/pi-codex-memory`](apps/pi-codex-memory) | Codex memory v2 추출·통합·조회 (Pi 1.4.0+) |
| [`@buyong/pi-codex-persistent`](apps/pi-codex-persistent/README.ko.md) | GPT-6.3 Astra 장기 작업용 `/persistent` 명령 (Pi 1.10.0+) |
| [`@buyong/pi-redact`](apps/pi-redact) | 도구 결과와 모델 요청의 인증 정보·개인 키 가림 |

### 라이브러리

npm에 배포하는 Node.js 라이브러리입니다(Pi 확장이 아님).

| 패키지 | 설명 |
| --- | --- |
| [`@buyong/redact`](packages/redact) | Node.js용 인증 정보·개인 키·선택적 PII 가림 라이브러리 |

## 설치

npm에서 원하는 Pi 확장을 설치합니다.

```sh
pi install npm:@buyong/pi-codex
```

이 모노레포의 개별 패키지는 `pi install git:`으로 설치할 수 없습니다. 요구 사항과 설정 방법은 각 패키지의 README를 참고하세요.

## 개발

Node.js 22.19 이상과 pnpm이 필요합니다.

```sh
pnpm install
pnpm build
pnpm check
pi -e ./apps/pi-ollama-cloud   # Pi에서 확장을 한 세션 동안 직접 로드
```

개발 규칙과 PR 절차는 [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md)를, CI와 배포 절차는 [docs/releasing.ko.md](docs/releasing.ko.md)를 참고하세요.

## 라이선스

저장소 루트는 [MIT License](LICENSE)를 따릅니다. 각 패키지는 자체 `LICENSE`(해당 시 `NOTICE` 포함)를 가집니다.

- **MIT:** `pi-claude-bridge`, `pi-devin`, `pi-hive`, `pi-mcp-adapter`, `pi-ollama-cloud`, `pi-refuseless`, `typescript-config`
- **Apache-2.0:** `pi-audio-input`, `pi-background-exec`, `pi-codex`, `pi-codex-auto-review`, `pi-codex-computer-use`, `pi-codex-fast-mode`, `pi-codex-image-gen`, `pi-codex-memory`, `pi-codex-persistent`, `pi-redact`, `redact`
