/**
 * Prompt-mirror divergence guard (issue #11).
 *
 * The legacy prompt stack exists twice: `apps/daemon/src/prompts/` (daemon)
 * and `packages/contracts/src/prompts/` (the API/BYOK mirror). The OD Next
 * rollout switch re-evaluates per run, so a rule added on one side only holds
 * for runs taking that side — divergence surfaces as intermittent, hard-to-
 * reproduce behavior differences on the same machine (AGENTS.md "Prompt
 * variants", docs/prompt-composition.md).
 *
 * This test ratchets the measured divergence of every paired file: the diff
 * (added + removed lines, via `git diff --no-index --numstat`) may not grow
 * beyond the baseline recorded in `tests/fixtures/prompts-mirror-baseline.json`.
 * A PR that widens a mirror gap must either mirror the change on both sides or
 * update the baseline deliberately in the same PR.
 *
 * `deck-framework.ts` is excluded on purpose: the daemon side is a re-export
 * shim of the canonical contracts source — the convergence model itself — so
 * its raw diff measures the canonical file's size, not drift.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonPrompts = path.resolve(here, "../src/prompts");
const contractsPrompts = path.resolve(here, "../../../packages/contracts/src/prompts");
const baselinePath = path.resolve(here, "fixtures/prompts-mirror-baseline.json");

/** Pairs whose divergence is structural, not drift (see module docblock). */
const EXCLUDED = new Set(["deck-framework.ts"]);

function promptFileNames(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".ts"));
}

/** Divergence metric: added + removed lines between the two mirror files. */
function diffLines(daemonFile: string, contractsFile: string): number {
  const result = spawnSync("git", ["diff", "--no-index", "--numstat", daemonFile, contractsFile], {
    encoding: "utf8",
  });
  // Exit code 1 with numstat output is the normal "files differ" case.
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git diff --no-index failed (status ${result.status}): ${result.stderr ?? ""}`);
  }
  const match = /^(\d+)\t(\d+)\t/m.exec(result.stdout ?? "");
  if (match == null) return 0; // Identical files produce no numstat output.
  return Number(match[1]) + Number(match[2]);
}

describe("prompt-composition mirror divergence guard", () => {
  it("keeps every paired mirror file at or below its recorded divergence baseline", () => {
    expect(existsSync(daemonPrompts)).toBe(true);
    expect(existsSync(contractsPrompts)).toBe(true);
    expect(existsSync(baselinePath)).toBe(true);
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, number>;

    const daemonNames = new Set(promptFileNames(daemonPrompts));
    const contractsNames = new Set(promptFileNames(contractsPrompts));
    const paired = [...daemonNames].filter((name) => contractsNames.has(name) && !EXCLUDED.has(name)).sort();
    expect(paired.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const name of paired) {
      const current = diffLines(path.join(daemonPrompts, name), path.join(contractsPrompts, name));
      const recorded = baseline[name];
      if (recorded == null) {
        violations.push(
          `${name}: new mirrored pair with no baseline entry (current divergence ${current}) — mirror deliberately, then record the baseline`,
        );
      } else if (current > recorded) {
        violations.push(
          `${name}: divergence grew ${recorded} → ${current} (+${current - recorded}) — mirror the change on both sides, or update tests/fixtures/prompts-mirror-baseline.json in this PR if the gap is intentional`,
        );
      }
    }
    for (const name of Object.keys(baseline)) {
      if (!paired.includes(name)) {
        violations.push(`${name}: baseline entry has no matching mirror pair anymore — remove it from the baseline`);
      }
    }
    expect(violations).toEqual([]);
  });
});
