const crypto = require("node:crypto");
function configured() {
  return ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN", "WHATSAPP_GRAPH_VERSION"].every(key => Boolean(process.env[key]));
}
function validSignature(raw, signature, secret = process.env.WHATSAPP_APP_SECRET) {
  if (!secret || !Buffer.isBuffer(raw) || !/^sha256=[a-f0-9]{64}$/.test(signature || "")) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}
async function sendText(to, body, lastInboundAt, fetchImpl = fetch) {
  if (!configured()) throw new Error("whatsapp_not_configured");
  const age = Date.now() - new Date(lastInboundAt || 0).getTime();
  if (!Number.isFinite(age) || age < -60000 || age >= 24 * 60 * 60 * 1000) throw new Error("whatsapp_window_closed");
  if (!/^\d{7,15}$/.test(to) || !/^v\d+\.\d+$/.test(process.env.WHATSAPP_GRAPH_VERSION)) throw new Error("whatsapp_invalid_configuration");
  const response = await fetchImpl(`https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body: body.slice(0, 4000) } })
  });
  if (!response.ok) throw new Error(`whatsapp_http_${response.status}`);
  const result = await response.json();
  if (!result.messages?.[0]?.id) throw new Error("whatsapp_missing_receipt");
  return result.messages[0].id;
}
module.exports = { configured, validSignature, sendText };
