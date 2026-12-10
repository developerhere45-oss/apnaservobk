const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  key: { type: String, unique: true, required: true },
  ticketId: { type: mongoose.Schema.Types.ObjectId, ref: "SupportTicket", required: true },
  channel: { type: String, enum: ["app", "whatsapp"], required: true },
  message: { type: String, required: true },
  state: { type: String, enum: ["pending", "sending", "sent", "failed", "uncertain"], default: "pending", index: true },
  attempts: { type: Number, default: 0 },
  providerId: { type: String, default: "", index: true },
  receipt: { type: String, default: "" },
  error: { type: String, default: "" }
}, { timestamps: true });
schema.plugin(require("../utils/encryptedFieldsPlugin"), { fields: ["message"] });
module.exports = mongoose.model("AutomationDelivery", schema);
