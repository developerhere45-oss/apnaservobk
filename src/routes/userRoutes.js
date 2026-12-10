const router = require("express").Router();
const { verifyFirebaseToken } = require("../middleware/authMiddleware");
const { assistanceCallLimiter, fcmTokenLimiter, profileWriteLimiter, userActivityLimiter } = require("../middleware/securityRateLimits");
const controller = require("../controllers/userController");

router.use(verifyFirebaseToken);
router.post("/profile", profileWriteLimiter, controller.upsertProfile);
router.get("/me", controller.me);
router.post("/fcm-token", fcmTokenLimiter, controller.saveFcmToken);
router.post("/activity", userActivityLimiter, controller.recordUserActivity);
router.post("/engagement/assistance-call", assistanceCallLimiter, controller.requestEngagementAssistanceCall);
router.post("/support-tickets/sync", profileWriteLimiter, controller.syncSupportTicket);
// Dedicated contact intake uses the same authenticated support conversation.
router.post("/contact", profileWriteLimiter, (req, res, next) => {
  req.body = { ...req.body, senderRole: "user", category: "contact", serverBot: true };
  return controller.syncSupportTicket(req, res, next);
});
router.get("/support-tickets/latest", controller.getLatestSupportTicket);
router.get("/support-tickets/:ticketId", controller.getSupportTicket);
router.post("/delete-account-request", profileWriteLimiter, controller.requestDeletion);
router.delete("/account", profileWriteLimiter, controller.deleteAccount);

module.exports = router;
