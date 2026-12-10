const { test } = require("node:test");
const assert = require("node:assert/strict");
const { generateDraft } = require("../src/utils/aiAutomation");
const input = { purpose: "support", message: "Where is my booking?", facts: "", language: "English" };
test("extracts a completed reply and disables provider storage", async () => {
  const reply = await generateDraft(input, async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(JSON.parse(options.body).store, false);
    return { ok: true, json: async () => ({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Please share the booking ID." }] }] }) };
  });
  assert.equal(reply, "Please share the booking ID.");
});
test("rejects incomplete and overlong responses", async () => {
  for (const [status, text] of [["incomplete", "Partial"], ["completed", "x".repeat(1001)]]) {
    await assert.rejects(generateDraft(input, async () => ({ ok: true, json: async () => ({ status, output: [{ type: "message", content: [{ type: "output_text", text }] }] }) })), /invalid draft/);
  }
});
test("provider errors do not expose upstream response content", async () => {
  await assert.rejects(generateDraft(input, async () => ({ ok: false })), /AI provider unavailable/);
});
