# @buyong/pi-audio-input

[English](README.md) | **한국어**

Pi는 모델에 텍스트와 이미지만 보냅니다. 이 패키지는 소리를 들을 수 있는 모델에 오디오도 보냅니다.

## 설치

Pi 1.10.0 이상과 Node.js 22.19 이상이 필요합니다.

```sh
pi install npm:@buyong/pi-audio-input
```

## 지원 모델

| 모델 | 제공자 |
| --- | --- |
| `gpt-6.3-astra` | `openai-codex`, `openai`, `github-copilot`, `opencode`, `cloudflare-ai-gateway` |
| `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-3.5-flash-lite`, `gemini-helium`(Pi 1.11.0 이상) | `google-ai-ultra` |

다른 모델의 동작은 그대로입니다.

## 사용법

- 대화에서 파일을 언급합니다: `recording.wav 뭐라고 말해?`
- 명령줄에서 넘깁니다: `pi @recording.wav "뭐라고 말해?"`
- MCP 도구가 돌려준 오디오는 자동으로 보냅니다.

WAV, MP3, M4A, OGG, WebM 오디오를 지원합니다. WebM 영상은 지원하지 않습니다.

오디오는 모델 제공자에게 전송되고, 사본이 Pi 세션 파일에 남습니다.

## 제한

- **파일 크기:** Astra는 37.5 MB와 20분, Gemini는 14.3 MB까지입니다.
- **긴 대화:** 오디오가 요청에 다 들어가지 않으면 최근 것부터 보내고 나머지는 `not sent`로 표시합니다. 대화를 압축한 뒤 다시 들려주려면 파일을 다시 언급하세요.
- **OpenAI가 오디오가 너무 크다며 거부할 때:** `/tree`로 오디오를 넣기 전으로 돌아가 더 짧은 파일을 쓰세요.
- **보내지 않는 오디오:** `@buyong/pi-codex-computer-use`의 `nodeRepl.emitAudio()`와 codemode에서 호출한 도구의 오디오입니다. 먼저 파일로 저장하세요.
