const AdminNotification = require("../models/AdminNotification");
const PlatformSetting = require("../models/PlatformSetting");
const { settings } = require("./automationSettings");
const { generateDraft, readiness } = require("./aiAutomation");
const { deliverAdminNotification } = require("./adminNotificationDelivery");

const templates = {
  plumbing: "Pipe leak ho raha hai? Aaj hi trusted ApnaServo plumber book karo—fast help, clear pricing.",
  electrical: "Fan, switch ya wiring issue? ApnaServo ka verified electrician aaj ghar par bulao.",
  cleaning: "Ghar ki deep cleaning pending hai? ApnaServo se reliable cleaning partner book karo today.",
  ac: "AC cooling kam kar raha hai? ApnaServo se trained AC technician book karo before it gets worse."
};

function localHour(date = new Date(), timezone = "Asia/Kolkata") {
  return Number(new Intl.DateTimeFormat("en-IN", { hour: "2-digit", hour12: false, timeZone: timezone }).format(date));
}
function inWindow(date, config) { const hour = localHour(date, config.promotionTimezone); return hour >= config.promotionStartHour && hour < config.promotionEndHour; }
async function messageFor(config) {
  if (readiness().aiConfigured) { try { return await generateDraft({ purpose: "notification", message: `Create one short, honest service reminder about ${config.promotionService}.`, facts: "No fake urgency, no guaranteed pricing, include ApnaServo booking call to action.", language: config.language }); } catch { /* use safe fallback */ } }
  return templates[config.promotionService] || `Need a reliable ${config.promotionService} professional? Book verified help on ApnaServo today.`;
}
async function tick() {
  const config = await settings();
  if (!config.promotionsEnabled || !config.notifications || !inWindow(new Date(), config)) return;
  const now = new Date();
  const key = "ai_promotion_scheduler";
  const row = await PlatformSetting.findOne({ key });
  const last = row?.value?.lastSentAt ? new Date(row.value.lastSentAt) : null;
  if (last && now - last < config.promotionIntervalHours * 3600000) return;
  const message = String(await messageFor(config)).trim().slice(0, 500);
  const notification = await AdminNotification.create({ title: config.promotionTitle, message, targetType: "ALL_USERS", actionType: "OPEN_HOME", status: "sending", sentBy: "ai-promotion-scheduler", metadata: { aiPromotion: true, timezone: config.promotionTimezone } });
  try { await deliverAdminNotification(notification); await PlatformSetting.updateOne({ key }, { $set: { value: { lastSentAt: now.toISOString() } } }, { upsert: true }); }
  catch (error) { await AdminNotification.updateOne({ _id: notification._id }, { $set: { status: "failed" }, $push: { errorMessages: { code: "promotion_error", message: String(error.message || error).slice(0, 240) } } }); }
}
function startPromotionScheduler() { if (process.env.DISABLE_NOTIFICATION_SCHEDULER === "true") return; tick().catch(() => {}); const timer = setInterval(() => tick().catch(() => {}), 60000); timer.unref?.(); }
module.exports = { startPromotionScheduler, inWindow, localHour };
