const { createSubscriptionService } = require('../services/subscriptionService');

function createSubscriptionGate(prisma) {
  const service = createSubscriptionService(prisma);
  return async (req, res, next) => {
    try {
      const result = await service.access(req.auth.user);
      if (!result.hasAccess) {
        return res.status(402).json({
          success: false,
          code: 'SUBSCRIPTION_REQUIRED',
          message: 'Tính năng nâng cao này chỉ dành cho gói SupplyMind VIP. Vui lòng gia hạn gói 19.000đ/tháng để sử dụng.',
          subscription: result.subscription,
        });
      }
      req.subscription = result.subscription;
      next();
    } catch (error) { next(error); }
  };
}

module.exports = { createSubscriptionGate };
