const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const path = require('node:path');
const fs = require('node:fs');

const { createAuthService, COOKIE_NAME, cookieOptions } = require('./services/authService');

const {
  createRequireAuth,
  requireRole,
} = require('./middlewares/authMiddleware');

const { createAuthRoutes } = require('./routes/authRoutes');
const { createUserRoutes } = require('./routes/userRoutes');
const { ROLES } = require('./config/roles');
const { createInventoryRoutes } = require('./routes/inventoryRoutes');
const { createSupplierRoutes } = require('./routes/supplierRoutes');
const { createCatalogRoutes } = require('./routes/catalogRoutes');
const { createProfileRoutes } = require('./routes/profileRoutes');
const { createRestockRoutes } = require('./routes/restockRoutes');
const { createAdvisorRoutes } = require('./routes/advisorRoutes');
const { createOrderRoutes } = require('./routes/orderRoutes');
const { createPasswordRoutes } = require('./routes/passwordRoutes');
const { createAdminRoutes } = require('./routes/adminRoutes');
const { createComplaintRoutes } = require('./routes/complaintRoutes');
const { createSupplierQuoteRoutes, createStoreQuoteRoutes } = require('./routes/quoteRoutes');
const { createSubscriptionRoutes } = require('./routes/subscriptionRoutes');
const { createContractRoutes } = require('./routes/contractRoutes');
const { createTaxRoutes } = require('./routes/taxRoutes');
const { createWalletRoutes, createAdminWalletRoutes } = require('./routes/walletRoutes');
const { createSubscriptionGate } = require('./middlewares/subscriptionMiddleware');
const { createNotificationRoutes } = require('./routes/notificationRoutes');

function createApp(prisma, config) {
  const app = express();

  const authService = createAuthService(prisma, config);
  const requireAuth = createRequireAuth(authService);

  app.disable('x-powered-by');

  if (config.trustProxyHops) {
    app.set('trust proxy', config.trustProxyHops);
  }

  // CORS
  app.use(
    cors({
      origin: (requestOrigin, callback) => {
        if (
          !requestOrigin ||
          config.allowedOrigins.includes(requestOrigin)
        ) {
          return callback(
            null,
            requestOrigin || config.origin
          );
        }

        return callback(null, false);
      },

      credentials: true,
    })
  );

  // Parse JSON
  app.use(
    express.json({
      limit: '16kb',
    })
  );

  // Parse cookies
  app.use(cookieParser());

  // API security middleware
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      // Exclude third-party webhooks (they are authenticated with their own API Key / HMAC signature)
      if (
        req.path.startsWith('/wallet/webhook/') ||
        req.path.startsWith('/api/wallet/webhook/') ||
        (req.originalUrl && req.originalUrl.includes('/wallet/webhook/'))
      ) {
        return next();
      }

      const origin = req.get('origin');

      if (
        req.get('X-CSRF-Protection') !== 'sg-restock-web' ||
        (origin && !config.allowedOrigins.includes(origin))
      ) {
        return res.status(403).json({
          success: false,
          message: 'Nguồn gửi yêu cầu không hợp lệ.',
        });
      }
    }

    next();
  });

  // Health check
  if (process.env.VERCEL === '1' || process.env.SQL_DOCUMENT_STORAGE === 'true') {
    app.use('/api', (req, res, next) => req.path === '/health' ? next() : require('./services/documentStorage').documentMiddleware(prisma)(req, res, next));
  }

  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      apiContractVersion: 1,
      capabilities: ['inventory.sales.batch', 'wallet.qr.status', 'orders.inventory.preview'],
    });
  });

  // Public endpoint đọc chế độ bảo trì sàn
  app.get('/api/system-notice', (req, res) => {
    try {
      const { getConfig } = require('./services/systemConfigService');
      const cfg = getConfig();
      res.json(cfg.systemNotice || {
        maintenanceMode: false,
        maintenanceMessage: '',
        maintenanceUntil: null,
      });
    } catch {
      res.json({ maintenanceMode: false, maintenanceUntil: null });
    }
  });

  // Middleware bảo vệ chế độ bảo trì hệ thống toàn sàn (Maintenance Mode)
  app.use('/api', async (req, res, next) => {
    try {
      const { getConfig } = require('./services/systemConfigService');
      const notice = getConfig()?.systemNotice;
      if (notice?.maintenanceMode) {
        // Cho phép các endpoint hoàn toàn công khai
        const allowed = [
          '/system-notice',
          '/health',
          '/auth/login',
          '/auth/logout',
        ];
        if (allowed.some((p) => req.path === p || req.path.startsWith(`${p}/`))) {
          return next();
        }

        // Xác thực token chính xác từ DB
        const token =
          (req.cookies && req.cookies[COOKIE_NAME]) ||
          (req.headers.authorization && req.headers.authorization.split(' ')[1]);

        if (token) {
          try {
            const auth = await authService.authenticate(token);
            if (auth && auth.user && auth.user.role === 'ADMIN') {
              req.auth = auth;
              return next();
            }
          } catch {}
        }

        // Nếu không phải ADMIN: xóa cookie của người dùng thường và trả về 503
        res.clearCookie(COOKIE_NAME, cookieOptions(config));
        return res.status(503).json({
          success: false,
          error: 'MAINTENANCE_MODE',
          message:
            notice.maintenanceMessage ||
            'Hệ thống đang bảo trì kỹ thuật định kỳ. Quý khách vui lòng quay lại sau.',
        });
      }
    } catch {}
    next();
  });

  // API root
  if (!config.serveWeb) {
    app.get('/', (req, res) =>
      res.json({
        name: 'SupplyMind AI API',
        status: 'running',
      })
    );
  }

  // =========================
  // API ROUTES
  // =========================

  app.use(
    '/api/auth',
    createAuthRoutes(authService, requireAuth, config)
  );

  app.use(
    '/api/auth',
    createPasswordRoutes(prisma, requireAuth, config)
  );

  app.use('/api/subscription', createSubscriptionRoutes(prisma, requireAuth, authService));

  const subscriptionGate = createSubscriptionGate(prisma);
  app.use('/api', (req, res, next) => {
    // Webhook endpoints are public and authenticated by API Key / signature
    if (
      req.path.startsWith('/wallet/webhook/') ||
      req.path.startsWith('/api/wallet/webhook/') ||
      (req.originalUrl && req.originalUrl.includes('/wallet/webhook/'))
    ) {
      return next();
    }

    const protectedRoots = [
      '/admin',
      '/users',
      '/inventory',
      '/supplier',
      '/catalog',
      '/orders',
      '/quotes',
      '/complaints',
      '/restock',
      '/advisor',
      '/wallet',
      '/notifications',
    ];
    const isProtected = protectedRoots.some(root => req.path === root || req.path.startsWith(`${root}/`));
    if (!isProtected) return next();
    return requireAuth(req, res, next);
  });

  app.use('/api/admin', createAdminRoutes(prisma, requireAuth, config));
  app.use('/api/notifications', createNotificationRoutes(prisma, requireAuth));

  app.use(
    '/api/users',
    createUserRoutes(prisma, requireAuth)
  );

  app.use(
    '/api/inventory',
    createInventoryRoutes(prisma, requireAuth, subscriptionGate)
  );

  app.use(
    '/api/supplier',
    createSupplierRoutes(prisma, requireAuth)
  );

  app.use(
    '/api/catalog',
    createCatalogRoutes(prisma, requireAuth)
  );

  app.use(
    '/api/orders',
    createOrderRoutes(prisma, requireAuth)
  );
  app.use('/api/quotes', createStoreQuoteRoutes(prisma, requireAuth));
  app.use('/api/supplier/quotes', createSupplierQuoteRoutes(prisma, requireAuth));
  app.use('/api/complaints', createComplaintRoutes(prisma, requireAuth));
  app.use('/api/contracts', createContractRoutes(prisma, requireAuth, config));
  app.use('/api/tax', createTaxRoutes());

  app.use(
    '/api/profile',
    createProfileRoutes(prisma, requireAuth, config)
  );

  app.use(
    '/api/restock',
    createRestockRoutes(prisma, requireAuth)
  );

  app.use(
    '/api/advisor',
    requireAuth,
    subscriptionGate,
    createAdvisorRoutes(prisma, requireAuth, config)
  );

  app.use(
    '/api/wallet',
    createWalletRoutes(prisma, requireAuth, config)
  );

  app.use(
    '/api/admin/wallet',
    createAdminWalletRoutes(prisma, requireAuth)
  );

  // =========================
  // WORKSPACES
  // =========================

  for (const [workspacePath, role] of [
    ['store', ROLES.STORE_OWNER],
    ['supplier', ROLES.SUPPLIER],
    ['admin', ROLES.ADMIN],
  ]) {
    app.get(
      `/api/workspaces/${workspacePath}`,
      requireAuth,
      requireRole(role),
      (req, res) => {
        res.json({
          success: true,
          user: req.auth.user,
          workspace: workspacePath,
        });
      }
    );
  }

  // =========================
  // SERVE STATIC UPLOADS
  // =========================
  const uploadsDir = path.join(__dirname, 'public/uploads');
  if (!require('./services/uploadStorage').sqlEnabled() && !fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  if (require('./services/uploadStorage').sqlEnabled()) app.get('/uploads/:filename', require('./services/uploadStorage').serveSqlUpload(prisma));
  app.use('/uploads', express.static(uploadsDir));

  // =========================
  // SERVE FRONTEND
  // =========================

  if (config.serveWeb) {
    const webRoot = path.join(__dirname, 'public');
    const index = path.join(webRoot, 'index.html');

    if (!fs.existsSync(index)) {
      throw new Error(
        'Chưa có web build. Chạy npm run deploy:prepare trước khi deploy.'
      );
    }

    app.use(
      express.static(webRoot, {
        index: false,
        dotfiles: 'deny',
      })
    );

    app.get('*', (req, res, next) => {
      let route;

      try {
        route = decodeURIComponent(req.path);
      } catch {
        return next();
      }

      if (
        route === '/api' ||
        route.startsWith('/api/') ||
        route.split('/').some((part) => part.startsWith('.')) ||
        path.extname(route) ||
        !req.accepts('html')
      ) {
        return next();
      }

      res.set('Cache-Control', 'no-cache');
      res.sendFile(index);
    });
  }

  // =========================
  // 404
  // =========================
app.get('/api/db-test', async (req, res) => {
  try {
    const result = await prisma.$queryRaw`SELECT 1 AS ok`;
    res.json({ success: true, result });
  } catch (error) {
    console.error('DB TEST ERROR:', error);
    res.status(500).json({
      success: false,
      name: error.name,
      message: error.message,
    });
  }
});
  app.use((req, res) =>
    res.status(404).json({
      success: false,
      message: 'Không tìm thấy API.',
      code: 'API_ROUTE_NOT_FOUND',
    })
  );

  // =========================
  // ERROR HANDLER
  // =========================

  app.use((error, req, res, next) => {
    if (
      error.type === 'entity.parse.failed' ||
      error.type === 'entity.too.large'
    ) {
      return res
        .status(error.status || 400)
        .json({
          success: false,
          message: 'Dữ liệu gửi lên không hợp lệ.',
        });
    }

    console.error('API error:', {
      name: error.name,
      code: error.code,
      message: error.message,
      stack: error.stack,
    });

    res.status(500).json({
      success: false,
      message: 'Máy chủ đang gặp sự cố. Vui lòng thử lại.',
    });
  });

  return app;
}

module.exports = {
  createApp,
};
