# @buyong/pi-audio-input

**English** | [한국어](README.ko.md)

Pi sends models only text and images. This package also sends audio to models that can hear it.

## Install

Requires Pi 1.10.0+ and Node.js 22.19+.

```sh
pi install npm:@buyong/pi-audio-input
```

## Models

| Models | Providers |
| --- | --- |
| `gpt-6.3-astra` | `openai-codex`, `openai`, `github-copilot`, `opencode`, `cloudflare-ai-gateway` |
| `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-3.5-flash-lite`, `gemini-helium` (Pi 1.11.0+) | `google-ai-ultra` |

Nothing changes for other models.

## Use

- In a conversation, mention the file: `recording.wav What does the speaker say?`
- On the command line: `pi @recording.wav "What does the speaker say?"`
- Audio returned by MCP tools is sent automatically.

WAV, MP3, M4A, OGG, and WebM audio work. WebM video does not.

Audio goes to the model's provider, and the Pi session file keeps a copy.

## Limits

- **File size:** 37.5 MB and 20 minutes for Astra, 14.3 MB for Gemini.
- **Long conversations:** when the audio no longer fits in a request, newer audio is sent first and the rest is marked `not sent`. After compaction, mention the file again to have the model hear it.
- **OpenAI rejects the audio as too large:** go back to before it with `/tree` and use a shorter clip.
- **Not sent:** audio from `nodeRepl.emitAudio()` in `@buyong/pi-codex-computer-use` and from tools called in codemode. Save it to a file first.
