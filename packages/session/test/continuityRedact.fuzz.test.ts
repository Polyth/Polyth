import assert from "node:assert/strict";
import test from "node:test";
import { redactContinuity } from "../src/continuity.ts";
import { FUZZ_SEED, assertBoundedTime, forEachFuzzInput } from "./fuzzInput.ts";

const TOKENS = ["-----BEGIN ", "-----END ", "PRIVATE KEY-----", "RSA ", "OPENSSH ", "Bearer ", "sk-ant-abcdefgh", "ghp_abcdefghijkl", "password=", "api_key: ", "eyJa.b.c", "\"", "'"];
const KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfuzzbodyline\n-----END RSA PRIVATE KEY-----";

test("redactContinuity never throws and removes a PEM private key embedded anywhere", () => {
  forEachFuzzInput(TOKENS, (input) => {
    // Noise must not itself open a BEGIN marker that swallows the key into a larger block.
    const noise = input.replace(/-----BEGIN|PRIVATE KEY-----/g, "");
    for (const at of [0, Math.floor(noise.length / 2), noise.length]) {
      const text = `${noise.slice(0, at)}${KEY}${noise.slice(at)}`;
      const out = redactContinuity(text);
      assert.ok(!out.includes("MIIEowIBAAKCAQEAfuzzbodyline"), "key body survived");
    }
  });
});

test("redactContinuity removes known secrets wherever they appear", () => {
  forEachFuzzInput(TOKENS, (input) => {
    const secret = `s3cr3t-${FUZZ_SEED}`;
    assert.ok(!redactContinuity(`${input}${secret}${input}`, [secret]).includes(secret));
  });
});

test("redactContinuity still redacts real authorization credentials", () => {
  const cases: Array<[string, string]> = [
    ["Authorization: Bearer abcdefgh", "abcdefgh"],
    ["curl -H 'authorization: basic abcdefgh' https://x", "abcdefgh"],
    ["Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc", "eyJhbGciOiJIUzI1NiJ9.e30.abc"],
    ["Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["bearer 0123456789abcdef", "0123456789abcdef"],
    ["Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==", "QWxhZGRpbjpvcGVuIHNlc2FtZQ=="],
    ["Bearer abcdefghijklmnopqrstuvwxyz", "abcdefghijklmnopqrstuvwxyz"],
    ["HTTP_AUTHORIZATION=Bearer abcdefghij", "abcdefghij"],
    ["PROXY_AUTHORIZATION: Basic abcdefghij", "abcdefghij"],
  ];
  for (const [input, secret] of cases) {
    assert.ok(!redactContinuity(input).includes(secret), `${input} leaked ${secret}`);
  }
});

test("redactContinuity leaves ordinary words after basic and bearer alone", () => {
  for (const input of [
    "We moved the customer to the basic plan today.",
    "Basic authentication is off.",
    "the bearer of news arrived",
    "a basic understanding of the configuration",
    "Bearer and Basic are HTTP schemes.",
  ]) {
    assert.strictEqual(redactContinuity(input), input);
  }
});

test("redactContinuity handles 50k repetitions of each token in bounded time", () => {
  assertBoundedTime(TOKENS, (input) => redactContinuity(input));
});

test("redactContinuity replaces a short known secret only where it stands alone", () => {
  assert.strictEqual(redactContinuity("1420 рядків", ["42"]), "1420 рядків");
  assert.strictEqual(redactContinuity("код 42.", ["42"]), "код [redacted].");
  assert.strictEqual(redactContinuity("xlong-valuey", ["long-value"]), "x[redacted]y");
  // The pattern rules still apply whatever the value's length.
  assert.strictEqual(redactContinuity("password=42", []), "password=[redacted]");
});
