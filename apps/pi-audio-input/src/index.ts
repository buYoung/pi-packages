import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createClipStore } from "./clips/store.ts";
import { registerAudioHooks } from "./pi/hooks.ts";

export default function piAudioInput(pi: ExtensionAPI): void {
  registerAudioHooks(
    pi,
    createClipStore((customType, data) => pi.appendEntry(customType, data)),
  );
}
