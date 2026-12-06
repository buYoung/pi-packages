import { readFileSync } from "node:fs";

/**
 * Reads a prompt shipped in assets/prompts. This module sits directly under src/ and dist/, one
 * level below the package root, so the same relative path resolves from both.
 */
function prompt(name: string): string {
    return readFileSync(
        new URL(`../assets/prompts/${name}.md`, import.meta.url),
        "utf8",
    );
}

export const extractionPrompt = prompt("extract");
export const consolidationPrompt = prompt("consolidate");
export const readInstructions = prompt("read");
