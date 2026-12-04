// The reflection loop's agents' instructions (ADR 0028), kept in git as markdown: they are the contract every reflection
// is held to, and changing one changes every future lesson. Read once, when the module loads.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (name: string): string =>
  readFileSync(join(import.meta.dirname, "prompts", name), "utf8").trim();

/** @public The reflector's system prompt: reflect on one finished turn, then propose a lesson, a tool, or nothing. */
export const REFLECTOR_PROMPT = read("reflector.md");

/** @public The curator's system prompt: weigh one proposed lesson against the facts and ask, accept or decline. */
export const CURATOR_PROMPT = read("curator.md");
