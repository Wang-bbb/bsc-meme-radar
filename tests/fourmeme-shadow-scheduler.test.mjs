import test from "node:test";
import assert from "node:assert/strict";
import { FOURMEME_COLLECTOR_STATE_KEY } from "../fourmeme-event-collector.js";
import {
  readFourMemeShadowStatus,
  runFourMemeShadowSchedule,
  runFourMemeShadowScheduledInvocation
} from "../fourmeme-shadow-scheduler.js";

const STATUS_KEY = "fourmeme:v2:collector:status";
const START_BLOCK_KEY = "fourmeme:v2:collector:start-block";

class MemoryKV {
  constructor() { this.data = new Map(); this.readCount = 0; this.putOptions = new Map(); }
  async get(key) { this.readCount++; return this.data.has(key) ? this.data.get(key) : null; }
  async put(key, value, options) {
    this.data.set(key, value);
    this.putOptions.set(key, options);
  }
}

test("scheduled observer is disabled by default and does not create an RPC adapter", async () => {
  const kv = new MemoryKV();
  let adapterCreated = false;
  const result = await runFourMemeShadowSchedule({
    RADAR_KV: kv,
    NODEREAL_RPC_URL: "https://example.invalid/secret"
  }, {
    createAdapter() { adapterCreated = true; throw new Error("must not run"); },
    now: () => "2026-11-19T00:00:00.000Z"
  });
  assert.equal(result.status, "disabled");
  assert.equal(adapterCreated, false);
  assert.equal(await kv.get(STATUS_KEY), null, "disabled runs must not consume KV writes");
});

test("enabled observer reports missing bindings without calling the provider", async () => {
  let adapterCreated = false;
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret"
  }, {
    createAdapter() { adapterCreated = true; throw new Error("must not run"); }
  });
  assert.equal(result.status, "not_configured");
  assert.deepEqual(result.missing, ["RADAR_KV"]);
  assert.equal(adapterCreated, false);
});

test("enabled observer reports incomplete KV bindings as missing", async () => {
  let adapterCreated = false;
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: { get: async () => null }
  }, {
    createAdapter() { adapterCreated = true; throw new Error("must not run"); }
  });
  assert.equal(result.status, "not_configured");
  assert.deepEqual(result.missing, ["RADAR_KV"]);
  assert.equal(adapterCreated, false);
});

test("first enabled run anchors at finalized height and uses bounded collection settings", async () => {
  const kv = new MemoryKV();
  let adapterOptions;
  let collectOptions;
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: kv
  }, {
    createAdapter(options) {
      adapterOptions = options;
      return {
        getFinalizedBlockNumber: async () => "123456",
        getBlockHashes: async () => ({}),
        getLogs: async () => []
      };
    },
    async collect(options) {
      collectOptions = options;
      return { status: "ok", fromBlock: "123456", toBlock: "123456", cursorBlock: "123456", processedBlocks: 1 };
    },
    now: () => "2026-11-19T00:00:00.000Z"
  });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.coverage, {
    status: "current",
    cursorBlock: "123456",
    lagBlocks: "0"
  });
  assert.equal(adapterOptions.timeoutMs, 12000);
  assert.equal(adapterOptions.maxHashLookups, 32);
  assert.equal(adapterOptions.maxBlockSpan, 250);
  assert.equal(collectOptions.startBlock, "123456");
  assert.equal(collectOptions.maxBlocksPerRun, 250);
  assert.equal(collectOptions.maxLogsPerRun, 25);
  assert.equal(collectOptions.blocksPerKvChunk, 250);
  assert.equal(await kv.get(START_BLOCK_KEY), "123456");
  assert.equal(kv.putOptions.get(START_BLOCK_KEY), undefined, "the collector anchor must not expire");
  const persistedStatus = JSON.parse(await kv.get(STATUS_KEY));
  assert.equal(persistedStatus.status, "ok");
  assert.equal(persistedStatus.finalizedBlock, "123456");
  assert.equal(persistedStatus.startBlock, "123456");
  assert.equal(persistedStatus.collection.fromBlock, "123456");
  assert.equal(persistedStatus.collection.toBlock, "123456");
  assert.equal(persistedStatus.collection.processedBlocks, 1);
});

test("reports finalized coverage lag when a bounded collection cursor trails finality", async () => {
  const kv = new MemoryKV();
  kv.data.set(START_BLOCK_KEY, "500");
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: kv
  }, {
    createAdapter() {
      return {
        getFinalizedBlockNumber: async () => "1000",
        getBlockHashes: async () => ({}),
        getLogs: async () => []
      };
    },
    async collect(options) {
      assert.equal(options.maxBlocksPerRun, 250);
      return {
        status: "ok",
        fromBlock: "501",
        toBlock: "750",
        cursorBlock: "750",
        processedBlocks: 250
      };
    },
    now: () => "2026-11-19T00:10:00.000Z"
  });
  assert.deepEqual(result.coverage, {
    status: "lagging",
    cursorBlock: "750",
    lagBlocks: "250"
  });
  const persistedStatus = JSON.parse(await kv.get(STATUS_KEY));
  assert.deepEqual(persistedStatus.coverage, result.coverage);
});

test("does not claim current coverage when the collector omits or invalidates its cursor", async () => {
  async function runWithCursor(cursorBlock) {
    const kv = new MemoryKV();
    kv.data.set(START_BLOCK_KEY, "500");
    return runFourMemeShadowSchedule({
      FOURMEME_SHADOW_ENABLED: "true",
      NODEREAL_RPC_URL: "https://example.invalid/secret",
      RADAR_KV: kv
    }, {
      createAdapter() {
        return {
          getFinalizedBlockNumber: async () => "1000",
          getBlockHashes: async () => ({}),
          getLogs: async () => []
        };
      },
      async collect() {
        return {
          status: "ok",
          ...(cursorBlock === undefined ? {} : { cursorBlock }),
          processedBlocks: 250
        };
      }
    });
  }
  assert.deepEqual((await runWithCursor(undefined)).coverage, {
    status: "unknown",
    cursorBlock: null,
    lagBlocks: null
  });
  assert.deepEqual((await runWithCursor("1001")).coverage, {
    status: "invalid",
    cursorBlock: "1001",
    lagBlocks: null
  });
});

test("observer retries smaller ranges when the RPC adapter 500-log cap is hit", async () => {
  const kv = new MemoryKV();
  const attempted = [];
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: kv
  }, {
    createAdapter() {
      return {
        getFinalizedBlockNumber: async () => "500",
        getBlockHashes: async () => ({}),
        getLogs: async (fromBlock, toBlock) => {
          const span = BigInt(toBlock) - BigInt(fromBlock) + 1n;
          if (span > 8n) {
            throw new Error("eth_getLogs response exceeds 500 logs; cursor must not advance");
          }
          return [];
        }
      };
    },
    async collect(options) {
      attempted.push(options.maxBlocksPerRun);
      const toBlock = (BigInt(options.startBlock) + BigInt(options.maxBlocksPerRun) - 1n).toString();
      await options.getLogs(options.startBlock, toBlock);
      return { status: "ok", processedBlocks: options.maxBlocksPerRun };
    }
  });

  assert.deepEqual(attempted, [250, 125, 62, 31, 15, 7]);
  assert.equal(result.status, "ok");
  assert.equal(result.maxBlocksPerRun, 7);
});

test("observer retries smaller ranges when a log batch exceeds its bound", async () => {
  const kv = new MemoryKV();
  const attempted = [];
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: kv
  }, {
    createAdapter() {
      return {
        getFinalizedBlockNumber: async () => "500",
        getBlockHashes: async () => ({}),
        getLogs: async () => []
      };
    },
    async collect(options) {
      attempted.push(options.maxBlocksPerRun);
      if (options.maxBlocksPerRun > 6) throw new Error("Four.meme log batch exceeds maxLogsPerRun");
      return { status: "ok", processedBlocks: options.maxBlocksPerRun };
    }
  });
  assert.deepEqual(attempted, [250, 125, 62, 31, 15, 7, 3]);
  assert.equal(result.status, "ok");
  assert.equal(result.maxBlocksPerRun, 3);
});

test("provider errors are recorded without exposing the RPC endpoint", async () => {
  const kv = new MemoryKV();
  const secret = "https://example.invalid/sensitive-api-key";
  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: secret,
    RADAR_KV: kv
  }, {
    createAdapter() {
      throw new Error("NodeReal RPC transport failed; endpoint details are intentionally hidden");
    }
  });
  assert.equal(result.status, "error");
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(await readFourMemeShadowStatus(kv, true)).includes(secret), false);
});

test("enabled status marks old successful records stale after three cron intervals", async () => {
  const kv = new MemoryKV();
  const updatedAt = "2026-11-19T00:00:00.000Z";
  kv.data.set(STATUS_KEY, JSON.stringify({
    status: "ok",
    enabled: true,
    updatedAt
  }));
  const status = await readFourMemeShadowStatus(kv, true, Date.parse("2026-11-19T00:31:00.000Z"));
  assert.equal(status.status, "stale");
  assert.equal(status.lastRunAt, updatedAt);
  assert.equal(status.lastStatus.status, "ok");
  assert.equal(status.staleAfterSeconds, 1800);
});

test("enabled status includes age for a fresh persisted record", async () => {
  const kv = new MemoryKV();
  kv.data.set(STATUS_KEY, JSON.stringify({
    status: "ok",
    enabled: true,
    updatedAt: "2026-11-19T00:00:00.000Z"
  }));
  const status = await readFourMemeShadowStatus(kv, true, Date.parse("2026-11-19T00:10:00.000Z"));
  assert.equal(status.status, "ok");
  assert.equal(status.statusAgeSeconds, 600);
});

test("enabled status rejects invalid or future timestamps", async () => {
  const kv = new MemoryKV();
  kv.data.set(STATUS_KEY, JSON.stringify({
    status: "ok",
    enabled: true,
    updatedAt: "not-a-date"
  }));
  assert.equal((await readFourMemeShadowStatus(kv, true, Date.parse("2026-11-19T00:10:00.000Z"))).status, "status_corrupt");
  kv.data.set(STATUS_KEY, JSON.stringify({
    status: "ok",
    enabled: true,
    updatedAt: "2026-11-19T01:00:00.000Z"
  }));
  assert.equal((await readFourMemeShadowStatus(kv, true, Date.parse("2026-11-19T00:10:00.000Z"))).status, "status_corrupt");
});

test("enabled status reports corrupt persisted JSON instead of claiming not_started", async () => {
  const kv = new MemoryKV();
  kv.data.set(STATUS_KEY, "{invalid-json");
  const status = await readFourMemeShadowStatus(kv, true);
  assert.deepEqual(status, { enabled: true, status: "status_corrupt" });
});

test("enabled status rejects structurally invalid persisted records", async () => {
  const kv = new MemoryKV();
  kv.data.set(STATUS_KEY, JSON.stringify({ enabled: true, updatedAt: "2026-11-19T00:00:00.000Z" }));
  const status = await readFourMemeShadowStatus(kv, true);
  assert.deepEqual(status, { enabled: true, status: "status_corrupt" });
});

test("disabled status endpoint does not read KV or expose stale run state", async () => {
  const kv = new MemoryKV();
  await kv.put(STATUS_KEY, JSON.stringify({
    status: "ok",
    enabled: true,
    updatedAt: "2026-11-18T00:00:00.000Z"
  }));
  kv.readCount = 0;
  const status = await readFourMemeShadowStatus(kv, false);
  assert.equal(status.enabled, false);
  assert.equal(status.status, "disabled");
  assert.equal(status.lastRunAt, null);
  assert.equal(kv.readCount, 0);
});

test("scheduled invocation rejects error, missing configuration, and unknown outcomes", async () => {
  await assert.rejects(
    runFourMemeShadowScheduledInvocation({}, async () => ({ status: "error" })),
    /did not complete cleanly \(error\)/
  );
  await assert.rejects(
    runFourMemeShadowScheduledInvocation({}, async () => ({ status: "not_configured" })),
    /did not complete cleanly \(not_configured\)/
  );
  await assert.rejects(
    runFourMemeShadowScheduledInvocation({}, async () => ({ status: "unexpected" })),
    /did not complete cleanly \(unexpected\)/
  );
  const disabled = await runFourMemeShadowScheduledInvocation(
    {},
    async () => ({ status: "disabled", enabled: false })
  );
  assert.equal(disabled.status, "disabled");
});


test("missing start-block key with existing collector state fails closed instead of re-anchoring", async () => {
  const kv = new MemoryKV();
  kv.data.set(FOURMEME_COLLECTOR_STATE_KEY, JSON.stringify({
    version: 1,
    startBlock: "100",
    cursorBlock: "200",
    checkpoints: [{ blockNumber: "200", blockHash: "0x" + "1".repeat(64) }]
  }));
  let collectCalled = false;

  const result = await runFourMemeShadowSchedule({
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: kv
  }, {
    createAdapter() {
      return {
        getFinalizedBlockNumber: async () => "300",
        getBlockHashes: async () => ({})
      };
    },
    async collect() {
      collectCalled = true;
      return { status: "ok" };
    }
  });

  assert.equal(result.status, "error");
  assert.match(result.error, /Missing persisted Four\.meme start block.*manual recovery required/);
  assert.equal(collectCalled, false);
  assert.equal(kv.data.has(START_BLOCK_KEY), false, "must not silently create a new anchor");
});


test("status KV write failure does not report a healthy scheduled run after cursor commit", async () => {
  const kv = new MemoryKV();
  const originalPut = kv.put.bind(kv);
  kv.put = async (key, value, options) => {
    if (key === STATUS_KEY) throw new Error("simulated status KV write failure");
    return originalPut(key, value, options);
  };

  const env = {
    FOURMEME_SHADOW_ENABLED: "true",
    NODEREAL_RPC_URL: "https://example.invalid/secret",
    RADAR_KV: kv
  };
  const result = await runFourMemeShadowSchedule(env, {
    createAdapter() {
      return {
        getFinalizedBlockNumber: async () => "500",
        getBlockHashes: async () => ({}),
        getLogs: async () => []
      };
    },
    async collect() {
      await kv.put(FOURMEME_COLLECTOR_STATE_KEY, JSON.stringify({
        version: 1,
        startBlock: "500",
        cursorBlock: "500",
        checkpoints: [{ blockNumber: "500", blockHash: "0x" + "1".repeat(64) }]
      }));
      return { status: "ok", fromBlock: "500", toBlock: "500", processedBlocks: 1 };
    }
  });

  assert.equal(result.status, "error");
  assert.match(result.error, /status KV write failed/i);
  assert.notEqual(await kv.get(FOURMEME_COLLECTOR_STATE_KEY), null, "collection cursor may already be committed");
  assert.equal(await kv.get(STATUS_KEY), null, "failed status persistence must not be reported as healthy");
  await assert.rejects(
    runFourMemeShadowScheduledInvocation(env, async () => result),
    /did not complete cleanly/
  );
});
