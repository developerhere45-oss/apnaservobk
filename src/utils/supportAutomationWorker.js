const crypto = require("node:crypto");
const Ticket = require("../models/SupportTicket");
const Delivery = require("../models/AutomationDelivery");
const Employee = require("../models/Employee");
const PlatformSetting = require("../models/PlatformSetting");
const { settings } = require("./automationSettings");
const { generateDraft, readiness } = require("./aiAutomation");
const whatsapp = require("./whatsapp");
const InAppNotification = require("../models/InAppNotification");
const User = require("../models/User");
const Partner = require("../models/Partner");
const { emitAdminEvent } = require("../sockets/bookingSocket");

function needsHuman(text) {
  return /\b(human|agent|employee|refund|fraud|scam|unsafe|danger|emergency|harassment|injur|damage|legal|payment|charged)\w*\b/i.test(text);
}
async function assignEmployee(ticket, config) {
  if (ticket.assignedTo || !config.assignEmployees) return;
  // A global lease serializes workload selection across processes.
  const key = "ai_assignment_lock";
  try { await PlatformSetting.updateOne({ key }, { $setOnInsert: { value: { until: new Date(0) } } }, { upsert: true }); } catch (error) { if (error.code !== 11000) throw error; }
  const owner = crypto.randomUUID();
  const lock = await PlatformSetting.findOneAndUpdate({ key, "value.until": { $lte: new Date() } }, { $set: { value: { until: new Date(Date.now() + 60000), owner } } }, { new: true });
  if (!lock) return;
  try {
    const employees = await Employee.find({ status: "active", "permissions.handleChats": true, department: { $in: ["support", "operations", "general"] } }).sort({ _id: 1 });
    const workloads = await Ticket.aggregate([{ $match: { status: { $nin: ["resolved", "closed"] }, employeeId: { $ne: null } } }, { $group: { _id: "$employeeId", count: { $sum: 1 } } }]);
    const loads = new Map(workloads.map(row => [String(row._id), row.count]));
    employees.sort((a, b) => (loads.get(String(a._id)) || 0) - (loads.get(String(b._id)) || 0));
    const employee = employees.find(row => (loads.get(String(row._id)) || 0) < config.maxEmployeeTickets);
    if (!employee) return;
    const result = await Ticket.updateOne({ _id: ticket._id, assignedTo: "" }, { $set: { assignedTo: employee.name, employeeId: employee._id }, $push: { timeline: { event: "auto_assigned", by: "automation", note: `Assigned to ${employee.employeeId || employee._id}` } } });
    if (result.modifiedCount) { ticket.assignedTo = employee.name; ticket.employeeId = employee._id; }
  } finally { await PlatformSetting.updateOne({ key, "value.owner": owner }, { $set: { "value.until": new Date(0) } }); }
}
async function enqueue(ticket, reply, key) {
  const channel = ticket.channel === "whatsapp" ? "whatsapp" : "app";
  try { await Delivery.updateOne({ key }, { $setOnInsert: { key, ticketId: ticket._id, channel, message: reply } }, { upsert: true }); } catch (error) { if (error.code !== 11000) throw error; }
}
async function processTicket(ticket, config, dependencies = {}) {
  if (ticket.channel === "whatsapp" && !config.whatsapp) return;
  await assignEmployee(ticket, config);
  // Recover an outbox write interrupted after a conversation message was saved.
  for (const message of ticket.conversation.slice(-30)) {
    if (/^(automation|human):/.test(message.clientMessageId || "")) await enqueue(ticket, message.message, `reply:${ticket._id}:${message.clientMessageId}`);
  }
  const latest = [...ticket.conversation].reverse().find(message => ["user", "partner", "support", "admin", "ai"].includes(message.senderRole));
  if (!latest) return;
  const messageId = String(latest._id);
  if (ticket.automationProcessedId === messageId) return;
  if (["support", "admin", "ai"].includes(latest.senderRole)) {
    // Human replies made in the existing support UI also reach WhatsApp.
    if (latest.senderRole === "ai" && latest.clientMessageId?.startsWith("automation:") || ticket.channel === "whatsapp" && ["support", "admin"].includes(latest.senderRole)) await enqueue(ticket, latest.message, `reply:${ticket._id}:${latest.clientMessageId || messageId}`);
    await Ticket.updateOne({ _id: ticket._id }, { $set: { automationProcessedId: messageId } });
    return;
  }
  if (!config.aiReplies || !ticket.automationEnabled || ticket.humanTakeover) return;
  let reply;
  let handoff = needsHuman(latest.message) || !readiness().aiConfigured;
  if (handoff) {
    reply = "Thank you for contacting ApnaServo. This needs a support team review. Please share the relevant details here; never share passwords, OTPs or payment PINs.";
  } else {
    try {
      reply = await (dependencies.generateDraft || generateDraft)({ purpose: ticket.category === "general" ? "support" : "complaint", message: latest.message, facts: config.knowledge, language: config.language });
    } catch {
      handoff = true;
      reply = "Thanks for your message. The AI assistant is temporarily unavailable. Your message is available to our support team for review.";
    }
  }
  const replyId = `automation:${messageId}`;
  // Check takeover and the latest message again after the provider call.
  const fresh = await Ticket.findById(ticket._id);
  const currentSettings = await settings();
  if (!currentSettings.enabled || !currentSettings.aiReplies) return;
  if (!fresh || fresh.humanTakeover || ["closed", "resolved"].includes(fresh.status) || String(fresh.conversation.at(-1)?._id) !== messageId) return;
  const result = await Ticket.updateOne({ _id: ticket._id, humanTakeover: false, status: { $nin: ["closed", "resolved"] }, $expr: { $eq: [{ $arrayElemAt: ["$conversation._id", -1] }, latest._id] }, "conversation.clientMessageId": { $ne: replyId } }, {
    $push: { conversation: { clientMessageId: replyId, senderRole: "ai", senderName: "ApnaServo AI Support", message: reply, createdAt: new Date() }, timeline: { event: "automation_reply", by: "automation", note: handoff ? "Human review requested" : "AI reply generated" } },
    $set: { automationProcessedId: messageId, humanTakeover: handoff, ...(handoff ? { priority: "high" } : {}), automationError: "", lastUpdatedAt: new Date() }
  });
  if (result.modifiedCount) {
    await enqueue(ticket, reply, `reply:${ticket._id}:${replyId}`);
    emitAdminEvent("support:ticket_updated", { ticketId: ticket.ticketCode });
  }
}
async function deliver(config, dependencies = {}) {
  // An interrupted external send is ambiguous. Do not automatically resend it.
  await Delivery.updateMany({ state: "sending", updatedAt: { $lt: new Date(Date.now() - 120000) } }, { $set: { state: "uncertain", error: "Delivery interrupted; verify before retrying" } });
  for (let i = 0; i < 20; i++) {
    const channels = [...(config.notifications ? ["app"] : []), ...(config.whatsapp && whatsapp.configured() ? ["whatsapp"] : [])];
    const job = await Delivery.findOneAndUpdate({ state: "pending", channel: { $in: channels } }, { $set: { state: "sending" }, $inc: { attempts: 1 } }, { new: true, sort: { createdAt: 1 } });
    if (!job) break;
    try {
      const ticket = await Ticket.findById(job.ticketId);
      if (!ticket) throw new Error("ticket_missing");
      if (job.channel === "whatsapp") {
        job.providerId = await (dependencies.sendText || whatsapp.sendText)(ticket.whatsappId, job.message, ticket.lastInboundAt);
      } else {
        const profile = ticket.partnerId ? await Partner.findById(ticket.partnerId) : await User.findById(ticket.userId);
        if (!profile) throw new Error("recipient_missing");
        const notificationId = new (require("mongoose").Types.ObjectId)(crypto.createHash("sha256").update(job.key).digest("hex").slice(0, 24));
        await InAppNotification.updateOne({ _id: notificationId }, { $setOnInsert: {
          recipientRole: ticket.partnerId ? "partner" : "user", userId: ticket.userId, partnerId: ticket.partnerId,
          recipientFirebaseUid: profile.firebaseUid || "", title: "ApnaServo support update", body: "You have a new support reply. Open ApnaServo to read it.",
          category: "support", type: "support:reply", actionType: "OPEN_SUPPORT", actionId: ticket.ticketCode,
          data: { ticketId: ticket.ticketCode, type: "support:reply", actionType: "OPEN_SUPPORT" }
        } }, { upsert: true });
        if (profile.fcmToken) {
          const result = await (dependencies.sendPush || require("./sendNotification"))({ token: profile.fcmToken, title: "ApnaServo support update", body: "You have a new support reply.", data: { ticketId: ticket.ticketCode, type: "support:reply", actionType: "OPEN_SUPPORT" } });
          if (result.failureCount) throw new Error("push_failed");
        }
      }
      job.state = "sent"; job.error = "";
    } catch (error) {
      job.state = job.channel === "whatsapp" && !/^whatsapp_(not_configured|window_closed|invalid_configuration|http_4\d\d)$/.test(error.message) ? "uncertain" : "failed";
      job.error = String(error.message).slice(0, 160);
    }
    await job.save();
  }
}
let running = false;
async function tick(dependencies = {}) {
  if (running) return;
  running = true;
  try {
    const config = await settings();
    if (!config.enabled) return;
    // Old tickets aren't automatically messaged on rollout.
    const candidates = await Ticket.find({ status: { $nin: ["resolved", "closed"] }, updatedAt: { $gte: new Date(Date.now() - 7 * 86400000) }, $or: [{ automationLockUntil: null }, { automationLockUntil: { $lte: new Date() } }] }).sort({ automationLockUntil: 1, updatedAt: 1 }).limit(30);
    for (const candidate of candidates) {
      const ticket = await Ticket.findOneAndUpdate({ _id: candidate._id, $or: [{ automationLockUntil: null }, { automationLockUntil: { $lte: new Date() } }] }, { $set: { automationLockUntil: new Date(Date.now() + 60000) } }, { new: true, timestamps: false });
      if (!ticket) continue;
      try { await processTicket(ticket, config, dependencies); }
      catch { await Ticket.updateOne({ _id: ticket._id }, { $set: { automationError: "Processing failed; will retry" } }, { timestamps: false }); }
      // Cooling down gives later tickets fair access and also survives restarts.
    }
    await deliver(config, dependencies);
  } finally { running = false; }
}
let timer;
function start() {
  if (timer) return;
  timer = setInterval(() => tick().catch(() => console.error("support_automation_tick_failed")), 15000);
  timer.unref();
}
module.exports = { tick, processTicket, assignEmployee, deliver, needsHuman, enqueue, start };
