const Application = require("../models/WebsitePartnerApplication");
const limits = { name: 100, phone: 20, city: 80, email: 120, profession: 80, experience: 40, about: 1500 };
const required = ["name", "phone", "city", "profession"];

exports.submit = async (req, res, next) => {
  const body = req.body || {};
  if (body.website) return res.status(400).json({ message: "Invalid application." });
  const submissionId = body.submissionId;
  if (typeof submissionId !== "string" || !/^[0-9a-f-]{36}$/i.test(submissionId)) {
    return res.status(400).json({ message: "Invalid application." });
  }
  const fields = {};
  for (const [key, limit] of Object.entries(limits)) {
    const raw = body[key] ?? "";
    if (typeof raw !== "string" || raw.length > limit) {
      return res.status(400).json({ message: "Check the information entered and try again." });
    }
    fields[key] = raw.trim();
  }
  fields.phone = fields.phone.replace(/[\s()+-]/g, "");
  if (required.some((key) => !fields[key]) || !/^\d{10,13}$/.test(fields.phone) ||
      (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email))) {
    return res.status(400).json({ message: "Check your required fields, phone number and email." });
  }
  try {
    await Application.updateOne({ submissionId }, { $setOnInsert: fields }, { upsert: true, runValidators: true });
    return res.status(201).json({ ok: true });
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.submissionId) return res.status(201).json({ ok: true });
    return next(error);
  }
};

exports.preview = (req, res, next) => list(req, res, next, "profession experience createdAt");
exports.list = (req, res, next) => list(req, res, next, "-submissionId -__v");

async function list(req, res, next, projection) {
  const before = req.query.before;
  if (before !== undefined && (typeof before !== "string" || !/^[0-9a-f]{24}$/i.test(before))) {
    return res.status(400).json({ message: "Invalid page cursor." });
  }
  try {
    const rows = await Application.find(before ? { _id: { $lt: before } } : {})
      .select(projection).sort({ _id: -1 }).limit(51).lean();
    const items = rows.slice(0, 50);
    res.set("Cache-Control", "private, no-store");
    return res.json({ items, nextCursor: rows.length > 50 ? items.at(-1)._id : null });
  } catch (error) {
    return next(error);
  }
};
