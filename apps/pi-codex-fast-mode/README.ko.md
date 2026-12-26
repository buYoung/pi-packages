# @buyong/pi-codex-fast-mode

[English](README.md) | **한국어**

모델이나 엔드포인트를 바꾸지 않고 OpenAI 요청에 Standard, Fast 또는 Ultrafast를 지정합니다. **세션 속도 → 모델별 속도 → 전체 속도** 순으로 적용합니다.

서버가 실제로 적용한 등급은 요청과 다를 수 있습니다. 응답이 `default`여도 선택은 유지됩니다. 속도와 과금은 별도로 확인하세요. 자세한 내용은 OpenAI의 [Fast](https://developers.openai.com/api/docs/guides/fast-mode)·[Ultrafast](https://developers.openai.com/api/docs/guides/ultrafast-mode) 안내를 참고하세요.

## 요구 사항

Node.js 22.19 이상, Pi 1.0.0 이상, [지원 모델](#지원-모델과-요청-값)에 대한 접근 권한이 필요합니다.

## 빠른 시작

`@buyong/pi-codex`에는 Fast Mode가 포함돼 있습니다. 단독으로 설치할 때만 다음 명령을 실행하세요.

```sh
pi install npm:@buyong/pi-codex-fast-mode
pi list
pi
```

1. `/model`에서 Fast를 지원하는 모델을 고르세요.
2. 설정을 저장하지 않고 시험하려면 `/codex-fast session fast`를 실행하세요.
3. 다음과 같이 짧은 요청을 보내세요.

```text
Reply with READY only. Do not use tools.
```

`/codex-fast status`를 실행하세요. 지원하는 요청이라면 **Request enabled**가 표시되고 **Last payload injection**에 `priority`가 나옵니다. 저장한 설정으로 돌아가려면 `/codex-fast session clear`를 실행하세요.

## 등급 선택

`/codex-fast`에서 세션, 모델 또는 전체 속도를 바꿀 수 있습니다. 모델 목록에는 `/scoped-models`에서 선택한 지원 모델이 나옵니다. 범위를 지정하지 않으면 사용 가능한 지원 모델이 모두 나옵니다. 범위를 바꾼 뒤에는 선택창을 다시 여세요. 목록에서 숨겨진 모델의 설정은 유지됩니다.

- **↑/↓**로 행을, **←/→** 또는 **Tab/Shift+Tab**으로 속도를 고릅니다. `×`는 선택할 수 없는 속도, `global`은 전체 속도를 따르는 모델을 나타냅니다.
- **Enter**로 적용하고, **R**로 세션이나 모델별 설정을 해제합니다. **Esc**로 닫으면 적용하지 않은 변경은 취소됩니다.

RPC 모드에서는 범위를 먼저 선택한 뒤 속도를 고릅니다. 인자가 있는 명령은 UI 없이도 동작합니다. 변경은 진행 중인 작업이 끝나면 적용됩니다.

`<속도>`에는 `standard`, `fast`, `ultrafast` 중 하나를 입력하세요.

| 명령 | 동작 |
| --- | --- |
| `/codex-fast session <속도>` | 현재 세션에만 적용 |
| `/codex-fast session clear` | 세션 속도 해제 |
| `/codex-fast speed <속도>` | 모델별 설정을 유지하고 전체 속도 변경 |
| `/codex-fast model <provider/id> <속도>` | 해당 모델이 지원하는 속도로 변경 |
| `/codex-fast model <provider/id> inherit` | 해당 모델에 전체 속도 적용 |
| `/codex-fast on` / `off` | 전체 속도를 Fast / Standard로 변경 |
| `/codex-fast fast on` / `fast off` | 전체 속도를 Fast로 변경하거나 Fast일 때만 해제 |
| `/codex-fast ultrafast on` / `ultrafast off` | 전체 속도를 Ultrafast로 변경하거나 Ultrafast일 때만 해제 |
| `/codex-fast status` | 모델 호출 없이 현재 설정과 마지막 요청 변경 내역 확인 |

모델 ID는 `openai-codex/gpt-6.1-sol`처럼 공급자까지 입력하세요. Pi를 `--fast`로 시작하면 전체 속도를 임시로 Fast로 지정합니다. 모델별 설정은 여전히 우선합니다.

세션 속도는 모델을 바꿔도 유지되며 하단에 `· session`으로 표시됩니다. Pi를 종료하거나 `/new`, `/resume`, `/fork`, `/reload`를 실행하면 해제됩니다. 선택한 속도를 모델이 지원하지 않으면 설정은 유지하되 요청은 바꾸지 않습니다.

## 설정과 저장

| 위치 | 경로 |
| --- | --- |
| 전역 | `<agentDir>/codex-fast-mode/settings.json` |
| 프로젝트 | `<cwd>/.pi/codex-fast-mode/settings.json` |

에이전트 디렉터리는 기본적으로 `~/.pi/agent`이며 `PI_CODING_AGENT_DIR`로 바꿀 수 있습니다. 프로젝트 설정 파일이 있으면 그곳에, 없으면 전역 파일에 저장합니다. 세션 속도는 저장하지 않습니다.

```json
{
  "serviceTier": "standard",
  "modelServiceTiers": {
    "openai-codex/gpt-6.1-sol": "ultrafast",
    "openai-codex/gpt-6-astra": "fast"
  },
  "persistState": true,
  "notifyOnModelSwitch": true
}
```

| 설정 | 기본값 | 동작 |
| --- | --- | --- |
| `serviceTier` | `"standard"` | 전체 속도: `standard`, `fast` 또는 `ultrafast` |
| `modelServiceTiers` | `{}` | `provider/id`별 속도. `null`이면 전체 속도를 따릅니다. |
| `persistState` | `true` | `false`면 변경 내용을 메모리에만 유지합니다. |
| `notifyOnModelSwitch` | `true` | 모델 전환으로 적용 여부가 바뀌면 알립니다. |
| `supportedModels` | 없음 | Fast 카탈로그와 내장 목록 대신 사용할 모델 ID 목록입니다. `[]`는 Fast만 끕니다. |

같은 설정이나 모델 ID에는 프로젝트 값이 우선합니다. 전역 파일의 모델별 설정도 프로젝트의 전체 속도보다 우선합니다. 전체 속도를 따르려면 프로젝트 파일에서 해당 모델의 값을 `null`로 지정하세요.

파일을 직접 편집한 후에는 `/reload`를 실행하세요. 설정을 읽지 못하면 기본값으로 시작하고 변경 내용을 메모리에만 유지합니다. 저장에 실패하면 이전 선택을 복원합니다.

## 지원 모델과 요청 값

세션 시작 시 OpenAI 카탈로그에서 `priority`(Fast)와 `ultrafast` 지원 여부를 확인합니다. Pi 로그인으로 [Codex](https://chatgpt.com/backend-api/codex/models)를 먼저 조회하고, 필요하면 OpenAI 공급자의 [모델 목록](https://api.openai.com/v1/models)을 조회합니다.

오프라인이거나 조회가 실패하거나 5초를 넘기면 `<agentDir>/codex-fast-mode/service-tiers.json`에 저장된 등급을 사용합니다. 카탈로그나 캐시에 없는 모델은 아래 내장 목록을 따릅니다.

| 공급자 | 내장 목록의 Fast 모델 ID | 내장 목록의 Ultrafast 모델 ID |
| --- | --- | --- |
| `openai` | `gpt-5.4`, `gpt-5.5`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna` | `gpt-6-astra`, `gpt-6.1-sol` |
| `openai-codex` | `gpt-5.5`, `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` | `gpt-6-astra`, `gpt-6.1-sol` |

Ultrafast를 쓰려면 아래 연결 조건도 충족해야 합니다.

| 공급자·API | 인증 | 기본 엔드포인트 |
| --- | --- | --- |
| `openai` / `openai-responses` | API 키 또는 ChatGPT OAuth | `https://api.openai.com/v1` 또는 `https://us.api.openai.com/v1`. `gpt-6.1-sol`에 한해 `https://eu.api.openai.com/v1`도 허용합니다. |
| `openai-codex` / `openai-codex-responses` | OAuth | `https://chatgpt.com/backend-api`. 끝에 `/codex` 또는 `/codex/responses`를 붙일 수 있습니다. |

HTTPS 기본 포트(443)를 사용하세요. URL에 인증 정보, 쿼리, 프래그먼트는 넣을 수 없습니다. 경로 끝의 `/`는 허용합니다.

| 선택 | 주입하는 `service_tier` |
| --- | --- |
| 명시적 선택이 없는 초기 Standard | 필드를 추가하지 않음 |
| 세션에서 직접 고르거나 저장한 전체·모델별 Standard | Fast 또는 Ultrafast 지원 모델에 `"default"` |
| Fast | Fast 지원 모델에 `"priority"` |
| Ultrafast | 조건을 통과하면 `"ultrafast"` |
| 미지원 모델의 가속 선택 | 필드를 추가하지 않고 선택만 유지 |

요청 본문의 `model`이 요청 대상 모델과 일치할 때만 `service_tier`를 설정합니다. Hive 작업자는 각자 사용하는 모델의 설정을 적용하며 부모 세션의 상태를 바꾸지 않습니다.

[Sol 요청과 응답 예시](https://github.com/buYoung/pi-codex-auto-review/blob/master/docs/testing/ultrafast-sol.ko.md)

## 선택한 등급이 적용되지 않을 때

| 증상 | 확인할 내용 |
| --- | --- |
| 설정은 있지만 비활성 | 모델 지원 여부와 `supportedModels` 설정을 확인하세요. |
| 저장한 속도가 적용되지 않음 | `/codex-fast status`에서 세션 속도를 확인하세요. 세션 설정을 해제한 뒤 모델별 설정을 확인하세요. |
| 모델별 속도 설정 거부 | 모델 ID와 [연결 조건](#지원-모델과-요청-값)을 확인하세요. 이전 설정이 유지됩니다. |
| 요청에 필드가 없음 | 요청 본문의 모델 ID와 Standard를 직접 선택했는지 확인하세요. |
| 설정 오류 | 표시된 파일 경로를 확인하세요. 다른 프로세스에서 저장 중이면 완료 후 다시 시도하세요. |

## 0.1.0 명령에서 전환

`/openai-tier`와 `/openai-settings` 대신 `/codex-fast`를 쓰세요. 기존 설정은 계속 읽습니다. 같은 파일에 여러 값이 있으면 `serviceTier`, `desiredActive`, `active`, `fast.enabled` 순으로 적용합니다.

## 소스 빌드와 로드

[pi-packages](https://github.com/buYoung/pi-packages) 저장소 루트에서 실행합니다.

```sh
pnpm install
pnpm --filter @buyong/pi-codex-fast-mode build
pnpm --filter @buyong/pi-codex-fast-mode exec pi -ne -e ./dist/index.js
```

이번 실행에만 Fast Mode를 불러옵니다. 소스를 바꾼 뒤에는 다시 빌드하세요. 모델 호출 없이 확인하려면 `/codex-fast session fast`를 실행한 뒤 `/codex-fast status`로 설정을 확인하세요. `/codex-fast session clear`를 실행하면 상태에 `Session speed: not set`이 표시됩니다.

릴리스 준비는 [저장소 배포 절차](https://github.com/buYoung/pi-packages/blob/main/docs/releasing.ko.md)를 참고하세요.

## 라이선스

[Apache-2.0](LICENSE)
