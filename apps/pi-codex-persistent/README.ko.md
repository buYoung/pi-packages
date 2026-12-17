# @buyong/pi-codex-persistent

[English](README.md) | **한국어**

Persistent 모드에서는 GPT-6.3 Astra의 추론 수준 대신 작업 기한을 설정합니다. 작업 중에는 Pi를 열어 두세요.

## 설치

Pi 1.10.0 이상과 Node.js 22.19 이상이 필요합니다. `@buyong/pi-codex` 번들에 이미 `/persistent`가 있다면 이 단계는 건너뛰세요.

`pi install npm:@buyong/pi-codex-persistent`를 실행하고 Pi를 다시 시작하세요. 필요한 버전이 아직 npm에 없다면 [소스에서 실행](#소스에서-실행)하세요.

## Persistent 모드 사용하기

1. `/model`에서 `openai-codex/gpt-6.3-astra`(Codex 로그인) 또는 `openai/gpt-6.3-astra`(OpenAI API 키)를 선택하세요.
2. `/persistent on`을 입력하세요. Pi에 `Persistent mode on.`이 표시되면 작업을 요청하세요.

Codex에서 확인하려면 “`codex_clock`으로 현재 UTC 시각과 작업 마감 시각을 알려 줘”라고 요청하세요. 두 시각의 차이가 약 24시간이면 정상입니다.

Esc는 현재 작업을 중단하고, `/persistent off`는 다음 작업부터 모드를 끕니다. `/persistent`만으로도 모드를 켜고 끌 수 있습니다.

새 세션에서는 꺼져 있습니다. 세션을 이어가면 해당 분기의 마지막 설정을 복원합니다.

## 작업 기한

기본 기한은 24시간이지만 작업은 더 일찍 끝날 수 있습니다. 긴 작업은 구독 한도를 더 빨리 소진하거나 API 비용을 늘릴 수 있습니다.

- **Codex:** 12시간이 지나면 다음 모델 요청부터 다시 24시간을 계산합니다. 새 메시지를 보내면 `codex_sleep` 대기가 끝납니다.
- **OpenAI API:** [서버가 정한 기한](https://developers.openai.com/api/docs/guides/persistent-reasoning)에는 도구 대기 시간도 포함됩니다. 자동 연장은 없습니다.

## 소스에서 실행

저장소 루트에서 실행하세요.

```sh
pnpm install
pnpm --filter @buyong/pi-codex-persistent build
pi -e ./apps/pi-codex-persistent
```
