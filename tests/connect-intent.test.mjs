// Live transcript regressions (2027-01-01): "can we connect vercel"
// was improvised by the LLM into "I don't have a tool", and "hey" got
// generic assistant small talk. Both are deterministic exact phrases
// and must route before the LLM layer.
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:test-token";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
process.env.ENABLE_CLOUDFLARE = "true";
process.env.ENABLE_RENDER = "true";
delete process.env.DATABASE_URL;

import test from "node:test";
import assert from "node:assert/strict";

const { parse } = await import("../dist/nlp.js");

test("connect requests route to the connect flow", () => {
  for (const text of [
    "can we connect vercel",
    "connect vercel",
    "please connect my github account",
    "let's link render",
    "i want to connect cloudflare",
    "add another vercel account",
  ]) {
    const parsed = parse(text);
    assert.equal(parsed?.confidence, "exact", text);
    assert.equal(parsed?.command, "connect", text);
  }
  assert.deepEqual(parse("can we connect vercel")?.args, ["vercel"]);
});

test("greetings route home, not to the LLM", () => {
  for (const text of ["hey", "hi", "hello", "good morning"]) {
    const parsed = parse(text);
    assert.equal(parsed?.confidence, "exact", text);
    assert.equal(parsed?.command, "home", text);
  }
});
