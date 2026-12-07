/**
 * Issue #1 regression: media-config.json carries provider API keys, so the
 * persisted file must be written 0600 inside a 0700 directory — the same
 * secret-safe pattern connectors/composio-config.ts already uses.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { writeConfig } from "../../src/media/config.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe("media-config persisted permissions (issue #1)", () => {
  it("writes media-config.json as 0600 inside a 0700 directory", async () => {
    delete process.env.OD_MEDIA_CONFIG_DIR;
    delete process.env.OD_DATA_DIR;
    const projectRoot = await mkdtemp(path.join(tmpdir(), "od-media-perms-"));
    roots.push(projectRoot);

    await writeConfig(projectRoot, { providers: { openai: { apiKey: "sk-test-permissions" } } });

    const file = path.join(projectRoot, ".od", "media-config.json");
    const fileInfo = await stat(file);
    expect(fileInfo.mode & 0o777).toBe(0o600);
    const dirInfo = await stat(path.dirname(file));
    expect(dirInfo.mode & 0o777).toBe(0o700);
  });
});
