/**
 * Issue #2 regression: the daemon data root holds SQLite databases, configs,
 * and tokens — resolveDataDir must create it 0700 and tighten directories
 * that pre-exist with looser permissions (best effort).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveDataDir } from "../src/daemon-paths.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("resolveDataDir permissions (issue #2)", () => {
  it("creates a freshly resolved data dir with 0700 mode", () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "od-datadir-perms-"));
    roots.push(projectRoot);
    const dataDir = path.join(projectRoot, "data-root");

    resolveDataDir(dataDir, projectRoot);

    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });

  it("tightens a pre-existing data dir to 0700", () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "od-datadir-perms-"));
    roots.push(projectRoot);
    const dataDir = path.join(projectRoot, "data-root");
    mkdirSync(dataDir, { recursive: true });
    chmodSync(dataDir, 0o755);

    resolveDataDir(dataDir, projectRoot);

    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });
});
