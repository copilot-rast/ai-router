import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const originalDatabaseUrl = process.env.DATABASE_URL;
let tempDir;
let db;
let adapter;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-async-repos-"));
  process.env.DATA_DIR = tempDir;
  delete process.env.DATABASE_URL;
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();

  // Keep a real isolated SQLite database, but make query results asynchronous
  // as they are for PostgreSQL and MySQL. Missing awaits then fail naturally.
  const asyncAdapter = { ...adapter };
  for (const method of ["run", "get", "all", "exec"]) {
    asyncAdapter[method] = async (...args) => {
      await Promise.resolve();
      return adapter[method](...args);
    };
  }
  global._dbAdapter.instance = asyncAdapter;
});

afterEach(() => {
  adapter?.close();
  delete global._dbAdapter;
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("repositories with asynchronous database adapters", () => {
  it("creates, restricts, reads, pauses and deletes an API key", async () => {
    const key = await db.createApiKey("async key", "test-machine");
    expect((await db.getApiKeyByKey(key.key)).access.restricted).toBe(false);

    const access = { restricted: true, allow: ["Main", "cx/gpt-5"] };
    expect((await db.updateApiKey(key.id, { access })).access).toEqual(access);
    expect((await db.getApiKeyByKey(key.key)).access).toEqual(access);
    expect(await db.validateApiKey(key.key)).toBe(true);

    await db.updateApiKey(key.id, { isActive: false });
    expect(await db.validateApiKey(key.key)).toBe(false);
    expect((await db.getApiKeyById(key.id)).access).toEqual(access);
    expect(await db.deleteApiKey(key.id)).toBe(true);
    expect(await db.getApiKeyByKey(key.key)).toBeNull();
  });

  it("round-trips key restrictions and rolls back an invalid import", async () => {
    const key = await db.createApiKey("backup key", "test-machine");
    const access = { restricted: true, allow: ["Main"] };
    await db.updateApiKey(key.id, { access });
    const dump = await db.exportDb();
    expect(dump.apiKeys[0].access).toEqual(access);
    await db.importDb(dump);
    expect((await db.getApiKeyByKey(key.key)).access).toEqual(access);

    const invalid = { ...dump, apiKeys: [{ ...dump.apiKeys[0], access: { restricted: "yes", allow: [] } }] };
    await expect(db.importDb(invalid)).rejects.toThrow(/access/);
    expect((await db.getApiKeyByKey(key.key)).access).toEqual(access);

    await db.importDb({ ...dump, apiKeys: dump.apiKeys.map(({ access: _access, ...row }) => row) });
    expect((await db.getApiKeyByKey(key.key)).access.restricted).toBe(false);
  });

  it("retains custom upstream model IDs and removes them with their node", async () => {
    const node = await db.createProviderNode({ type: "openai-compatible", name: "async node" });
    const model = { providerAlias: node.id, id: "local-alias", upstreamModelId: "vendor/model-v1" };
    expect(await db.addCustomModel(model)).toBe(true);
    expect(await db.addCustomModel({ ...model, name: "Renamed" })).toBe(false);
    expect(await db.getCustomModels()).toEqual([
      expect.objectContaining({ id: "local-alias", name: "Renamed", upstreamModelId: "vendor/model-v1" }),
    ]);
    await db.deleteProviderNode(node.id);
    expect(await db.getProviderNodeById(node.id)).toBeNull();
    expect(await db.getCustomModels()).toEqual([]);
  });

  it.each([false, true])("copies API-key access to a remote database (legacy source: %s)", async (legacy) => {
    await db.createProviderNode({ type: "openai-compatible", name: "source node" });
    const key = await db.createApiKey("migrated key", "test-machine");
    await db.updateApiKey(key.id, { access: { restricted: true, allow: ["Main"] } });
    const { createNodeSqliteAdapter } = await import("@/lib/db/adapters/nodeSqliteAdapter.js");
    const { migrateFromLocalSqlite, runMigrationOnce } = await import("@/lib/db/migrate.js");
    const target = await createNodeSqliteAdapter(path.join(tempDir, "remote.sqlite"));
    try {
      await runMigrationOnce(target);
      const source = {
        ...global._dbAdapter.instance,
        all: async (sql, params) => {
          const rows = await global._dbAdapter.instance.all(sql, params);
          if (!legacy || sql !== "SELECT * FROM apiKeys") return rows;
          return rows.map(({ accessRestricted: _restricted, accessAllow: _allow, ...row }) => row);
        },
      };
      await migrateFromLocalSqlite(source, target);
      const row = target.get("SELECT * FROM apiKeys WHERE id = ?", [key.id]);
      expect(row.accessRestricted).toBe(legacy ? 0 : 1);
      expect(row.accessAllow).toBe(legacy ? null : '["Main"]');
    } finally {
      target.close();
    }
  });
});
