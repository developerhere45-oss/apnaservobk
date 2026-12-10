const PlatformSetting = require("../models/PlatformSetting");
const defaults = { enabled: false, aiReplies: true, assignEmployees: true, notifications: true, whatsapp: false, language: "English", knowledge: "", maxEmployeeTickets: 30 };
async function settings() {
  const row = await PlatformSetting.findOne({ key: "ai_automation" });
  return { ...defaults, ...(row?.value || {}) };
}
module.exports = { defaults, settings };
