const router = require("express").Router();
const crypto = require("node:crypto");
const Ticket = require("../models/SupportTicket");
const Delivery = require("../models/AutomationDelivery");
const { validSignature } = require("../utils/whatsapp");
router.get("/", (req, res) => {
  if (process.env.WHATSAPP_VERIFY_TOKEN && req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === process.env.WHATSAPP_VERIFY_TOKEN) return res.status(200).send(String(req.query["hub.challenge"] || ""));
  return res.sendStatus(403);
});
router.post("/", require("express").raw({ type: "application/json", limit: "1mb" }), async (req, res, next) => {
  if (!validSignature(req.body, req.get("x-hub-signature-256"))) return res.sendStatus(401);
  try {
    let data;
    try { data = JSON.parse(req.body.toString("utf8")); } catch { return res.sendStatus(400); }
    for (const entry of data.entry || []) for (const change of entry.changes || []) {
      const value = change.value || {};
      if (value.metadata?.phone_number_id !== process.env.WHATSAPP_PHONE_NUMBER_ID) continue;
      for (const status of value.statuses || []) {
        await Delivery.updateOne({ providerId: status.id }, { $set: { receipt: String(status.status || "").slice(0, 30) } });
      }
      for (const message of value.messages || []) {
        if (!message.id || !/^\d{7,15}$/.test(message.from || "")) continue;
        const ticketCode = `WA-${crypto.createHash("sha256").update(message.from).digest("hex").slice(0, 24)}`;
        // One durable conversation per sender; a webhook retry never appends the same message twice.
        try { await Ticket.updateOne({ ticketCode }, { $setOnInsert: { ticketCode, channel: "whatsapp", whatsappId: message.from, source: "customer_support", status: "open", automationEnabled: true } }, { upsert: true }); } catch (error) { if (error.code !== 11000) throw error; }
        const timestamp = Number(message.timestamp) * 1000;
        if (!Number.isFinite(timestamp) || timestamp > Date.now() + 60000) continue;
        await Ticket.updateOne({ ticketCode, "conversation.clientMessageId": { $ne: message.id } }, {
          $push: { conversation: { clientMessageId: message.id, senderRole: "user", senderName: "WhatsApp customer", message: String(message.text?.body || `[${message.type || "unsupported"} message: please describe in text]`).slice(0, 4000), createdAt: new Date(timestamp) } },
          $max: { lastInboundAt: new Date(timestamp) },
          $set: { status: "open", lastUpdatedAt: new Date() }
        });
      }
    }
    return res.sendStatus(200);
  } catch (error) { next(error); }
});
module.exports = router;
