const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  name: { type: String, required: true, maxlength: 100 },
  phone: { type: String, required: true, maxlength: 13 },
  city: { type: String, required: true, maxlength: 80 },
  email: { type: String, maxlength: 120 },
  profession: { type: String, required: true, maxlength: 80 },
  experience: { type: String, maxlength: 40 },
  about: { type: String, maxlength: 1500 },
  submissionId: { type: String, required: true, unique: true }
}, { timestamps: true });

module.exports = mongoose.model("WebsitePartnerApplication", schema);
