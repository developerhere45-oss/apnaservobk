const { z } = require("zod");
const { generateDraft, readiness } = require("../utils/aiAutomation");

const draftSchema = z.object({
  purpose: z.enum(["notification", "support", "complaint", "contact"]),
  message: z.string().trim().min(1).max(4000),
  facts: z.string().trim().max(6000).default(""),
  language: z.enum(["English", "Hindi", "Assamese", "Hinglish"]).default("English")
}).strict();

exports.status = async (req, res, next) => {
  try { res.json({ ...readiness(), settings: await require("../utils/automationSettings").settings() }); } catch (error) { next(error); }
};
const settingsSchema = z.object({
  enabled: z.boolean(), aiReplies: z.boolean(), assignEmployees: z.boolean(), notifications: z.boolean(), whatsapp: z.boolean(),
  language: z.enum(["English", "Hindi", "Assamese", "Hinglish"]), knowledge: z.string().max(6000), maxEmployeeTickets: z.number().int().min(1).max(200),
  promotionsEnabled: z.boolean().default(false), promotionStartHour: z.number().int().min(0).max(23).default(7),
  promotionEndHour: z.number().int().min(1).max(24).default(18), promotionTimezone: z.string().trim().min(1).max(64).default("Asia/Kolkata"),
  promotionIntervalHours: z.number().int().min(1).max(12).default(3), promotionService: z.string().trim().min(1).max(40).default("plumbing"),
  promotionTitle: z.string().trim().min(1).max(100).default("ApnaServo service alert")
}).strict();
exports.configure = async (req, res, next) => {
  try {
    const value = settingsSchema.parse(req.body);
    await require("../models/PlatformSetting").findOneAndUpdate({ key: "ai_automation" }, { $set: { value, updatedBy: req.auth?.email || "admin" } }, { upsert: true });
    res.json({ settings: value });
  } catch (error) { next(error); }
};
exports.deliveries = async (req, res, next) => {
  try {
    const rows = await require("../models/AutomationDelivery").find().select("ticketId channel state providerId receipt error createdAt").sort({ createdAt: -1 }).limit(100);
    res.json({ rows });
  } catch (error) { next(error); }
};
exports.tickets = async (req, res, next) => {
  try {
    const filter = req.employeeProfile ? { employeeId: req.employeeProfile._id } : {};
    const rows = await require("../models/SupportTicket").find(filter).sort({ lastUpdatedAt: -1 }).limit(100);
    res.json({ rows: rows.map(ticket => ({ id: String(ticket._id), ticketCode: ticket.ticketCode, channel: ticket.channel, assignedTo: ticket.assignedTo, status: ticket.status, humanTakeover: ticket.humanTakeover, automationError: ticket.automationError, conversation: ticket.conversation.slice(-30).map(message => ({ senderRole: message.senderRole, message: message.message, createdAt: message.createdAt })) })) });
  } catch (error) { next(error); }
};
const actionSchema = z.object({ ticketId: z.string().regex(/^[a-f\d]{24}$/i), humanTakeover: z.boolean().optional(), reply: z.string().trim().min(1).max(1000).optional(), requestId: z.string().uuid().optional() }).strict();
exports.ticketAction = async (req, res, next) => {
  try {
    const input = actionSchema.parse(req.body);
    const Ticket = require("../models/SupportTicket");
    const filter = { _id: input.ticketId, ...(req.employeeProfile ? { employeeId: req.employeeProfile._id } : {}) };
    const ticket = await Ticket.findOne(filter);
    if (!ticket) return res.status(404).json({ message: "Ticket not found" });
    if (input.reply && !input.requestId) return res.status(400).json({ message: "requestId required for replies" });
    if (input.humanTakeover !== undefined) await Ticket.updateOne(filter, { $set: { humanTakeover: input.humanTakeover, ...(input.humanTakeover ? {} : { automationEnabled: true, automationProcessedId: "" }) } });
    if (input.reply) {
      const replyId = `human:${input.requestId}`;
      await Ticket.updateOne({ ...filter, "conversation.clientMessageId": { $ne: replyId } }, { $set: { humanTakeover: true, lastUpdatedAt: new Date() }, $push: { conversation: { clientMessageId: replyId, senderRole: "support", senderName: req.employeeProfile?.name || "Support", message: input.reply, createdAt: new Date() } } });
      await require("../utils/supportAutomationWorker").enqueue(ticket, input.reply, `reply:${ticket._id}:${replyId}`);
    }
    res.json({ ok: true });
  } catch (error) { next(error); }
};
exports.retry = async (req, res, next) => {
  try {
    const input = z.object({ deliveryId: z.string().regex(/^[a-f\d]{24}$/i) }).strict().parse(req.body);
    const result = await require("../models/AutomationDelivery").updateOne({ _id: input.deliveryId, state: "failed" }, { $set: { state: "pending", error: "" } });
    if (!result.modifiedCount) return res.status(409).json({ message: "Only confirmed failed deliveries can be retried" });
    res.json({ ok: true });
  } catch (error) { next(error); }
};
exports.draft = async (req, res, next) => {
  try {
    const input = draftSchema.parse(req.body);
    if (!readiness().aiConfigured) return res.status(503).json({ message: "Set OPENAI_API_KEY and OPENAI_MODEL in the backend environment first." });
    const draft = await generateDraft(input);
    return res.json({ draft, sent: false });
  } catch (error) { next(error); }
};
