/**
 * Coverage-gap tests for @open-design/download (issue #14).
 *
 * Complements tests/index.test.ts with behaviors it does not exercise:
 * prune age filtering with an injected clock, store ownership guards,
 * validator (etag) conflict restart, retry exhaustion via an injected
 * fetch, and concurrent same-target/different-identity conflict.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  MANAGED_DOWNLOAD_ERROR_CODES,
  managedDownload,
  pruneManagedDownloads,
} from "../src/index.js";
import { ensureManagedBase, resetOwnedBase } from "../src/store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tmpRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `od-download-gaps-${label}-`));
  roots.push(root);
  return root;
}

function sha256(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

function targetKey(bucket: string, fileName: string): string {
  return createHash("sha256").update(`${bucket}\0${fileName}`).digest("hex");
}

function closeServer(server: import("node:http").Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe("pruneManagedDownloads age filtering", () => {
  it("is a no-op on a freshly claimed base", async () => {
    const base = join(tmpRoot("prune-fresh"), "downloads");
    const result = await pruneManagedDownloads({ basePath: base });
    expect(result).toEqual({ removed: 0, warnings: [] });
    expect(existsSync(join(base, ".open-design-download-root.json"))).toBe(true);
  });

  it("removes only entries older than the injected threshold, keeps the sentinel, and drops emptied bucket dirs", async () => {
    const base = join(tmpRoot("prune-ages"), "downloads");
    await pruneManagedDownloads({ basePath: base });

    const now = new Date("2026-06-15T12:00:00.000Z").getTime();
    const olderThanMs = 24 * 60 * 60 * 1000;
    const oldMs = now - 2 * olderThanMs;
    const newMs = now - olderThanMs / 2;

    const seed = (rel: string, mtimeMs: number): void => {
      const full = join(base, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, "x");
      const seconds = mtimeMs / 1000;
      utimesSync(full, seconds, seconds);
    };

    seed(".state/old-manifest.json", oldMs);
    seed(".state/new-manifest.json", newMs);
    seed(".partial/old.partial", oldMs);
    seed(".locks/old.lock", oldMs);
    seed("bucket-old/asset.bin", oldMs);
    seed("bucket-mixed/old.bin", oldMs);
    seed("bucket-mixed/new.bin", newMs);
    seed("root-note.txt", oldMs);

    const result = await pruneManagedDownloads({ basePath: base, now: new Date(now), olderThanMs });

    expect(result).toEqual({ removed: 5, warnings: [] });
    expect(existsSync(join(base, ".state", "old-manifest.json"))).toBe(false);
    expect(existsSync(join(base, ".state", "new-manifest.json"))).toBe(true);
    expect(existsSync(join(base, ".partial", "old.partial"))).toBe(false);
    expect(existsSync(join(base, ".locks", "old.lock"))).toBe(false);
    // The bucket whose only entry was stale is removed entirely.
    expect(existsSync(join(base, "bucket-old"))).toBe(false);
    // The mixed bucket survives with its fresh entry.
    expect(existsSync(join(base, "bucket-mixed", "new.bin"))).toBe(true);
    expect(existsSync(join(base, "bucket-mixed", "old.bin"))).toBe(false);
    // Root-level files and the ownership sentinel are never touched.
    expect(existsSync(join(base, "root-note.txt"))).toBe(true);
    expect(existsSync(join(base, ".open-design-download-root.json"))).toBe(true);
  });
});

describe("store ownership guards", () => {
  it("refuses a base whose ownership marker is invalid", async () => {
    const base = join(tmpRoot("store-invalid"), "downloads");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, ".open-design-download-root.json"),
      JSON.stringify({ kind: "something-else", schemaVersion: 99 }),
    );
    await expect(ensureManagedBase(base)).rejects.toMatchObject({
      code: MANAGED_DOWNLOAD_ERROR_CODES.STORE_NOT_OWNED,
    });
  });

  it("refuses a non-empty base without an ownership marker and leaves it untouched", async () => {
    const base = join(tmpRoot("store-foreign"), "downloads");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "user-file.txt"), "keep me");
    await expect(ensureManagedBase(base)).rejects.toMatchObject({
      code: MANAGED_DOWNLOAD_ERROR_CODES.STORE_NOT_OWNED,
    });
    expect(readFileSync(join(base, "user-file.txt"), "utf8")).toBe("keep me");
  });

  it("resetOwnedBase refuses a base that is not owned", async () => {
    const base = join(tmpRoot("store-reset"), "downloads");
    mkdirSync(base, { recursive: true });
    await expect(resetOwnedBase(base)).rejects.toMatchObject({
      code: MANAGED_DOWNLOAD_ERROR_CODES.STORE_NOT_OWNED,
    });
  });

  it("resetOwnedBase clears an owned base and re-establishes sentinel and scratch dirs", async () => {
    const base = join(tmpRoot("store-reset-ok"), "downloads");
    await ensureManagedBase(base);
    mkdirSync(join(base, "bucket"), { recursive: true });
    writeFileSync(join(base, "bucket", "asset.bin"), "stale");
    writeFileSync(join(base, ".state", "manifest.json"), "{}");

    await resetOwnedBase(base);

    expect(existsSync(join(base, "bucket"))).toBe(false);
    expect(existsSync(join(base, ".state", "manifest.json"))).toBe(false);
    expect(existsSync(join(base, ".open-design-download-root.json"))).toBe(true);
    expect(existsSync(join(base, ".state"))).toBe(true);
    expect(existsSync(join(base, ".partial"))).toBe(true);
    expect(existsSync(join(base, ".locks"))).toBe(true);
  });
});

describe("validator conflict restart", () => {
  it("restarts from zero when the remote etag changed and If-Range goes stale", async () => {
    const body = Buffer.from("0123456789".repeat(64));
    const bucket = "bucket";
    const fileName = "asset.bin";
    let currentEtag = '"etag-A"';
    const requests: Array<{ range?: string; ifRange?: string }> = [];

    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      requests.push({
        ...(typeof request.headers.range === "string" ? { range: request.headers.range } : {}),
        ...(typeof request.headers["if-range"] === "string" ? { ifRange: request.headers["if-range"] } : {}),
      });
      if (requests.length === 1) {
        // First download: complete successfully while the etag is still A.
        response.writeHead(200, {
          "content-length": body.byteLength,
          "content-type": "application/octet-stream",
          etag: currentEtag,
        });
        response.end(body);
        return;
      }
      const ifRange = typeof request.headers["if-range"] === "string" ? request.headers["if-range"] : undefined;
      if (ifRange != null && ifRange !== currentEtag) {
        // Real-server If-Range semantics: a stale validator means "send the full
        // representation" (200), which the transfer layer reads as restart.
        response.writeHead(200, {
          "content-length": body.byteLength,
          "content-type": "application/octet-stream",
          etag: currentEtag,
        });
        response.end(body);
        return;
      }
      const range = typeof request.headers.range === "string" ? request.headers.range : undefined;
      const match = range == null ? null : /^bytes=(\d+)-$/.exec(range);
      const start = match?.[1] == null ? Number.NaN : Number(match[1]);
      if (Number.isInteger(start) && start > 0 && start < body.byteLength) {
        const chunk = body.subarray(start);
        response.writeHead(206, {
          "content-length": chunk.byteLength,
          "content-range": `bytes ${start}-${body.byteLength - 1}/${body.byteLength}`,
          "content-type": "application/octet-stream",
          etag: currentEtag,
        });
        response.end(chunk);
        return;
      }
      response.writeHead(200, {
        "content-length": body.byteLength,
        "content-type": "application/octet-stream",
        etag: currentEtag,
      });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address != null ? address.port : 0;
    const url = `http://127.0.0.1:${port}/${fileName}`;
    const base = join(tmpRoot("etag"), "downloads");

    try {
      // First (legitimate) call claims the base and completes the download.
      const first = await managedDownload({
        basePath: base,
        bucket,
        fileName,
        payload: { checksum: { algorithm: "sha256", value: sha256(body) }, url },
      });
      expect(first.resumed).toBe(false);

      // Fixture surgery: simulate a prior run that died mid-resume — the remote
      // etag has since changed, the final file is gone, a half partial exists,
      // and the manifest records the old validator.
      currentEtag = '"etag-B"';
      rmSync(first.path, { force: true });
      // A completed download leaves no manifest behind, so the stale-validator
      // state is written from scratch with the exact on-disk record shape.
      const key = targetKey(bucket, fileName);
      const checksum = { algorithm: "sha256" as const, value: sha256(body) };
      writeFileSync(join(base, ".partial", `${key}.partial`), body.subarray(0, 320));
      const stamp = new Date().toISOString();
      writeFileSync(
        join(base, ".state", `${key}.json`),
        JSON.stringify({
          bucket,
          checksum,
          createdAt: stamp,
          fileName,
          identityDigest: sha256(`${url}\0${checksum.algorithm}\0${checksum.value}`),
          kind: "open-design-managed-download",
          schemaVersion: 1,
          state: "partial",
          targetKey: key,
          totalBytes: body.byteLength,
          updatedAt: stamp,
          urlDigest: sha256(url),
          validators: { etag: '"etag-A"' },
        }),
      );

      const second = await managedDownload({
        basePath: base,
        bucket,
        fileName,
        payload: { checksum: { algorithm: "sha256", value: sha256(body) }, url },
      });

      // The stale If-Range forced a restart instead of a resumed append.
      expect(second.resumed).toBe(false);
      expect(second.reusedComplete).toBe(false);
      expect(readFileSync(second.path)).toEqual(body);
      expect(requests).toHaveLength(3);
      expect(requests[1]?.ifRange).toBe('"etag-A"');
      expect(requests[1]?.range).toBe("bytes=320-");
      expect(requests[2]?.range).toBeUndefined();
      expect(requests[2]?.ifRange).toBeUndefined();
    } finally {
      await closeServer(server);
    }
  });
});

describe("network retry exhaustion", () => {
  it("throws NETWORK_EXHAUSTED after exactly maxAttempts failed fetches", async () => {
    let fetchCalls = 0;
    const base = join(tmpRoot("exhaust"), "downloads");
    await expect(
      managedDownload({
        basePath: base,
        bucket: "bucket",
        fileName: "asset.bin",
        payload: { checksum: { algorithm: "sha256", value: sha256("bytes") }, url: "http://127.0.0.1:1/asset.bin" },
        fetch: (() => {
          fetchCalls += 1;
          throw new Error("synthetic network failure");
        }) as unknown as typeof globalThis.fetch,
        maxAttempts: 2,
      }),
    ).rejects.toMatchObject({ code: MANAGED_DOWNLOAD_ERROR_CODES.NETWORK_EXHAUSTED });
    expect(fetchCalls).toBe(2);
  });
});

describe("concurrent target conflict", () => {
  it("rejects a second identity targeting the same on-disk file while one is active", async () => {
    const base = join(tmpRoot("conflict"), "downloads");
    const bucket = "bucket";
    const fileName = "asset.bin";
    let rejectPending: ((error: Error) => void) | undefined;
    let signalFetchStarted: () => void = () => undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      signalFetchStarted = resolve;
    });
    const pendingFetch = (() => {
      const promise = new Promise<Response>((_resolve, reject) => {
        rejectPending = reject;
      });
      signalFetchStarted();
      return promise;
    }) as unknown as typeof globalThis.fetch;

    const first = managedDownload({
      basePath: base,
      bucket,
      fileName,
      payload: { checksum: { algorithm: "sha256", value: sha256("body-a") }, url: "http://127.0.0.1:1/a.bin" },
      fetch: pendingFetch,
      maxAttempts: 1,
    });

    // Wait until the pending fetch is actually in flight, then assert the
    // conflicting identity is rejected without ever reaching the network.
    await fetchStarted;
    await expect(
      managedDownload({
        basePath: base,
        bucket,
        fileName,
        payload: { checksum: { algorithm: "sha256", value: sha256("body-b") }, url: "http://127.0.0.1:1/b.bin" },
        fetch: (() => {
          throw new Error("conflicting caller must not fetch");
        }) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: MANAGED_DOWNLOAD_ERROR_CODES.TARGET_CONFLICT });

    rejectPending?.(new Error("cleanup"));
    await expect(first).rejects.toMatchObject({ code: MANAGED_DOWNLOAD_ERROR_CODES.NETWORK_EXHAUSTED });
  });
});
