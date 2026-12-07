const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function harness(options = {}) {
  let challenge;
  const calls = [];
  let tokenCount = 0;
  const env = { NODE_ENV: "production", MSG91_AUTH_KEY: "synthetic-key",
    MSG91_TEMPLATE_ID: "synthetic-template", ...options.env };
  const model = {
    async createForOtp(input) {
      challenge = { ...input, id: "a".repeat(24), purpose: "login", attempts: 0,
        maxAttempts: 5, consumedAt: null, async save() {} };
      return challenge;
    },
    async findById() { return challenge; },
    async findOneAndUpdate(filter, update) {
      if (!challenge || challenge.consumedAt || challenge.expiresAt <= new Date()) return null;
      if (filter.attempts && challenge.attempts >= filter.attempts.$lt) return null;
      if (update.$inc) challenge.attempts++;
      if (update.$set) challenge.consumedAt = update.$set.consumedAt;
      return { ...challenge };
    }
  };
  const auth = {
    async getUser() { return { uid: "existing-firebase-user" }; },
    async createCustomToken(uid, claims) {
      tokenCount++;
      assert.equal(uid, "existing-firebase-user");
      assert.ok(["user", "partner"].includes(claims.role));
      return "synthetic-firebase-token";
    }
  };
  const context = {
    module: { exports: {} }, process: { env }, console,
    URL, AbortSignal, Date,
    require(name) {
      if (name === "firebase-admin") return { auth: () => auth };
      if (name === "../models/OtpChallenge") return model;
      return require(name);
    },
    async fetch(url, init) {
      calls.push({ url: new URL(url), ...init });
      if (options.failNetwork) throw new Error("synthetic network failure");
      const data = options.reply || { type: "success", request_id: "provider-id" };
      return { ok: options.httpOk !== false, status: options.httpOk === false ? 503 : 200,
        async text() { return JSON.stringify(data); } };
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/services/otpService.js"), "utf8"), context);
  return { service: context.module.exports, calls, get challenge() { return challenge; },
    get tokenCount() { return tokenCount; } };
}

for (const role of ["user", "partner"]) {
  test(role + " sends template OTP and preserves existing Firebase identity", async () => {
    const h = harness();
    const sent = await h.service.sendOtp({ phone: "+91 9876543210", role });
    assert.equal(sent.provider, "msg91_template");
    assert.equal(sent.expiresInSeconds, 300);
    assert.equal(sent.expiresIn, 300);
    assert.equal(h.calls[0].url.pathname, "/api/v5/otp");
    assert.equal(h.calls[0].url.searchParams.get("template_id"), "synthetic-template");
    assert.equal(h.calls[0].url.searchParams.get("mobile"), "919876543210");
    assert.equal(h.calls[0].headers.authkey, "synthetic-key");
    const verified = await h.service.verifyOtp({ phone: "9876543210", role,
      requestId: sent.requestId, otp: "123456" });
    assert.equal(verified.customToken, "synthetic-firebase-token");
    assert.equal(h.calls[1].method, "GET");
    assert.equal(h.calls[1].url.pathname, "/api/v5/otp/verify");
    assert.equal(h.calls[1].url.searchParams.get("otp"), "123456");
    await assert.rejects(h.service.verifyOtp({ phone: "9876543210", role,
      requestId: sent.requestId, otp: "123456" }));
    assert.equal(h.tokenCount, 1);
  });
}

test("missing template and widget fails closed", async () => {
  const h = harness({ env: { MSG91_TEMPLATE_ID: "", MSG91_WIDGET_ID: "" } });
  await assert.rejects(h.service.sendOtp({ phone: "9876543210" }), e =>
    e.statusCode === 503 && !e.publicMessage.includes("MSG91"));
  assert.equal(h.calls.length, 0);
});

test("provider rejection never exposes provider message", async () => {
  const h = harness({ reply: { type: "error", message: "Contact MSG91 secret detail" } });
  await assert.rejects(h.service.sendOtp({ phone: "9876543210" }), e =>
    e.statusCode === 503 && !e.message.includes("secret") && !e.publicMessage.includes("MSG91"));
});

test("network failures return safe send errors", async () => {
  const h = harness({ failNetwork: true });
  await assert.rejects(h.service.sendOtp({ phone: "9876543210" }), e => e.statusCode === 503);
});

test("invalid phone and privileged role rejected before sending", async () => {
  const h = harness();
  await assert.rejects(h.service.sendOtp({ phone: "123" }));
  await assert.rejects(h.service.sendOtp({ phone: "9876543210", role: "admin" }));
  assert.equal(h.calls.length, 0);
});

test("wrong role, expired challenge and exhausted attempts never verify remotely", async () => {
  const h = harness();
  const sent = await h.service.sendOtp({ phone: "9876543210", role: "user" });
  const input = { phone: "9876543210", role: "user", requestId: sent.requestId, otp: "123456" };
  await assert.rejects(h.service.verifyOtp({ ...input, role: "partner" }));
  h.challenge.attempts = 5;
  await assert.rejects(h.service.verifyOtp(input));
  h.challenge.attempts = 0;
  h.challenge.expiresAt = new Date(0);
  await assert.rejects(h.service.verifyOtp(input));
  assert.equal(h.calls.length, 1);
});

test("concurrent successful verification issues one token", async () => {
  const h = harness();
  const sent = await h.service.sendOtp({ phone: "9876543210" });
  const input = { phone: "9876543210", requestId: sent.requestId, otp: "123456" };
  const outcomes = await Promise.allSettled([h.service.verifyOtp(input), h.service.verifyOtp(input)]);
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(h.tokenCount, 1);
});

test("canonical auth key takes precedence over deactivated legacy key", async () => {
  const h = harness({ env: { MSG91_AUTHKEY: "old-key" } });
  await h.service.sendOtp({ phone: "9876543210" });
  assert.equal(h.calls[0].headers.authkey, "synthetic-key");
});
test("verification rejects provider errors and HTTP failures without a token", async () => {
  for (const failure of ["rejected", "http", "network"]) {
    const options = {};
    const h = harness(options);
    const sent = await h.service.sendOtp({ phone: "9876543210" });
    if (failure === "rejected") options.reply = { type: "error", message: "OTP not verified" };
    if (failure === "http") options.httpOk = false;
    if (failure === "network") options.failNetwork = true;
    await assert.rejects(h.service.verifyOtp({ phone: "9876543210",
      requestId: sent.requestId, otp: "123456" }));
    assert.equal(h.tokenCount, 0);
    assert.equal(h.challenge.consumedAt, null);
    assert.equal(h.challenge.attempts, 1);
  }
});
for (const role of ["user", "partner"]) {
  for (const credential of ["authkey", "tokenAuth"]) {
    test(role + " widget login with " + credential + " needs no template", async () => {
      const h = harness({ env: { MSG91_TEMPLATE_ID: "", MSG91_WIDGET_ID: "active-widget",
        MSG91_TOKEN_AUTH: credential === "tokenAuth" ? "widget-token" : "",
        MSG91_SENDOTP_URL: "https://api.msg91.com/api/v5/otp",
        MSG91_VERIFYOTP_URL: "https://api.msg91.com/api/v5/otp/verify" } });
      assert.equal(h.service.otpStatus().configured, true);
      assert.equal(h.service.otpStatus().provider, "msg91");
      const sent = await h.service.sendOtp({ phone: "9876543210", role });
      assert.equal(sent.provider, "msg91");
      assert.equal(h.calls[0].url.pathname, "/api/v5/widget/sendOtp");
      const body = JSON.parse(h.calls[0].body);
      assert.equal(body.widgetId, "active-widget");
      assert.equal(body.identifier, "919876543210");
      if (credential === "tokenAuth") {
        assert.equal(body.tokenAuth, "widget-token");
        assert.equal(h.calls[0].headers.token, undefined);
      } else {
        assert.equal(h.calls[0].headers.authkey, "synthetic-key");
      }
      const input = { phone: "9876543210", role, requestId: sent.requestId, otp: "123456" };
      const outcomes = await Promise.allSettled([h.service.verifyOtp(input), h.service.verifyOtp(input)]);
      assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
      assert.equal(h.tokenCount, 1);
      assert.equal(h.calls[1].url.pathname, "/api/v5/widget/verifyOtp");
      assert.equal(JSON.parse(h.calls[1].body).reqId, "provider-id");
    });
  }
}

test("widget request id from message is retained and error text cannot authenticate", async () => {
  const options = { env: { MSG91_WIDGET_ID: "active-widget", MSG91_TEMPLATE_ID: "" },
    reply: { type: "success", message: "widget-request-id" } };
  const h = harness(options);
  const sent = await h.service.sendOtp({ phone: "9876543210" });
  assert.equal(h.challenge.providerRequestId, "widget-request-id");
  options.reply = { type: "error", message: "OTP not verified successfully" };
  await assert.rejects(h.service.verifyOtp({ phone: "9876543210",
    requestId: sent.requestId, otp: "123456" }));
  assert.equal(h.tokenCount, 0);
  assert.equal(h.challenge.consumedAt, null);
});

test("configured widget takes precedence over a leftover template setting", async () => {
  const h = harness({ env: { MSG91_WIDGET_ID: "active-widget" } });
  await h.service.sendOtp({ phone: "9876543210" });
  assert.equal(h.calls[0].url.pathname, "/api/v5/widget/sendOtp");
});
