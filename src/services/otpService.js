const crypto = require("crypto");
const admin = require("firebase-admin");
const OtpChallenge = require("../models/OtpChallenge");

const configuredOtpTtl = Number(process.env.OTP_TTL_SECONDS || 300);
const OTP_TTL_SECONDS = Number.isFinite(configuredOtpTtl)
  ? Math.min(600, Math.max(120, Math.round(configuredOtpTtl)))
  : 300;
// Widget endpoints are distinct from template SendOTP. Ignore old URL overrides
// that may point to the other product after a provider migration.
const MSG91_SENDOTP_URL = "https://api.msg91.com/api/v5/widget/sendOtp";
const MSG91_VERIFYOTP_URL = "https://api.msg91.com/api/v5/widget/verifyOtp";

function normalizeIndianPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const withoutCountry = digits.length > 10 && digits.startsWith("91") ? digits.slice(2) : digits;
  if (!/^[6-9]\d{9}$/.test(withoutCountry)) {
    const error = new Error("Valid 10 digit Indian mobile number is required");
    error.statusCode = 400;
    throw error;
  }
  return withoutCountry;
}

function generateOtp() {
  return String(crypto.randomInt(100000, 999999));
}

function msg91Authkey() {
  return String(process.env.MSG91_AUTH_KEY || process.env.MSG91_AUTHKEY || "").trim();
}

function msg91TokenAuth() {
  return String(
    process.env.MSG91_TOKEN_AUTH ||
    process.env.MSG91_TOKEN ||
    process.env.MSG91_AUTH_TOKEN ||
    ""
  ).trim();
}

function msg91WidgetId() {
  return String(process.env.MSG91_WIDGET_ID || process.env.MSG91_WIDGETID || "").trim();
}

function msg91TemplateId() {
  return String(process.env.MSG91_TEMPLATE_ID || "").trim();
}

function msg91Provider() {
  if (msg91WidgetId() && (msg91TokenAuth() || msg91Authkey())) return "msg91";
  if (msg91TemplateId() && msg91Authkey()) return "msg91_template";
  return null;
}

function msg91Configured() {
  return Boolean(msg91Provider());
}

function otpStatus() {
  const authkey = msg91Authkey();
  const tokenAuth = msg91TokenAuth();
  const widgetId = msg91WidgetId();
  return {
    configured: msg91Configured(),
    provider: msg91Provider(),
    templateIdPresent: Boolean(msg91TemplateId()),
    authkeyPresent: Boolean(authkey),
    tokenAuthPresent: Boolean(tokenAuth),
    effectiveWidgetCredential: tokenAuth ? "tokenAuth" : authkey ? "authkey-compatibility" : null,
    widgetIdPresent: Boolean(widgetId),
    widgetIdMasked: widgetId ? `${widgetId.slice(0, 4)}...${widgetId.slice(-4)}` : null,
    authkeyLength: authkey.length,
    authkeyLooksMasked: /[*\s]/.test(authkey),
    tokenAuthLength: tokenAuth.length,
    tokenAuthLooksMasked: /[*\s]/.test(tokenAuth),
    credentialsIdentical: Boolean(authkey && tokenAuth && authkey === tokenAuth),
    sendEndpoint: msg91Provider() === "msg91" ? MSG91_SENDOTP_URL : "https://control.msg91.com/api/v5/otp",
    verifyEndpoint: msg91Provider() === "msg91" ? MSG91_VERIFYOTP_URL : "https://control.msg91.com/api/v5/otp/verify"
  };
}

function localFallbackAllowed() {
  return process.env.NODE_ENV !== "production" && process.env.OTP_ALLOW_LOCAL_FALLBACK === "true";
}

function msg91Headers(extraHeaders = {}) {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...extraHeaders
  };
}

async function requestJson(url, payload, extraHeaders = {}, method = "POST") {
  const response = await fetch(url, {
    method,
    signal: AbortSignal.timeout(8000),
    headers: msg91Headers(extraHeaders),
    body: method === "GET" ? undefined : JSON.stringify(payload)
  });
  const text = await response.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch (_) {
    json = { message: text };
  }
  if (!response.ok) {
    const error = new Error(json.message || json.error || "OTP provider request failed");
    error.statusCode = response.status;
    error.details = json;
    throw error;
  }
  return json;
}

function providerRequestId(payload) {
  return String(
    payload.request_id ||
    payload.requestId ||
    payload.reqId ||
    payload.data?.request_id ||
    payload.data?.requestId ||
    payload.data?.reqId ||
    payload.message ||
    ""
  );
}

function templateUrl(path, parameters) {
  const url = new URL("https://control.msg91.com/api/v5/" + path);
  for (const [key, value] of Object.entries(parameters)) {
    url.searchParams.set(key, String(value));
  }
  return url;
}

async function sendTemplateOtp(phone) {
  const url = templateUrl("otp", {
    template_id: msg91TemplateId(),
    mobile: `91${phone}`,
    otp_length: 6,
    otp_expiry: Math.ceil(OTP_TTL_SECONDS / 60)
  });
  try {
    const result = await requestJson(url, {}, { authkey: msg91Authkey() });
    if (result.type === "success") return result;
  } catch (_) {
    // Provider bodies and URLs can contain credentials or customer information.
  }
  const error = new Error("OTP delivery failed");
  error.publicMessage = "Unable to send OTP right now. Please try again later.";
  error.statusCode = 503;
  throw error;
}

async function verifyTemplateOtp(challenge, otp) {
  let result;
  try {
    result = await requestJson(
      templateUrl("otp/verify", { mobile: `91${challenge.phone}`, otp }),
      undefined,
      { authkey: msg91Authkey() },
      "GET"
    );
  } catch (_) {
    const error = new Error("OTP verification provider unavailable");
    error.statusCode = 503;
    error.publicMessage = "Unable to verify OTP right now. Please try again.";
    throw error;
  }
  if (result.type !== "success") return false;
  // Claim successful verification once even when two verify requests overlap.
  const consumed = await OtpChallenge.findOneAndUpdate(
    { _id: challenge.id, consumedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { consumedAt: new Date() } },
    { new: true }
  );
  return Boolean(consumed);
}

function widgetRequest(payload) {
  const tokenAuth = msg91TokenAuth();
  return {
    payload: { widgetId: msg91WidgetId(), ...payload, ...(tokenAuth ? { tokenAuth } : {}) },
    headers: tokenAuth ? {} : { authkey: msg91Authkey() }
  };
}

async function sendWidgetOtp(phone) {
  const request = widgetRequest({ identifier: `91${phone}` });
  try {
    const result = await requestJson(MSG91_SENDOTP_URL, request.payload, request.headers);
    if (result.type === "success" && providerRequestId(result)) return result;
  } catch (_) {
    // Keep provider responses and credentials out of client errors and logs.
  }
  const error = new Error("OTP delivery failed");
  error.statusCode = 503;
  error.publicMessage = "Unable to send OTP right now. Please try again later.";
  throw error;
}

async function verifyProviderOtp(challenge, otp) {
  const request = widgetRequest({ reqId: challenge.providerRequestId, otp });
  let result;
  try {
    result = await requestJson(MSG91_VERIFYOTP_URL, request.payload, request.headers);
  } catch (_) {
    const error = new Error("OTP verification provider unavailable");
    error.statusCode = 503;
    error.publicMessage = "Unable to verify OTP right now. Please try again.";
    throw error;
  }
  if (result.type !== "success") return false;
  const consumed = await OtpChallenge.findOneAndUpdate(
    { _id: challenge.id, consumedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { consumedAt: new Date() } },
    { new: true }
  );
  return Boolean(consumed);
}

async function firebaseCustomTokenForPhone(phone, role) {
  const uid = `${role || "user"}_phone_91${phone}`;
  const phoneNumber = `+91${phone}`;
  let firebaseUser = await admin.auth().getUser(uid).catch((error) => {
    if (error.code === "auth/user-not-found") return null;
    throw error;
  });
  // Reuse accounts previously created by Firebase Phone Auth. Creating a
  // second UID with the same number fails after MSG91 has verified the OTP.
  if (!firebaseUser) {
    firebaseUser = await admin.auth().getUserByPhoneNumber(phoneNumber).catch((error) => {
      if (error.code === "auth/user-not-found") return null;
      throw error;
    });
  }
  if (!firebaseUser) {
    firebaseUser = await admin.auth().createUser({ uid, phoneNumber });
  }
  const token = await admin.auth().createCustomToken(firebaseUser.uid, {
    phone: phoneNumber,
    role: role || "user"
  });
  return { uid: firebaseUser.uid, customToken: token };
}

function loginRole(input) {
  const role = input.role || "user";
  if (!["user", "partner"].includes(role) || (input.purpose && input.purpose !== "login")) {
    const error = new Error("Invalid login request");
    error.statusCode = 400;
    throw error;
  }
  return role;
}

async function sendOtp(input = {}) {
  const phone = normalizeIndianPhone(input.phone);
  const role = loginRole(input);
  const reviewPhoneDigits = String(process.env.APP_REVIEW_PHONE || "").replace(/\D/g, "");
  const configuredReviewPhone = reviewPhoneDigits.length > 10 && reviewPhoneDigits.startsWith("91")
    ? reviewPhoneDigits.slice(2)
    : reviewPhoneDigits;
  const configuredReviewOtp = String(process.env.APP_REVIEW_OTP || "").trim();
  const isReviewAccount = role === "user"
    && configuredReviewPhone.length === 10
    && phone === configuredReviewPhone
    && /^\d{6}$/.test(configuredReviewOtp);
  const otp = isReviewAccount ? configuredReviewOtp : generateOtp();
  let provider = "local";
  let providerPayload = null;
  let requestId = "";

  if (isReviewAccount) {
    provider = "app_review";
  } else if (msg91Configured()) {
    provider = msg91Provider();
    providerPayload = provider === "msg91"
      ? await sendWidgetOtp(phone)
      : await sendTemplateOtp(phone);
    requestId = providerRequestId(providerPayload);
  } else if (!localFallbackAllowed()) {
    const error = new Error("OTP provider is not configured");
    error.statusCode = 503;
    error.publicMessage = "Unable to send OTP right now. Please try again later.";
    throw error;
  }

  // Start our validity window only after the provider has actually accepted
  // the send. Provider/network latency must never consume the user's OTP time.
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + OTP_TTL_SECONDS * 1000);

  const challenge = await OtpChallenge.createForOtp({
    phone,
    role,
    otp,
    expiresAt,
    provider,
    providerRequestId: requestId,
    providerPayload
  });

  return {
    requestId: challenge.id,
    expiresInSeconds: OTP_TTL_SECONDS,
    expiresIn: OTP_TTL_SECONDS,
    issuedAtMillis: issuedAt.getTime(),
    expiresAtMillis: expiresAt.getTime(),
    provider
  };
}

async function verifyOtp(input = {}) {
  const phone = normalizeIndianPhone(input.phone);
  const otp = String(input.otp || "").trim();
  const role = loginRole(input);
  if (!/^\d{4,8}$/.test(otp)) {
    const error = new Error("Valid OTP is required");
    error.statusCode = 400;
    throw error;
  }

  const requestId = String(input.requestId || "").trim();
  if (!/^[a-f\d]{24}$/i.test(requestId)) {
    const error = new Error("OTP expired or invalid");
    error.statusCode = 400;
    throw error;
  }

  // `phone` is encrypted with a random IV, so it cannot be queried by its
  // plaintext value. Load the one-time challenge by its unguessable id and
  // compare the decrypted values before asking the provider to verify it.
  const challenge = await OtpChallenge.findById(requestId);
  const challengeMatches = challenge
    && challenge.phone === phone
    && challenge.role === role
    && challenge.purpose === "login"
    && !challenge.consumedAt;

  if (!challengeMatches || challenge.expiresAt <= new Date() || challenge.attempts >= challenge.maxAttempts) {
    const error = new Error("OTP expired or invalid");
    error.statusCode = 400;
    throw error;
  }

  let verified = false;
  if (challenge.provider === "msg91" || challenge.provider === "msg91_template") {
    const reserved = await OtpChallenge.findOneAndUpdate(
      { _id: challenge.id, consumedAt: null, expiresAt: { $gt: new Date() },
        attempts: { $lt: challenge.maxAttempts } },
      { $inc: { attempts: 1 } },
      { new: true }
    );
    if (!reserved) {
      const error = new Error("OTP expired or invalid");
      error.statusCode = 400;
      throw error;
    }
    verified = challenge.provider === "msg91_template"
      ? await verifyTemplateOtp(challenge, otp)
      : await verifyProviderOtp(challenge, otp);
  } else {
    verified = await challenge.verifyOtp(otp);
  }

  if (!verified) {
    const error = new Error("Invalid OTP");
    error.statusCode = 400;
    throw error;
  }

  const firebase = await firebaseCustomTokenForPhone(phone, role);
  return {
    phone: `+91${phone}`,
    role,
    ...firebase
  };
}

module.exports = {
  sendOtp,
  otpStatus,
  verifyOtp
};
