# @buyong/pi-codex-persistent

[English](README.md) | **한국어**

`/persistent on`을 켜면 GPT-6.3 Astra가 미완료 작업을 이어서 처리하고 결과를 검증하도록 Pi 프롬프트에 지침을 추가합니다. 기존 지침은 유지합니다. 백그라운드 서비스를 시작하거나 최종 답변 뒤에 모델을 다시 호출하지 않습니다.

## 사용하기

Node.js 22.19 이상과 Pi 1.10.0 이상이 필요합니다. `openai-codex` 또는 OpenAI API 키로 인증한 `openai`에서 `gpt-6.3-astra`를 선택하세요. Codex 번들에 이 확장이 포함되어 있으므로 둘 중 하나만 설치하세요.

저장소에서 직접 실행하려면 루트에서 `pnpm install`을 마친 뒤 다음 명령을 실행하세요.

```sh
pnpm --filter @buyong/pi-codex-persistent build
pi -e ./apps/pi-codex-persistent
```

게시된 버전을 쓰려면 대신 `pi install npm:@buyong/pi-codex-persistent`를 실행하고 Pi를 다시 시작하세요.

Pi의 `/model`에서 모델을 선택하고 아래 내용을 한 줄씩 입력하세요. 작업이 끝난 뒤에 모드를 끄세요.

```text
/persistent on
파일을 수정하지 말고 이 디렉터리의 변경 사항을 검토해 줘. 각 문제를 소스와 대조해서 확인된 문제만 알려 줘.
/persistent off
```

작업에는 공급자 사용량이 부과됩니다. 명령 자체는 모델을 호출하지 않습니다. `/persistent`만 입력하면 켜짐과 꺼짐을 전환합니다. 새 세션에서는 꺼져 있고, 세션을 이어가면 현재 분기에 저장한 설정을 복원합니다. 다른 모델의 추론 설정은 바꾸지 않습니다.

## 작업 시간과 중단

- **Codex:** Pi가 24시간 뒤를 마감 시각으로 정합니다. 12시간이 지나면 다음 요청에서 마감 시각을 갱신합니다. 모델은 `codex_clock`으로 현재 UTC 시각을 확인하고 `codex_sleep`으로 남은 시간 안에서 대기할 수 있습니다. 새 입력이 들어오면 대기를 중단합니다.
- **OpenAI API:** 고정 추론 수준 대신 [서버 시계와 24시간 기한](https://developers.openai.com/api/docs/guides/persistent-reasoning)을 요청합니다. 도구 호출 이후에도 같은 기한을 유지하며 확장이 자동으로 갱신하지 않습니다.

작업 중에는 Pi를 계속 실행하세요. 진행 중인 작업은 Esc로 중단합니다. 다음 작업부터 모드를 끄려면 `/persistent off`를 입력하세요. 마감 시각이 있어도 작업이 반드시 24시간 동안 실행되는 것은 아닙니다.
