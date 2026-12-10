const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Ticket = require("../src/models/SupportTicket");
const Employee = require("../src/models/Employee");
const Setting = require("../src/models/PlatformSetting");
const Delivery = require("../src/models/AutomationDelivery");
const worker = require("../src/utils/supportAutomationWorker");
const whatsapp = require("../src/utils/whatsapp");
const { defaults } = require("../src/utils/automationSettings");
const config = { ...defaults, enabled: true, whatsapp: true };
let mongo, server, base;
before(async () => {
  process.env.ENCRYPTION_KEY = "1".repeat(64);
  process.env.OPENAI_API_KEY = "test-only"; process.env.OPENAI_MODEL = "mock";
  process.env.WHATSAPP_APP_SECRET = "test-secret"; process.env.WHATSAPP_VERIFY_TOKEN = "verify";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123"; process.env.WHATSAPP_ACCESS_TOKEN = "test-only"; process.env.WHATSAPP_GRAPH_VERSION = "v25.0";
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([Ticket.init(), Employee.init(), Setting.init(), Delivery.init()]);
  await Setting.create({ key: "ai_automation", value: config });
  const app = require("express")();
  app.use("/whatsapp", require("../src/routes/whatsappRoutes"));
  server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await mongoose.disconnect(); if (mongo) await mongo.stop(); });
let sequence = 0;
async function ticket(text = "Hello", extra = {}) {
  return Ticket.create({ ticketCode: `TEST-${++sequence}`, source: "customer_support", automationEnabled: true, conversation: [{ senderRole: "user", message: text, clientMessageId: crypto.randomUUID() }], ...extra });
}
test("webhook verification and tamper resistance", async () => {
  assert.equal((await fetch(`${base}/whatsapp?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=42`)).status, 403);
  assert.equal(await (await fetch(`${base}/whatsapp?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42`)).text(), "42");
  const raw = Buffer.from("{}"); const signature = `sha256=${crypto.createHmac("sha256", "test-secret").update(raw).digest("hex")}`;
  assert.equal(whatsapp.validSignature(raw, signature), true);
  assert.equal(whatsapp.validSignature(Buffer.from('{"x":1}'), signature), false);
  assert.equal((await fetch(`${base}/whatsapp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
});
test("duplicate WhatsApp callbacks persist one message", async () => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: "123" }, messages: [{ id: "wamid.test", from: "919999999999", type: "text", text: { body: "Hello" }, timestamp: String(Math.floor(Date.now()/1000)) }] } }] }] });
  const signature = `sha256=${crypto.createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  const send = () => fetch(`${base}/whatsapp`, { method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": signature }, body });
  assert.equal((await send()).status, 200); assert.equal((await send()).status, 200);
  const row = await Ticket.findOne({ whatsappId: "919999999999" });
  assert.equal(row.conversation.length, 1); assert.equal(row.conversation[0].message, "Hello");
});
test("AI app reply is persisted once and has a durable delivery", async () => {
  const row = await ticket();
  await worker.processTicket(row, config, { generateDraft: async () => "How can I help?" });
  await worker.processTicket(await Ticket.findById(row._id), config);
  const saved = await Ticket.findById(row._id);
  assert.equal(saved.conversation.length, 2); assert.equal(saved.conversation[1].message, "How can I help?");
  const raw = await Ticket.collection.findOne({ _id: row._id });
  assert.match(raw.conversation[1].message, /^enc:v2:/);
  assert.equal(await Delivery.countDocuments({ ticketId: row._id }), 1);
});
test("outbox recovers a saved reply after an interrupted enqueue", async () => {
  const row = await ticket();
  await Ticket.updateOne({ _id: row._id }, { $push: { conversation: { senderRole: "ai", message: "Saved before crash", clientMessageId: "automation:recovery" } } });
  await worker.processTicket(await Ticket.findById(row._id), config);
  assert.equal(await Delivery.countDocuments({ key: `reply:${row._id}:automation:recovery` }), 1);
});
test("a new customer message during generation suppresses the stale reply", async () => {
  const row = await ticket();
  await worker.processTicket(row, config, { generateDraft: async () => {
    await Ticket.updateOne({ _id: row._id }, { $push: { conversation: { senderRole: "user", message: "Actually, another question", clientMessageId: "next" } } }); return "Stale reply";
  } });
  assert.equal((await Ticket.findById(row._id)).conversation.length, 2);
  assert.equal(await Delivery.countDocuments({ ticketId: row._id }), 0);
});
test("employee cannot reply to another employee's ticket", async () => {
  const row = await ticket();
  let status;
  const response = { status(code) { status = code; return this; }, json() {} };
  await require("../src/controllers/aiAutomationController").ticketAction({ employeeProfile: { _id: new mongoose.Types.ObjectId() }, body: { ticketId: String(row._id), reply: "No", requestId: crypto.randomUUID() } }, response, error => { throw error; });
  assert.equal(status, 404); assert.equal((await Ticket.findById(row._id)).conversation.length, 1);
});
test("duplicate staff requests create one message and delivery", async () => {
  const row = await ticket(); const body = { ticketId: String(row._id), reply: "We are reviewing this", requestId: crypto.randomUUID() };
  const response = { json() {}, status() { return this; } };
  const action = require("../src/controllers/aiAutomationController").ticketAction;
  await action({ body }, response, error => { throw error; }); await action({ body }, response, error => { throw error; });
  assert.equal((await Ticket.findById(row._id)).conversation.length, 2);
  assert.equal(await Delivery.countDocuments({ ticketId: row._id }), 1);
});
test("safety and refund messages hand off without calling AI", async () => {
  const row = await ticket("I need a refund");
  await worker.processTicket(row, config, { generateDraft: async () => { throw new Error("must not call"); } });
  assert.equal((await Ticket.findById(row._id)).humanTakeover, true);
});
test("provider failure hands off and persists fallback", async () => {
  const row = await ticket("What services do you have?");
  await worker.processTicket(row, config, { generateDraft: async () => { throw new Error("offline"); } });
  const saved = await Ticket.findById(row._id);
  assert.equal(saved.humanTakeover, true); assert.match(saved.conversation[1].message, /temporarily unavailable/);
});
test("human takeover during generation suppresses AI reply", async () => {
  const row = await ticket();
  await worker.processTicket(row, config, { generateDraft: async () => { await Ticket.updateOne({ _id: row._id }, { $set: { humanTakeover: true } }); return "Draft"; } });
  assert.equal((await Ticket.findById(row._id)).conversation.length, 1);
});
test("client-owned bot conversations do not get automatic replies", async () => {
  const row = await ticket("Hello", { automationEnabled: false });
  await worker.processTicket(row, config, { generateDraft: async () => { throw new Error("must not call"); } });
  assert.equal((await Ticket.findById(row._id)).conversation.length, 1);
});
test("assignment uses eligible employees and enforces ticket capacity", async () => {
  const employee = await Employee.create({ name: "Support", email: "support@test.invalid", passwordHash: "test", status: "active", department: "support", permissions: { handleChats: true } });
  await Employee.create({ name: "Inactive", email: "inactive@test.invalid", passwordHash: "test", status: "inactive", permissions: { handleChats: true } });
  const first = await ticket(), second = await ticket();
  await worker.assignEmployee(first, { ...config, maxEmployeeTickets: 1 });
  await worker.assignEmployee(second, { ...config, maxEmployeeTickets: 1 });
  assert.equal(String((await Ticket.findById(first._id)).employeeId), String(employee._id));
  assert.equal((await Ticket.findById(second._id)).employeeId, null);
});
test("WhatsApp window and outgoing request shape", async () => {
  await assert.rejects(whatsapp.sendText("919999999999", "Hello", new Date(Date.now()-25*3600000)), /window_closed/);
  const id = await whatsapp.sendText("919999999999", "Hello", new Date(), async (url, request) => {
    assert.match(url, /graph.facebook.com\/v25.0\/123\/messages/);
    assert.equal(JSON.parse(request.body).text.body, "Hello");
    return { ok: true, json: async () => ({ messages: [{ id: "wamid.sent" }] }) };
  });
  assert.equal(id, "wamid.sent");
});
test("ambiguous WhatsApp failures are not resent automatically", async () => {
  await Delivery.deleteMany({});
  const row = await ticket("Hello", { channel: "whatsapp", whatsappId: "919999999999", lastInboundAt: new Date() });
  await worker.enqueue(row, "Hello", "uncertain-test"); let calls = 0;
  await worker.deliver(config, { sendText: async () => { calls++; throw new Error("timeout"); } });
  await worker.deliver(config, { sendText: async () => { calls++; return "bad"; } });
  assert.equal(calls, 1); assert.equal((await Delivery.findOne({ key: "uncertain-test" })).state, "uncertain");
});
test("app delivery persists notification and invokes push only once", async () => {
  await Delivery.deleteMany({});
  const User = require("../src/models/User");
  const ownerId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: ownerId, firebaseUid: "test-notify", fcmToken: "mock-token" });
  const row = await ticket("Hello", { userId: ownerId });
  await worker.enqueue(row, "Reply", "app-push-test"); let calls = 0;
  const dependencies = { sendPush: async payload => { calls++; assert.equal(payload.token, "mock-token"); return { successCount: 1, failureCount: 0 }; } };
  await worker.deliver(config, dependencies); await worker.deliver(config, dependencies);
  assert.equal(calls, 1);
  assert.equal(await require("../src/models/InAppNotification").countDocuments({ userId: ownerId }), 1);
  assert.equal((await Delivery.findOne({ key: "app-push-test" })).state, "sent");
});
test("disabled automation and WhatsApp switches prevent automatic replies", async () => {
  const row = await ticket("Hello", { channel: "whatsapp" });
  await worker.processTicket(row, { ...config, whatsapp: false }, { generateDraft: async () => { throw new Error("must not call"); } });
  assert.equal((await Ticket.findById(row._id)).conversation.length, 1);
  await Setting.updateOne({ key: "ai_automation" }, { $set: { value: { ...config, enabled: false } } });
  await worker.tick({ generateDraft: async () => { throw new Error("must not call"); } });
  assert.equal((await Ticket.findById(row._id)).conversation.length, 1);
  await Setting.updateOne({ key: "ai_automation" }, { $set: { value: config } });
});
