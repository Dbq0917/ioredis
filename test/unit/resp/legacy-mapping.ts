import { strict as assert } from "assert";
import { Decoder, RESP_TYPES } from "../../../lib/resp/decoder";
import { TypeMapping } from "../../../lib/resp/types";

// Mirror of the parser presets in lib/DataHandler.ts. The legacy preset is the
// contract that keeps RESP3 replies byte-for-byte shaped like RESP2, so a
// client pointed at a RESP3 server returns the same JavaScript types as one
// pointed at a RESP2 server. These fixtures pin that contract independently
// of the network and the ready/handshake flow.
const legacyTypeMapping: TypeMapping = {
  [RESP_TYPES.SIMPLE_STRING]: Buffer,
  [RESP_TYPES.BLOB_STRING]: Buffer,
  [RESP_TYPES.VERBATIM_STRING]: Buffer,
  [RESP_TYPES.BIG_NUMBER]: String,
  [RESP_TYPES.DOUBLE]: Buffer,
  [RESP_TYPES.BOOLEAN]: Number,
  [RESP_TYPES.MAP]: Array,
  [RESP_TYPES.SET]: Array,
};

const resp3TypeMapping: TypeMapping = {
  [RESP_TYPES.SIMPLE_STRING]: Buffer,
  [RESP_TYPES.BLOB_STRING]: Buffer,
  [RESP_TYPES.VERBATIM_STRING]: Buffer,
  [RESP_TYPES.BIG_NUMBER]: String,
  [RESP_TYPES.SET]: Array,
};

function decode(chunk: string, typeMapping: TypeMapping): unknown {
  let captured: unknown;
  const decoder = new Decoder({
    getTypeMapping: () => typeMapping,
    onReply: (reply) => {
      captured = reply;
    },
    onErrorReply: () => {},
    onPush: () => {},
  });
  decoder.write(Buffer.from(chunk));
  return captured;
}

describe("RESP3 legacy type mapping", () => {
  it("decodes doubles as buffers so command encoding still decides string-vs-buffer", () => {
    const reply = decode(",19.9\r\n", legacyTypeMapping);
    assert.ok(Buffer.isBuffer(reply));
    assert.equal((reply as Buffer).toString(), "19.9");
  });

  it("preserves the textual form of negative doubles instead of coercing to a number", () => {
    const reply = decode(",-1\r\n", legacyTypeMapping);
    assert.ok(Buffer.isBuffer(reply));
    assert.equal((reply as Buffer).toString(), "-1");
  });

  it("decodes booleans to the RESP2 integer shape (1/0)", () => {
    assert.equal(decode("#t\r\n", legacyTypeMapping), 1);
    assert.equal(decode("#f\r\n", legacyTypeMapping), 0);
  });

  it("decodes big numbers to strings so they never lose precision to a JS number", () => {
    const reply = decode("(9007199254740993\r\n", legacyTypeMapping);
    assert.equal(typeof reply, "string");
    assert.equal(reply, "9007199254740993");
  });

  it("flattens maps into the RESP2 alternating-key-value array shape", () => {
    const map =
      "%2\r\n" + "$1\r\na\r\n" + "$1\r\n1\r\n" + "$1\r\nb\r\n" + "$1\r\n2\r\n";
    const reply = decode(map, legacyTypeMapping) as Buffer[];
    assert.deepEqual(
      reply.map((item) => item.toString()),
      ["a", "1", "b", "2"]
    );
  });

  it("flattens sets into arrays", () => {
    const set = "~2\r\n$1\r\nx\r\n$1\r\ny\r\n";
    const reply = decode(set, legacyTypeMapping) as Buffer[];
    assert.deepEqual(
      reply.map((item) => item.toString()),
      ["x", "y"]
    );
  });

  it("keeps null elements in position inside an array (expired key in a batch)", () => {
    const batch = "*3\r\n$2\r\n10\r\n_\r\n$2\r\n30\r\n";
    const reply = decode(batch, legacyTypeMapping) as unknown[];
    assert.equal(reply.length, 3);
    assert.equal((reply[0] as Buffer).toString(), "10");
    assert.equal(reply[1], null);
    assert.equal((reply[2] as Buffer).toString(), "30");
  });

  it("decodes a null double reply to null", () => {
    assert.equal(decode("_\r\n", legacyTypeMapping), null);
  });

  describe("stringNumbers overlay", () => {
    // `stringNumbers` asks for every numeric as a string. It overlays the
    // preset for both the integer and double wire types.
    const stringNumbersMapping: TypeMapping = {
      ...legacyTypeMapping,
      [RESP_TYPES.NUMBER]: String,
      [RESP_TYPES.DOUBLE]: String,
    };

    it("renders TTL sentinel values as distinct strings that never collapse", () => {
      assert.equal(decode(":-1\r\n", stringNumbersMapping), "-1");
      assert.equal(decode(":-2\r\n", stringNumbersMapping), "-2");
      assert.notEqual(
        decode(":-1\r\n", stringNumbersMapping),
        decode(":-2\r\n", stringNumbersMapping)
      );
    });

    it("renders doubles as strings", () => {
      assert.equal(decode(",19.9\r\n", stringNumbersMapping), "19.9");
    });
  });

  describe("native resp3 mapping differs on purpose", () => {
    it("decodes doubles as numbers and maps as plain objects", () => {
      assert.equal(decode(",19.9\r\n", resp3TypeMapping), 19.9);
      const map = "%1\r\n" + "$1\r\na\r\n" + "$1\r\nb\r\n";
      assert.deepEqual(decode(map, resp3TypeMapping), { a: Buffer.from("b") });
    });
  });
});
