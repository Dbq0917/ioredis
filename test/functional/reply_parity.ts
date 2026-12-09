import Redis from "../../lib/Redis";
import { expect } from "chai";
import { isRedisVersionLowerThan } from "../helpers/util";

// The whole point of the default "legacy" reply mapping: a connection that
// negotiates RESP3 must hand back the same JavaScript shapes as one that runs
// RESP2. These tests pin that guarantee for the value kinds that broke when a
// workload was split across a RESP2 primary and a RESP3 read replica.
const CONFIGS = [
  { label: "RESP2", opts: { protocol: 2 as const } },
  { label: "RESP3/legacy", opts: { protocol: 3 as const } },
  {
    label: "RESP3/legacy explicit",
    opts: {
      protocol: 3 as const,
      replyMapping: "legacy" as const,
    },
  },
] as const;

// Structural canonicalization: same value AND same type, across every nesting
// level. Buffers and strings must not compare equal here.
function canonical(value: unknown): string {
  if (Buffer.isBuffer(value)) {
    return "buffer:" + value.toString("utf8");
  }
  if (Array.isArray(value)) {
    return "array:[" + value.map(canonical).join(",") + "]";
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "object") {
    return "object:" + JSON.stringify(value);
  }
  return typeof value + ":" + String(value);
}

describe("cross-protocol reply parity", function () {
  let clients: Array<{ label: string; redis: Redis }>;

  before(async function () {
    if (await isRedisVersionLowerThan("6.0.0")) {
      this.skip();
    }
  });

  beforeEach(async () => {
    clients = CONFIGS.map(({ label, opts }) => ({
      label,
      redis: new Redis(opts),
    }));
    await clients[0].redis.flushall();

    const seed = clients[0].redis;
    await seed.set("price", "19.9");
    await seed.set("stock", "-1");
    await seed.set("persistent", "x");
    await seed.set("with_ttl", "y");
    await seed.pexpire("with_ttl", 600000);
    await seed.hset("product", "price", "19.9", "name", "acme");
    await seed.zadd("scores", 19.9, "member");
    await seed.set("batch:1", "10");
    await seed.set("batch:3", "30");
  });

  afterEach(() => {
    for (const { redis } of clients) {
      redis.disconnect();
    }
  });

  async function acrossClients(command: string, args: unknown[]) {
    const results = await Promise.all(
      clients.map(async ({ label, redis }) => ({
        label,
        value: await (redis as any)[command](...args),
      }))
    );
    return results;
  }

  function expectParity(results: Array<{ label: string; value: unknown }>) {
    const expected = canonical(results[0].value);
    for (const result of results.slice(1)) {
      expect(
        canonical(result.value),
        `reply shape for ${result.label} differs from ${results[0].label}`
      ).to.equal(expected);
    }
  }

  it("returns stored string values as strings on every connection", async () => {
    const results = await acrossClients("get", ["price"]);
    expectParity(results);
    for (const { value } of results) {
      expect(value).to.equal("19.9");
      expect(typeof value).to.equal("string");
    }
  });

  it("keeps integer-looking stored values as strings, not numbers", async () => {
    const results = await acrossClients("get", ["stock"]);
    expectParity(results);
    for (const { value } of results) {
      expect(value).to.equal("-1");
      expect(typeof value).to.equal("string");
    }
  });

  it("represents doubles (zscore) identically, as a string under legacy mapping", async () => {
    const results = await acrossClients("zscore", ["scores", "member"]);
    expectParity(results);
    for (const { value } of results) {
      expect(value).to.equal("19.9");
      expect(typeof value).to.equal("string");
    }
  });

  it("returns the two TTL sentinels as distinct numbers and never mixes them", async () => {
    // -1: key exists with no expiry; -2: key does not exist.
    const noExpiry = await acrossClients("ttl", ["persistent"]);
    expectParity(noExpiry);
    for (const { value } of noExpiry) {
      expect(value).to.equal(-1);
      expect(typeof value).to.equal("number");
    }

    const missing = await acrossClients("ttl", ["does_not_exist"]);
    expectParity(missing);
    for (const { value } of missing) {
      expect(value).to.equal(-2);
      expect(typeof value).to.equal("number");
    }

    expect(noExpiry[0].value).to.not.equal(missing[0].value);
  });

  it("keeps PTTL sentinels distinct as well", async () => {
    const noExpiry = await acrossClients("pttl", ["persistent"]);
    expectParity(noExpiry);
    for (const { value } of noExpiry) {
      expect(value).to.equal(-1);
    }

    const missing = await acrossClients("pttl", ["does_not_exist"]);
    expectParity(missing);
    for (const { value } of missing) {
      expect(value).to.equal(-2);
    }
  });

  it("reports a real remaining TTL as a positive number", async () => {
    const results = await acrossClients("ttl", ["with_ttl"]);
    expectParity(results);
    for (const { value } of results) {
      expect(value).to.be.a("number");
      expect(value).to.be.greaterThan(0);
    }
  });

  it("keeps an expired/missing key's null slot in place during a batch MGET", async () => {
    // batch:2 is deliberately absent; the surrounding values must not shift.
    const results = await acrossClients("mget", [
      "batch:1",
      "batch:2",
      "batch:3",
    ]);
    expectParity(results);
    for (const { value } of results) {
      expect(value).to.have.length(3);
      expect(value[0]).to.equal("10");
      expect(value[1]).to.equal(null);
      expect(value[2]).to.equal("30");
    }
  });

  it("keeps null HMGET fields positioned correctly", async () => {
    const results = await acrossClients("hmget", [
      "product",
      "price",
      "missing_field",
      "name",
    ]);
    expectParity(results);
    for (const { value } of results) {
      expect(value).to.eql(["19.9", null, "acme"]);
    }
  });

  it("shapes hash and integer replies identically across protocols", async () => {
    expectParity(await acrossClients("hgetall", ["product"]));
    expectParity(await acrossClients("hget", ["product", "price"]));
    expectParity(await acrossClients("exists", ["price"]));
    expectParity(await acrossClients("strlen", ["price"]));
  });
});

describe("native resp3 mapping is intentionally different", function () {
  before(async function () {
    if (await isRedisVersionLowerThan("6.0.0")) {
      this.skip();
    }
  });

  it("decodes doubles as numbers, which is why it must not be mixed with legacy endpoints", async () => {
    const legacy = new Redis({ protocol: 2 });
    const native = new Redis({ protocol: 3, replyMapping: "resp3" });
    try {
      await legacy.flushall();
      await legacy.zadd("scores", 19.9, "member");

      const legacyScore = await legacy.zscore("scores", "member");
      const nativeScore = await native.zscore("scores", "member");

      expect(legacyScore).to.equal("19.9");
      expect(typeof legacyScore).to.equal("string");
      expect(nativeScore).to.equal(19.9);
      expect(typeof nativeScore).to.equal("number");
    } finally {
      legacy.disconnect();
      native.disconnect();
    }
  });
});
