/**
 * Issue #5 regression: the user-configurable Tavily baseUrl must pass SSRF
 * validation at the research use site, before tavilySearch runs. The config
 * is written directly to disk (bypassing writeConfig, which deliberately does
 * not hard-validate baseUrls — internal/mock endpoints are an established
 * pattern) so the test exercises the use-site guard against a stale or
 * malicious stored config.
 *
 * The rejected target is the cloud metadata address: the repo's validator
 * (connectionTest.ts) intentionally exempts loopback for local LLM providers
 * like Ollama, so 127.0.0.1 is NOT a guard violation by design — private and
 * metadata addresses are what the block-list (plus DNS-resolved re-checks)
 * rejects.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { searchResearch } from "../src/research/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("research Tavily baseUrl SSRF guard (issue #5)", () => {
  it("rejects a metadata-address baseUrl before any network call", async () => {
    delete process.env.OD_MEDIA_CONFIG_DIR;
    delete process.env.OD_DATA_DIR;
    delete process.env.TAVILY_API_KEY;
    const projectRoot = mkdtempSync(path.join(tmpdir(), "od-research-ssrf-"));
    roots.push(projectRoot);
    const configDir = path.join(projectRoot, ".od");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, "media-config.json"),
      JSON.stringify({
        providers: { tavily: { apiKey: "tvly-test-key", baseUrl: "http://169.254.169.254/latest/meta-data/" } },
      }),
    );

    await expect(searchResearch({ query: "anything", projectRoot })).rejects.toMatchObject({
      code: "TAVILY_BASE_URL_REJECTED",
    });
  });
});
