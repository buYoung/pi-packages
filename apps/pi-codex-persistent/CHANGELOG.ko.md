# 변경 이력

## [Unreleased]

## [0.1.1] - 2026-12-27

### 새로워진 것

- GPT-6.3 Astra로 장시간 작업할 때 쓰는 `/persistent` 명령을 추가했습니다. 설정은 세션의 각 분기에 저장됩니다.
- Persistent 모드는 `openai-codex/gpt-6.3-astra`(Codex 로그인)와 `openai/gpt-6.3-astra`(OpenAI API 키)에서 동작합니다. 다른 모델에서 `/persistent on`을 실행하면 경고가 표시되고 모드는 꺼진 채로 유지됩니다.
- Codex에서는 작업마다 24시간 기한이 주어집니다. 12시간이 지나면 다음 모델 요청부터 Pi가 24시간 기한을 새로 설정합니다.
- OpenAI API에서는 서버가 정한 24시간 기한이 적용됩니다. 이 기한에는 도구를 기다린 시간도 포함되며 연장되지 않습니다.
- Codex에서 GPT-6.3 Astra는 `codex_clock`으로 현재 UTC 시각과 작업 기한을 확인하고, `codex_sleep`으로 최대 12시간까지 대기할 수 있습니다. 메시지를 보내면 대기가 중단됩니다.
- Codex에서 모델이 턴이 끝나지 않았다고 알리면 Pi가 작업을 자동으로 이어갑니다.
- `/persistent`는 `@buyong/pi-codex` 번들에 포함되어 있어 이 패키지를 따로 설치하지 않아도 됩니다.
