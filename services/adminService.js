const notificationService = require('./notificationService');
const storeService = require('./storeService');
const verificationMailService = require('./verificationMailService');
const fs = require('node:fs');
const path = require('node:path');
const { Prisma } = require('@prisma/client');
const { moderateContent } = require('./contentModerationService');
const systemConfigService = require('./systemConfigService');
const { audit, problem, activeAccountWhere, verificationComplete } = require('./platformPolicy');
const { walletService, refundPaidOrder } = require('./walletService');
const { addCalendarMonth, MONTHLY_PRICE } = require('./subscriptionService');
const deliveryService = require('./deliveryService');
const {
  CLOSED_COMPLAINT_STATUSES,
  getComplaintWorkflow,
  evaluateAndApplyExpiredTimeouts,
  deleteWorkflowsByComplaintIds,
} = require('./complaintWorkflowService');
const PAGE_SIZE = 20;
const number = value => Number(value || 0);
const vnDate = date => new Date(date.getTime() + 7 * 3600000).toISOString().slice(0, 10);
const dateOnly = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && value >= '2020-01-01' && value <= '2100-12-31'
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
function textFilter(value, max = 150) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > max) throw problem(400, 'Bộ lọc không hợp lệ.');
  return value.trim();
}
function idParam(value) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) throw problem(400, 'Mã dữ liệu không hợp lệ.');
  return Number(value);
}
function pagination(query) {
  const page = query.page === undefined ? 1 : idParam(query.page);
  if (page > 100000) throw problem(400, 'Trang vượt giới hạn.');
  return { page, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE };
}
function period(query) {
  const today = vnDate(new Date());
  const defaultFrom = vnDate(new Date(Date.now() - 6 * 86400000));
  const from = textFilter(query.from || defaultFrom, 10);
  const to = textFilter(query.to || today, 10);
  const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '1900-01-01' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!valid(from) || !valid(to) || from > to) throw problem(400, 'Chọn khoảng ngày có thật, ngày bắt đầu không sau ngày kết thúc.');
  const start = new Date(from + 'T00:00:00+07:00');
  const end = new Date(new Date(to + 'T00:00:00+07:00').getTime() + 86400000);
  if (end - start > 366 * 86400000) throw problem(400, 'Mỗi báo cáo tối đa 366 ngày.');
  return { from, to, start, end, range: { gte: start, lt: end } };
}
function state(user) { return user.deletedAt ? 'DELETED' : !user.isActive ? 'BANNED' : user.suspendedUntil && user.suspendedUntil > new Date() ? 'SUSPENDED' : 'ACTIVE'; }
function partnerStatus(user, storeByUserId) {
  const baseState = state(user);
  if (baseState !== 'ACTIVE') return baseState;
  const roleCode = user.role?.code || user.role;
  if (roleCode === 'SUPPLIER') {
    return user.supplierProfile?.verificationStatus === 'APPROVED' ? 'ACTIVE' : 'INACTIVE';
  }
  if (roleCode === 'STORE_OWNER') {
    const store = storeByUserId?.get(Number(user.id));
    const st = store?.verificationStatus || (store?.isConfigured ? 'APPROVED' : 'DRAFT');
    return st === 'APPROVED' ? 'ACTIVE' : 'INACTIVE';
  }
  return baseState;
}
const subscriptionSelect = { id: true, status: true, trialStartedAt: true, trialEndsAt: true, currentPeriodStart: true, currentPeriodEnd: true, updatedAt: true };
const userSelect = { id: true, username: true, name: true, email: true, phone: true, isActive: true, suspendedUntil: true, lockReason: true, deletedAt: true, createdAt: true, updatedAt: true, role: { select: { code: true } }, subscription: { select: subscriptionSelect } };
const OPEN_ORDER_EXCLUDE_STATUSES = ['DELIVERED', 'COMPLETED', 'REJECTED', 'CANCELLED'];
function publicSubscription(subscription, now = new Date()) {
  if (!subscription) return { status: 'NOT_STARTED', hasAccess: true, accessEndsAt: null, updatedAt: null };
  const accessEndsAt = subscription.status === 'TRIAL' ? subscription.trialEndsAt : subscription.currentPeriodEnd;
  const hasAccess = Boolean(accessEndsAt && accessEndsAt > now && ['TRIAL', 'ACTIVE'].includes(subscription.status));
  return { ...subscription, status: hasAccess ? subscription.status : 'EXPIRED', hasAccess, accessEndsAt };
}
const publicAccount = user => ({ ...user, status: state(user), role: user.role.code, subscription: publicSubscription(user.subscription) });
const orderInclude = { supplier: { select: { id: true, businessName: true } }, buyer: { select: { name: true } } };
function settlementRow(order) {
  return { id: order.id, supplierId: order.supplierId, businessName: order.supplier.businessName, buyerName: order.buyer.name, subtotal: number(order.subtotal), total: number(order.total), commissionRate: order.commissionRate === null ? null : number(order.commissionRate), commissionAmount: order.commissionAmount === null ? null : number(order.commissionAmount), deliveredAt: order.deliveredAt, paidAt: order.commissionPaidAt, paymentReference: order.commissionPaymentReference, region: order.supplierRegion, paymentStatus: order.commissionAmount === null ? 'UNTRACKED' : number(order.commissionAmount) === 0 ? 'NO_FEE' : order.commissionPaidAt ? 'PAID' : 'UNPAID' };
}
function settlementWhere(query, dates) {
  const status = textFilter(query.status);
  if (!['', 'PAID', 'UNPAID', 'NO_FEE', 'UNTRACKED'].includes(status)) throw problem(400, 'Trạng thái đối soát không hợp lệ.');
  return {
    status: 'DELIVERED', deliveredAt: dates.range, ...(query.supplierId ? { supplierId: idParam(query.supplierId) } : {}),
    ...(status === 'PAID' ? { commissionPaidAt: { not: null } } : status === 'UNPAID' ? { commissionPaidAt: null, commissionAmount: { gt: 0 } } : status === 'NO_FEE' ? { commissionAmount: 0 } : status === 'UNTRACKED' ? { commissionAmount: null } : {})
  };
}
function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}
function serializeHoliday(row) {
  return {
    ...row,
    startDate: new Date(row.startDate).toISOString().slice(0, 10),
    endDate: new Date(row.endDate).toISOString().slice(0, 10),
    demandMultiplier: number(row.demandMultiplier),
  };
}
function cleanupUserLocalData(userId) {
  const key = String(userId);
  const dataDir = path.join(__dirname, '../data');

  try {
    const storesFile = path.join(dataDir, 'stores.json');
    if (fs.existsSync(storesFile)) {
      const stores = JSON.parse(fs.readFileSync(storesFile, 'utf8'));
      if (stores.stores && stores.stores[key]) {
        delete stores.stores[key];
        fs.writeFileSync(storesFile, JSON.stringify(stores, null, 2), 'utf8');
      }
    }
  } catch {}

  try {
    const contractsFile = path.join(dataDir, 'contracts.json');
    if (fs.existsSync(contractsFile)) {
      const contracts = JSON.parse(fs.readFileSync(contractsFile, 'utf8'));
      if (contracts.contracts && contracts.contracts[key]) {
        delete contracts.contracts[key];
        fs.writeFileSync(contractsFile, JSON.stringify(contracts, null, 2), 'utf8');
      }
    }
  } catch {}

  try {
    const walletsFile = path.join(dataDir, 'wallets.json');
    if (fs.existsSync(walletsFile)) {
      const wallets = JSON.parse(fs.readFileSync(walletsFile, 'utf8'));
      let changed = false;
      if (wallets.wallets && wallets.wallets[key]) {
        delete wallets.wallets[key];
        changed = true;
      }
      if (Array.isArray(wallets.transactions)) {
        const filtered = wallets.transactions.filter((t) => t.userId !== Number(userId));
        if (filtered.length !== wallets.transactions.length) {
          wallets.transactions = filtered;
          changed = true;
        }
      }
      if (changed) {
        fs.writeFileSync(walletsFile, JSON.stringify(wallets, null, 2), 'utf8');
      }
    }
  } catch {}

  try {
    const crFile = path.join(dataDir, 'consignment_requests.json');
    if (fs.existsSync(crFile)) {
      const crs = JSON.parse(fs.readFileSync(crFile, 'utf8'));
      if (Array.isArray(crs)) {
        const filtered = crs.filter(
          (r) => r.storeId !== Number(userId) && r.supplierId !== Number(userId)
        );
        if (filtered.length !== crs.length) {
          fs.writeFileSync(crFile, JSON.stringify(filtered, null, 2), 'utf8');
        }
      }
    }
  } catch {}
}

function holidayInput(body, requireVersion = false) {
  body = body && typeof body === 'object' ? body : {};
  const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  const description = typeof body.description === 'string' ? body.description.trim().replace(/\s+/g, ' ') : '';
  const keywords = typeof body.categoryKeywords === 'string'
    ? [...new Set(body.categoryKeywords.split(',').map(value => value.trim().replace(/\s+/g, ' ')).filter(Boolean))].join(', ')
    : '';
  const preparationDays = body.preparationDays;
  const demandMultiplier = body.demandMultiplier;
  if (name.length < 2 || name.length > 150) throw problem(400, 'Tên ngày lễ cần từ 2–150 ký tự.');
  const startDateStr = body.startDate || body.endDate;
  const endDateStr = body.endDate || body.startDate;
  if (!dateOnly(startDateStr) || !dateOnly(endDateStr) || startDateStr > endDateStr) throw problem(400, 'Chọn ngày lễ hợp lệ.');
  if (new Date(endDateStr) - new Date(startDateStr) > 31 * 86400000) throw problem(400, 'Một đợt ngày lễ tối đa 32 ngày.');
  if (!Number.isInteger(preparationDays) || preparationDays < 0 || preparationDays > 60) throw problem(400, 'Số ngày chuẩn bị cần là số nguyên từ 0–60.');
  if (typeof demandMultiplier !== 'number' || !Number.isFinite(demandMultiplier) || demandMultiplier < 1 || demandMultiplier > 5 || Math.abs(demandMultiplier * 100 - Math.round(demandMultiplier * 100)) > 0.000001) throw problem(400, 'Hệ số nhu cầu từ 1–5, tối đa 2 số thập phân.');
  if (!keywords || keywords.length > 1000) throw problem(400, 'Nhập nhóm hàng áp dụng, ngăn cách bằng dấu phẩy và tối đa 1.000 ký tự.');
  if (description.length > 500) throw problem(400, 'Mô tả tối đa 500 ký tự.');
  if (typeof body.isActive !== 'boolean') throw problem(400, 'Trạng thái cấu hình không hợp lệ.');
  if (requireVersion && !Number.isInteger(body.version)) throw problem(400, 'Tải lại cấu hình trước khi sửa.');
  return {
    data: {
      name,
      startDate: new Date(startDateStr + 'T00:00:00.000Z'),
      endDate: new Date(endDateStr + 'T00:00:00.000Z'),
      preparationDays,
      demandMultiplier,
      categoryKeywords: keywords,
      description: description || null,
      isActive: body.isActive,
    },
    version: body.version,
  };
}
function createAdminService(prisma, config) {
  async function listUsers(query) {
    const { page, skip, take } = pagination(query), q = textFilter(query.q), role = textFilter(query.role), status = textFilter(query.status);
    if (!['', 'STORE_OWNER', 'SUPPLIER'].includes(role) || !['', 'ACTIVE', 'INACTIVE', 'SUSPENDED', 'BANNED', 'DELETED'].includes(status)) throw problem(400, 'Vai trò hoặc trạng thái không hợp lệ.');

    const allStores = storeService.getAllStores();
    const storeByUserId = new Map(allStores.map(s => [Number(s.userId), s]));
    const approvedStoreUserIds = allStores
      .filter(s => (s.verificationStatus || (s.isConfigured ? 'APPROVED' : 'DRAFT')) === 'APPROVED')
      .map(s => Number(s.userId))
      .filter(Boolean);

    const andConditions = [];
    if (status === 'DELETED') {
      andConditions.push({ deletedAt: { not: null } });
    } else {
      andConditions.push({ deletedAt: null });
      if (status === 'BANNED') {
        andConditions.push({ isActive: false });
      } else if (status === 'SUSPENDED') {
        andConditions.push({ isActive: true, suspendedUntil: { gt: new Date() } });
      } else if (status === 'ACTIVE') {
        andConditions.push(activeAccountWhere(), {
          OR: [
            { role: { code: 'SUPPLIER' }, supplierProfile: { is: { verificationStatus: 'APPROVED' } } },
            { role: { code: 'STORE_OWNER' }, id: { in: approvedStoreUserIds.length ? approvedStoreUserIds : [-1] } },
          ],
        });
      } else if (status === 'INACTIVE') {
        andConditions.push(activeAccountWhere(), {
          OR: [
            {
              role: { code: 'SUPPLIER' },
              OR: [{ supplierProfile: { is: null } }, { supplierProfile: { is: { verificationStatus: { not: 'APPROVED' } } } }],
            },
            {
              role: { code: 'STORE_OWNER' },
              ...(approvedStoreUserIds.length ? { id: { notIn: approvedStoreUserIds } } : {}),
            },
          ],
        });
      }
    }

    if (q) {
      andConditions.push({ OR: ['username', 'name', 'email', 'phone'].map(field => ({ [field]: { contains: q } })) });
    }

    const where = {
      role: { code: role || { in: ['STORE_OWNER', 'SUPPLIER'] } },
      ...(andConditions.length ? { AND: andConditions } : {}),
    };
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: { ...userSelect, supplierProfile: { select: { verificationStatus: true } } },
        skip,
        take,
        orderBy: { id: 'desc' },
      }),
      prisma.user.count({ where }),
    ]);
    return {
      users: users.map(u => {
        const { supplierProfile: _sp, ...accountBase } = u;
        return { ...publicAccount(accountBase), status: partnerStatus(u, storeByUserId) };
      }),
      total,
      page,
      hasMore: skip + take < total,
    };
  }
const DEFAULT_ADMIN_REASON = 'Giải quyết vấn đề phát sinh';

  async function changeAccount(actorId, id, body) {
    const rawReason = textFilter(body.reason, 500);
    const reason = rawReason || DEFAULT_ADMIN_REASON;
    if (!['ACTIVE', 'SUSPENDED', 'BANNED'].includes(body.status) || typeof body.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(body.expectedUpdatedAt))) throw problem(400, 'Chọn trạng thái và tải lại tài khoản trước khi sửa.');
    const until = body.status === 'SUSPENDED' && typeof body.suspendedUntil === 'string' ? new Date(body.suspendedUntil) : null;
    if (body.status === 'SUSPENDED' && (!until || !Number.isFinite(until.getTime()) || until <= new Date() || until - new Date() > 366 * 86400000)) throw problem(400, 'Thời hạn khóa phải trong tương lai và tối đa 366 ngày.');
    return prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({ where: { id }, include: { role: true } });
      if (!user) throw problem(404, 'Không tìm thấy tài khoản.');
      if (id === actorId || !['STORE_OWNER', 'SUPPLIER'].includes(user.role.code)) throw problem(403, 'Chỉ quản lý khóa tài khoản chủ tạp hóa và chủ vựa.');
      if (user.deletedAt) throw problem(409, 'Tài khoản này đã bị xóa, không thể thay đổi trạng thái.');
      const data = { isActive: body.status !== 'BANNED', suspendedUntil: until, lockReason: reason };
      const changed = await tx.user.updateMany({ where: { id, updatedAt: new Date(body.expectedUpdatedAt) }, data });
      if (!changed.count) throw problem(409, 'Tài khoản đã thay đổi. Tải lại danh sách.');
      if (body.status !== 'ACTIVE') {
        await tx.authSession.deleteMany({ where: { userId: id } });
        await tx.passwordReset.deleteMany({ where: { userId: id } });
      }
      await audit(tx, actorId, 'ACCOUNT_STATUS_CHANGED', 'USER', id, { before: state(user), after: body.status, until, reason });
      return publicAccount(await tx.user.findUniqueOrThrow({ where: { id }, select: userSelect }));
    }, { isolationLevel: 'Serializable' });
  }
  async function unlockSubscription(actorId, id, body) {
    const reason = textFilter(body.reason, 500) || DEFAULT_ADMIN_REASON;
    return prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({ where: { id }, include: { role: true, subscription: true } });
      if (!user) throw problem(404, 'Không tìm thấy tài khoản.');
      if (id === actorId || !['STORE_OWNER', 'SUPPLIER'].includes(user.role.code)) throw problem(403, 'Chỉ cấp quyền sử dụng cho chủ tạp hóa và chủ vựa.');
      if (user.deletedAt) throw problem(409, 'Tài khoản này đã bị xóa, không thể gia hạn gói sử dụng.');
      if (!user.subscription) throw problem(409, 'Tài khoản chưa bắt đầu tháng dùng thử nên chưa cần mở khóa.');
      const before = publicSubscription(user.subscription);
      if (before.hasAccess) throw problem(409, 'Gói sử dụng của tài khoản vẫn còn hiệu lực.');
      const periodStart = new Date();
      const periodEnd = addCalendarMonth(periodStart);
      await tx.subscription.update({
        where: { id: user.subscription.id },
        data: {
          status: 'ACTIVE',
          monthlyPrice: MONTHLY_PRICE,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
        },
      });
      await audit(tx, actorId, 'SUBSCRIPTION_UNLOCKED_BY_ADMIN', 'SUBSCRIPTION', user.subscription.id, {
        userId: id, reason, periodStart, periodEnd, paymentCreated: false,
      });
      return publicAccount(await tx.user.findUniqueOrThrow({ where: { id }, select: userSelect }));
    }, { isolationLevel: 'Serializable' });
  }
  async function verifications(query) {
    const { page, skip, take } = pagination(query), status = textFilter(query.status), q = textFilter(query.q);
    if (!['', 'DRAFT', 'PENDING', 'APPROVED', 'REJECTED'].includes(status)) throw problem(400, 'Trạng thái xác minh không hợp lệ.');

    // 1. Fetch suppliers
    let supplierItems = [];
    try {
      const supplierWhere = {
        user: { deletedAt: null, role: { code: 'SUPPLIER' } },
        ...(status ? { verificationStatus: status } : {}),
      };
      const suppliers = await prisma.supplierProfile.findMany({
        where: supplierWhere,
        include: { user: { select: userSelect } },
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }]
      });
      supplierItems = suppliers.map(p => {
        const baseUser = publicAccount(p.user);
        const effectiveStatus = baseUser.status === 'ACTIVE' && p.verificationStatus !== 'APPROVED' ? 'INACTIVE' : baseUser.status;
        return {
          id: p.id,
          userId: p.userId,
          role: 'SUPPLIER',
          roleLabel: 'Chủ vựa',
          businessName: p.businessName,
          phone: p.user?.phone || '',
          taxCode: p.taxCode || '',
          warehouseAddress: p.warehouseAddress || '',
          region: p.region || null,
          legalRepresentative: p.legalRepresentative || null,
          bankName: p.bankName || null,
          bankAccountNumber: p.bankAccountNumber || null,
          bankAccountHolder: p.bankAccountHolder || null,
          bankQrImageUrl: null,
          verificationDocumentUrl: p.verificationDocumentUrl || null,
          verificationStatus: p.verificationStatus || 'DRAFT',
          verificationVersion: p.verificationVersion || 0,
          verificationNote: p.verificationNote || null,
          submittedAt: p.submittedAt ? new Date(p.submittedAt).toISOString() : null,
          reviewedAt: p.reviewedAt ? new Date(p.reviewedAt).toISOString() : null,
          deliveryFee: number(p.deliveryFee),
          deliveryRadiusKm: number(p.deliveryRadiusKm),
          user: { ...baseUser, status: effectiveStatus },
        };
      });
    } catch (err) {
      console.error('[ADMIN VERIFICATIONS] Failed to load suppliers:', err.message);
    }

    // 2. Fetch stores
    let storeItems = [];
    try {
      const allStores = storeService.getAllStores().filter(s => s.isConfigured);
      const storeUserIds = allStores.map(s => s.userId).filter(Boolean);
      let storeUsers = [];
      if (storeUserIds.length > 0) {
        try {
          storeUsers = await prisma.user.findMany({
            where: { id: { in: storeUserIds } },
            select: userSelect,
          });
        } catch (err) {
          // DB offline
        }
      }
      const storeUserMap = new Map(storeUsers.map(u => [u.id, u]));

      storeItems = allStores.map(s => {
        const u = storeUserMap.get(s.userId);
        if (u && u.deletedAt) return null;
        const st = s.verificationStatus || (s.isConfigured ? 'APPROVED' : 'DRAFT');
        const baseUser = u ? publicAccount(u) : {
          id: s.userId,
          name: s.storeName,
          username: 'store_' + s.userId,
          email: 'store_' + s.userId + '@supplymind.local',
          phone: s.storePhone,
          status: 'ACTIVE',
          role: 'STORE_OWNER',
          subscription: { status: 'TRIAL', hasAccess: true, accessEndsAt: null, updatedAt: null }
        };
        const userObj = {
          ...baseUser,
          status: baseUser.status === 'ACTIVE' && st !== 'APPROVED' ? 'INACTIVE' : baseUser.status,
        };
        return {
          id: s.userId,
          userId: s.userId,
          role: 'STORE_OWNER',
          roleLabel: 'Chủ tạp hóa',
          businessName: s.storeName || 'Tiệm Tạp Hóa',
          phone: s.storePhone || u?.phone || '',
          taxCode: s.taxCode || '',
          warehouseAddress: s.storeAddress || '',
          region: null,
          legalRepresentative: s.bankAccountHolder || u?.name || null,
          bankName: s.bankName || null,
          bankAccountNumber: s.bankAccountNumber || null,
          bankAccountHolder: s.bankAccountHolder || null,
          bankQrImageUrl: s.bankQrImageUrl || null,
          locationType: s.locationType || null,
          alleyDetail: s.alleyDetail || null,
          isAddressVerified: Boolean(s.isAddressVerified),
          latitude: s.latitude || null,
          longitude: s.longitude || null,
          verificationDocumentUrl: null,
          verificationStatus: st,
          verificationVersion: s.verificationVersion || 0,
          verificationNote: s.verificationNote || null,
          submittedAt: s.submittedAt || s.createdAt || null,
          reviewedAt: s.reviewedAt || null,
          deliveryFee: 0,
          deliveryRadiusKm: 0,
          user: userObj,
        };
      }).filter(Boolean);

      if (status) {
        storeItems = storeItems.filter(s => s.verificationStatus === status);
      }
    } catch (err) {
      console.error('[ADMIN VERIFICATIONS] Failed to load stores:', err.message);
    }

    let combined = [...supplierItems, ...storeItems];

    if (q) {
      const qLower = q.toLowerCase();
      combined = combined.filter(item =>
        (item.businessName && item.businessName.toLowerCase().includes(qLower)) ||
        (item.phone && item.phone.includes(q)) ||
        (item.taxCode && item.taxCode.toLowerCase().includes(qLower)) ||
        (item.warehouseAddress && item.warehouseAddress.toLowerCase().includes(qLower)) ||
        (item.user && item.user.username && item.user.username.toLowerCase().includes(qLower)) ||
        (item.user && item.user.email && item.user.email.toLowerCase().includes(qLower))
      );
    }

    combined.sort((a, b) => {
      const timeA = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
      const timeB = b.submittedAt ? new Date(b.submittedAt).getTime() : 0;
      if (timeB !== timeA) return timeB - timeA;
      return b.id - a.id;
    });

    const total = combined.length;
    const paginated = combined.slice(skip, skip + take);

    return { profiles: paginated, total, page, hasMore: skip + take < total };
  }
  async function review(actorId, id, body) {
    const rawNote = textFilter(body.note, 500);
    const note = body.status === 'APPROVED' ? null : rawNote;
    if (!['APPROVED', 'REJECTED'].includes(body.status) || !Number.isInteger(body.version)) {
      throw problem(400, 'Chọn kết quả và tải lại hồ sơ trước khi duyệt.');
    }
    if (body.status === 'REJECTED' && rawNote.length < 3) {
      throw problem(400, 'Vui lòng nhập lý do từ chối từ 3–500 ký tự.');
    }

    let isStore = body.role === 'STORE_OWNER';
    if (!isStore && body.role !== 'SUPPLIER') {
      const allStores = storeService.getAllStores();
      if (allStores.some(s => s.userId === id)) {
        isStore = true;
      }
    }

    if (isStore) {
      const store = storeService.updateStoreVerification(id, {
        status: body.status,
        note,
        actorId,
        expectedVersion: body.version,
      });

      let userEmail = null;
      let userName = store.storeName;
      try {
        const u = await prisma.user.findUnique({ where: { id } });
        if (u) {
          userEmail = u.email;
          if (u.name) userName = u.name;
        }
      } catch (err) {
        // DB fallback
      }
      if (!userEmail) {
        userEmail = 'store_' + id + '@supplymind.local';
      }

      if (body.status === 'APPROVED') {
        await verificationMailService.sendVerificationApprovedEmail({
          to: userEmail,
          recipientName: userName,
          roleLabel: 'Chủ tạp hóa',
        });
      } else {
        await verificationMailService.sendVerificationRejectedEmail({
          to: userEmail,
          recipientName: userName,
          roleLabel: 'Chủ tạp hóa',
          reason: rawNote,
        });
      }

      return {
        message: body.status === 'APPROVED'
          ? 'Đã xác minh hồ sơ tiệm tạp hóa thành công.'
          : 'Đã chuyển hồ sơ tiệm tạp hóa sang trạng thái Cần điều chỉnh.',
        profile: store,
      };
    }

    const txResult = await prisma.$transaction(async tx => {
      const profile = await tx.supplierProfile.findUnique({ where: { id }, include: { user: { include: { role: true } } } });
      if (!profile) throw problem(404, 'Không tìm thấy hồ sơ.');
      if (profile.user.role.code !== 'SUPPLIER' || !['PENDING', 'REJECTED'].includes(profile.verificationStatus)) throw problem(409, 'Chỉ có thể xét duyệt hồ sơ ở trạng thái Đang chờ duyệt hoặc Cần điều chỉnh.');
      if (body.status === 'APPROVED' && state(profile.user) !== 'ACTIVE') throw problem(409, 'Tài khoản đang bị khóa.');
      const changed = await tx.supplierProfile.updateMany({ where: { id, verificationVersion: body.version, verificationStatus: profile.verificationStatus }, data: { verificationStatus: body.status, verificationNote: note, reviewedAt: new Date(), reviewedBy: actorId, verificationVersion: { increment: 1 } } });
      if (!changed.count) throw problem(409, 'Hồ sơ đã thay đổi. Tải lại trước khi duyệt.');
      await audit(tx, actorId, 'SUPPLIER_VERIFICATION_REVIEWED', 'SUPPLIER', id, { before: profile.verificationStatus, after: body.status, note: rawNote || null });

      return {
        userEmail: profile.user.email,
        recipientName: profile.businessName || profile.user.name,
      };
    }, { isolationLevel: 'Serializable' });

    if (txResult.userEmail) {
      if (body.status === 'APPROVED') {
        await verificationMailService.sendVerificationApprovedEmail({
          to: txResult.userEmail,
          recipientName: txResult.recipientName,
          roleLabel: 'Chủ vựa',
        });
      } else {
        await verificationMailService.sendVerificationRejectedEmail({
          to: txResult.userEmail,
          recipientName: txResult.recipientName,
          roleLabel: 'Chủ vựa',
          reason: rawNote,
        });
      }
    }

    return { message: body.status === 'APPROVED' ? 'Đã xác minh hồ sơ, gian hàng có thể mở bán.' : 'Đã chuyển hồ sơ sang trạng thái Cần điều chỉnh.' };
  }

  async function settings() { const row = await prisma.platformSetting.findUniqueOrThrow({ where: { id: 1 } }); return { ...row, commissionRate: number(row.commissionRate) }; }
  async function changeRate(actorId, body) {
    const rate = body.commissionRate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100 || Math.abs(rate * 100 - Math.round(rate * 100)) > 0.000001 || !Number.isInteger(body.version)) throw problem(400, 'Tỷ lệ từ 0–100%, tối đa 2 số thập phân.');
    return prisma.$transaction(async tx => {
      const old = await tx.platformSetting.findUniqueOrThrow({ where: { id: 1 } });
      const result = await tx.platformSetting.updateMany({ where: { id: 1, version: body.version }, data: { commissionRate: rate, version: { increment: 1 } } });
      if (!result.count) throw problem(409, 'Mức phí vừa được người khác đổi. Tải lại trước khi lưu.');
      await audit(tx, actorId, 'COMMISSION_RATE_CHANGED', 'SETTING', 1, { before: old.commissionRate.toString(), after: String(rate) });
      return { commissionRate: rate, version: body.version + 1 };
    });
  }
  async function settlements(query, exportCsv = false) {
    const dates = period(query), where = settlementWhere(query, dates), { page, skip, take } = pagination(query);
    const total = await prisma.wholesaleOrder.count({ where });
    if (exportCsv && total > 10000) throw problem(400, 'Báo cáo vượt 10.000 đơn. Thu hẹp kỳ hoặc chọn một chủ vựa.');
    const [orders, totals, unpaid, suppliers] = await Promise.all([
      prisma.wholesaleOrder.findMany({ where, include: orderInclude, orderBy: [{ deliveredAt: 'desc' }, { id: 'desc' }], skip: exportCsv ? 0 : skip, take: exportCsv ? 10000 : take }),
      prisma.wholesaleOrder.aggregate({ where, _sum: { subtotal: true, commissionAmount: true } }),
      prisma.wholesaleOrder.aggregate({ where: { AND: [where, { commissionPaidAt: null }] }, _sum: { commissionAmount: true } }),
      prisma.wholesaleOrder.groupBy({ by: ['supplierId'], where, _sum: { commissionAmount: true, subtotal: true }, _count: true }),
    ]);
    const rows = orders.map(settlementRow);
    if (exportCsv) {
      const headings = ['Mã đơn', 'Chủ vựa', 'Ngày giao (VN)', 'Tiền hàng', 'Tỷ lệ %', 'Phí hoa hồng', 'Trạng thái', 'Ngày thu (VN)', 'Mã chứng từ'];
      const csv = '\uFEFF' + [headings, ...rows.map(row => [row.id, row.businessName, row.deliveredAt?.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }), row.subtotal, row.commissionRate, row.commissionAmount, { PAID: 'Đã thu', UNPAID: 'Chưa thu', NO_FEE: 'Miễn phí', UNTRACKED: 'Chưa có dữ liệu phí' }[row.paymentStatus], row.paidAt?.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }), row.paymentReference])].map(row => row.map(csvCell).join(',')).join('\r\n');
      return { csv, from: dates.from, to: dates.to };
    }
    const names = await prisma.supplierProfile.findMany({ where: { id: { in: suppliers.map(s => s.supplierId) } }, select: { id: true, businessName: true } });
    return { orders: rows, total, page, hasMore: skip + take < total, totals: { subtotal: number(totals._sum.subtotal), commission: number(totals._sum.commissionAmount), unpaid: number(unpaid._sum.commissionAmount) }, suppliers: suppliers.map(s => ({ id: s.supplierId, name: names.find(n => n.id === s.supplierId)?.businessName || `#${s.supplierId}`, orders: s._count, commission: number(s._sum.commissionAmount) })) };
  }
  async function markPaid(actorId, id, body) {
    const reference = textFilter(body.reference, 150);
    if (reference.length < 3) throw problem(400, 'Nhập mã chứng từ hoặc tham chiếu thu phí từ 3–150 ký tự.');
    return prisma.$transaction(async tx => {
      const changed = await tx.wholesaleOrder.updateMany({ where: { id, status: 'DELIVERED', commissionAmount: { gt: 0 }, commissionPaidAt: null }, data: { commissionPaidAt: new Date(), commissionPaidBy: actorId, commissionPaymentReference: reference } });
      if (!changed.count) throw problem(409, 'Chỉ xác nhận đơn đã giao, có phí và chưa thu. Đơn có thể vừa được xử lý.');
      const order = await tx.wholesaleOrder.findUniqueOrThrow({ where: { id }, include: orderInclude });
      await audit(tx, actorId, 'COMMISSION_RECEIVED', 'ORDER', id, { amount: order.commissionAmount.toString(), reference });
      return settlementRow(order);
    });
  }
  async function analytics(query) {
    const dates = period(query), region = textFilter(query.region, 100);
    const where = { status: { in: ['DELIVERED', 'COMPLETED'] }, deliveredAt: dates.range, ...(region ? { supplierRegion: region } : {}) };
    const regionSql = region ? Prisma.sql`AND o.supplierRegion = ${region}` : Prisma.empty;
    const [totals, paid, unpaid, users, pending, legacyOrders, daily, topProducts, regions, recentOrders, allSubs, subPayments] = await Promise.all([
      prisma.wholesaleOrder.aggregate({ where, _count: true, _sum: { subtotal: true, commissionAmount: true } }),
      prisma.wholesaleOrder.aggregate({ where: { status: { in: ['DELIVERED', 'COMPLETED'] }, commissionPaidAt: dates.range, ...(region ? { supplierRegion: region } : {}) }, _sum: { commissionAmount: true } }),
      prisma.wholesaleOrder.aggregate({ where: { ...where, commissionPaidAt: null }, _sum: { commissionAmount: true } }),
      prisma.user.groupBy({ by: ['roleId'], where: { role: { code: { in: ['STORE_OWNER', 'SUPPLIER'] } } }, _count: true }),
      prisma.supplierProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.wholesaleOrder.count({ where: { status: { in: ['DELIVERED', 'COMPLETED'] }, deliveredAt: null } }),
      prisma.$queryRaw(Prisma.sql`SELECT CONVERT(varchar(10), DATEADD(hour, 7, COALESCE(o.deliveredAt, o.createdAt)), 23) AS day, SUM(o.subtotal) AS gmv, COUNT(*) AS orders FROM dbo.wholesale_orders o WHERE o.status NOT IN ('CANCELLED', 'REJECTED') AND COALESCE(o.deliveredAt, o.createdAt) >= ${dates.start} AND COALESCE(o.deliveredAt, o.createdAt) < ${dates.end} ${regionSql} GROUP BY CONVERT(varchar(10), DATEADD(hour, 7, COALESCE(o.deliveredAt, o.createdAt)), 23) ORDER BY day`),
      prisma.$queryRaw(Prisma.sql`SELECT TOP (10) i.productId, i.productName, i.packaging, o.supplierRegion AS region, SUM(CAST(i.quantity AS BIGINT)) AS quantity, SUM(i.lineTotal) AS revenue FROM dbo.wholesale_order_items i JOIN dbo.wholesale_orders o ON o.id = i.orderId WHERE o.status = 'DELIVERED' AND o.deliveredAt >= ${dates.start} AND o.deliveredAt < ${dates.end} ${regionSql} GROUP BY i.productId, i.productName, i.packaging, o.supplierRegion ORDER BY revenue DESC, i.productId ASC`),
      prisma.wholesaleOrder.findMany({ where: { status: { in: ['DELIVERED', 'COMPLETED'] }, deliveredAt: dates.range, supplierRegion: { not: null } }, distinct: ['supplierRegion'], select: { supplierRegion: true } }),
      prisma.wholesaleOrder.findMany({
        where: {
          status: { notIn: ['CANCELLED', 'REJECTED'] },
          OR: [
            { deliveredAt: dates.range },
            { createdAt: dates.range }
          ],
          ...(region ? { supplierRegion: region } : {})
        },
        include: {
          buyer: { select: { id: true, name: true, phone: true } },
          supplier: { select: { id: true, businessName: true } },
          _count: { select: { items: true } }
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50
      }),
      prisma.subscription.findMany({
        where: {
          user: {
            deletedAt: null,
            role: { code: { in: ['STORE_OWNER', 'SUPPLIER'] } },
          },
        },
        select: {
          status: true,
          trialEndsAt: true,
          currentPeriodEnd: true,
        },
      }),
      prisma.subscriptionPayment.aggregate({
        where: { status: 'PAID' },
        _sum: { amount: true },
        _count: true,
      })
    ]);
    const counts = await prisma.role.findMany({ where: { id: { in: users.map(u => u.roleId) } } });

    const now = new Date();
    let vipCount = 0;
    let trialCount = 0;
    let expiredCount = 0;

    for (const sub of (allSubs || [])) {
      const accessEndsAt = sub.status === 'TRIAL' ? sub.trialEndsAt : sub.currentPeriodEnd;
      const hasAccess = Boolean(accessEndsAt && accessEndsAt > now && ['TRIAL', 'ACTIVE'].includes(sub.status));
      if (hasAccess) {
        if (sub.status === 'ACTIVE') {
          vipCount += 1;
        } else if (sub.status === 'TRIAL') {
          trialCount += 1;
        }
      } else {
        expiredCount += 1;
      }
    }

    const totalPartners = users.reduce((sum, u) => sum + u._count, 0);
    const accounted = vipCount + trialCount + expiredCount;
    if (totalPartners > accounted) {
      expiredCount += (totalPartners - accounted);
    }
    const totalUsers = Math.max(totalPartners, accounted);
    const vipPercentage = totalUsers > 0 ? Number(((vipCount / totalUsers) * 100).toFixed(1)) : 0;
    const trialPercentage = totalUsers > 0 ? Number(((trialCount / totalUsers) * 100).toFixed(1)) : 0;
    const expiredPercentage = totalUsers > 0 ? Number(((expiredCount / totalUsers) * 100).toFixed(1)) : 0;

    const subscriptions = {
      totalUsers,
      vipCount,
      vipPercentage,
      trialCount,
      trialPercentage,
      expiredCount,
      expiredPercentage,
      revenue: number(subPayments?._sum?.amount),
      paidCount: subPayments?._count || 0,
    };

    return {
      from: dates.from,
      to: dates.to,
      gmv: number(totals._sum.subtotal),
      completedOrders: totals._count,
      commissionAccrued: number(totals._sum.commissionAmount),
      commissionReceived: number(paid._sum.commissionAmount),
      commissionUnpaid: number(unpaid._sum.commissionAmount),
      pendingVerifications: pending,
      legacyOrders,
      users: Object.fromEntries(users.map(u => [counts.find(r => r.id === u.roleId).code, u._count])),
      subscriptions,
      daily: daily.map(d => ({ ...d, gmv: number(d.gmv) })),
      topProducts: topProducts.map(p => ({ ...p, quantity: number(p.quantity), revenue: number(p.revenue) })),
      regions: regions.map(r => r.supplierRegion),
      transactions: recentOrders.map(o => ({
        id: o.id,
        orderCode: `#DH-${String(o.id).padStart(4, '0')}`,
        status: o.status,
        subtotal: number(o.subtotal),
        deliveryFee: number(o.deliveryFee),
        total: number(o.total),
        createdAt: o.createdAt,
        deliveredAt: o.deliveredAt,
        region: o.supplierRegion || '—',
        buyerName: o.buyer?.name || `#${o.buyerId}`,
        buyerPhone: o.buyer?.phone || null,
        supplierName: o.supplier?.businessName || `#${o.supplierId}`,
        itemCount: o._count?.items || 0
      }))
    };
  }
  async function aiMetrics(query) {
    const dates = period(query), where = { createdAt: dates.range };
    const [groups, runs, accepted, daily] = await Promise.all([
      prisma.aiUsageEvent.groupBy({ by: ['provider', 'status'], where, _count: true, _avg: { durationMs: true }, _sum: { inputTokens: true, outputTokens: true } }),
      prisma.recommendationRun.count({ where }),
      prisma.recommendationRun.count({ where: { ...where, acceptedAt: { not: null } } }),
      prisma.$queryRaw(Prisma.sql`SELECT CONVERT(varchar(10), DATEADD(hour, 7, createdAt), 23) AS day, provider, COUNT(*) AS calls FROM dbo.ai_usage_events WHERE createdAt >= ${dates.start} AND createdAt < ${dates.end} GROUP BY CONVERT(varchar(10), DATEADD(hour, 7, createdAt), 23), provider ORDER BY day`),
    ]);
    return { groups: groups.map(g => ({ provider: g.provider, status: g.status, count: g._count, averageMs: Math.round(g._avg.durationMs || 0), inputTokens: g._sum.inputTokens, outputTokens: g._sum.outputTokens })), recommendationRuns: runs, acceptedRuns: accepted, acceptanceRate: runs ? Math.round(accepted / runs * 10000) / 100 : null, daily, configuredProvider: config.aiApiKey && config.aiModel ? (config.aiProvider || 'OPENAI') : null, weatherIntegrated: false };
  }
  async function holidays() {
    const rows = await prisma.holidayConfig.findMany({ orderBy: [{ startDate: 'asc' }, { id: 'asc' }] });
    return { holidays: rows.map(serializeHoliday) };
  }
  async function createHoliday(actorId, body) {
    const { data } = holidayInput(body);
    return prisma.$transaction(async tx => {
      const created = await tx.holidayConfig.create({ data });
      await audit(tx, actorId, 'HOLIDAY_CREATED', 'HOLIDAY', created.id, {
        name: created.name, startDate: body.startDate, endDate: body.endDate,
        preparationDays: created.preparationDays, demandMultiplier: created.demandMultiplier.toString(),
      });
      return serializeHoliday(created);
    });
  }
  async function updateHoliday(actorId, id, body) {
    const { data, version } = holidayInput(body, true);
    return prisma.$transaction(async tx => {
      const old = await tx.holidayConfig.findUnique({ where: { id } });
      if (!old) throw problem(404, 'Không tìm thấy cấu hình ngày lễ.');
      const changed = await tx.holidayConfig.updateMany({ where: { id, version }, data: { ...data, version: { increment: 1 } } });
      if (!changed.count) throw problem(409, 'Cấu hình vừa được thay đổi. Tải lại trước khi lưu.');
      const saved = await tx.holidayConfig.findUniqueOrThrow({ where: { id } });
      await audit(tx, actorId, 'HOLIDAY_UPDATED', 'HOLIDAY', id, {
        before: serializeHoliday(old), after: serializeHoliday(saved),
      });
      return serializeHoliday(saved);
    });
  }
  async function deleteHoliday(actorId, id, body) {
    if (!Number.isInteger(body?.version)) throw problem(400, 'Tải lại cấu hình trước khi xóa.');
    return prisma.$transaction(async tx => {
      const row = await tx.holidayConfig.findUnique({ where: { id } });
      if (!row) throw problem(404, 'Không tìm thấy cấu hình ngày lễ.');
      const deleted = await tx.holidayConfig.deleteMany({ where: { id, version: body.version } });
      if (!deleted.count) throw problem(409, 'Cấu hình vừa được thay đổi. Tải lại trước khi xóa.');
      await audit(tx, actorId, 'HOLIDAY_DELETED', 'HOLIDAY', id, serializeHoliday(row));
      return { message: 'Đã xóa cấu hình ngày lễ.' };
    });
  }
  async function logs(query) {
    const dates = period(query), { page, take, skip } = pagination(query), action = textFilter(query.action, 60), entityId = textFilter(query.entityId, 50);
    const where = { createdAt: dates.range, ...(action ? { action: { contains: action } } : {}), ...(entityId ? { entityId } : {}) };
    const [rows, total] = await Promise.all([prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }), prisma.auditLog.count({ where })]);
    const actors = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.actorId).filter(Boolean))] } }, select: { id: true, name: true, username: true } });
    return { logs: rows.map(row => ({ ...row, actor: actors.find(a => a.id === row.actorId) || null, details: JSON.parse(row.details) })), total, page, hasMore: skip + take < total };
  }
  async function listModerationQueue(query = {}) {
    const { page, skip, take } = pagination(query);
    const products = await prisma.supplierProduct.findMany({
      include: {
        supplier: {
          select: {
            businessName: true,
            warehouseAddress: true,
            deliveryRadiusKm: true,
            verificationStatus: true,
            taxCode: true,
            user: { select: { name: true, phone: true, email: true, username: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' },
    });

    const itemsWithModeration = await Promise.all(
      products.map(async (p) => {
        const mod = await moderateContent({
          name: p.name,
          category: p.category,
          packaging: p.packaging,
          wholesalePrice: number(p.wholesalePrice),
          moq: p.moq,
        }, config || {});

        return {
          id: p.id,
          supplierId: p.supplierId,
          supplierName: p.supplier.businessName,
          supplierOwner: p.supplier.user.name,
          name: p.name,
          category: p.category,
          packaging: p.packaging,
          wholesalePrice: number(p.wholesalePrice),
          stockQty: p.stockQty,
          moq: p.moq,
          isActive: p.isActive,
          createdAt: p.createdAt,
          moderation: mod,
        };
      })
    );

    // Hàng chờ Admin CHỈ hiển thị các bài cần duyệt Mức 2 (NEEDS_REVIEW), loại bỏ AUTO_REJECTED để giảm tải cho Admin
    const reviewQueue = itemsWithModeration.filter(item => item.moderation.status === 'NEEDS_REVIEW');
    const autoRejectedCount = itemsWithModeration.filter(item => item.moderation.status === 'AUTO_REJECTED').length;
    const autoApprovedCount = itemsWithModeration.filter(item => item.moderation.status === 'AUTO_APPROVED').length;
    const total = reviewQueue.length;
    const queue = reviewQueue.slice(skip, skip + take);

    return {
      queue,
      total,
      page,
      hasMore: skip + take < total,
      summary: {
        flaggedCount: reviewQueue.length,
        autoApprovedCount,
        autoRejectedCount,
        totalCount: itemsWithModeration.length,
      },
    };
  }

  async function moderateAction(actorId, productId, body = {}) {
    const action = body.action;
    const reason = textFilter(body.reason, 255);
    if (!['APPROVE', 'REJECT'].includes(action)) throw problem(400, 'Hành động duyệt không hợp lệ (chỉ APPROVE hoặc REJECT).');

    const product = await prisma.supplierProduct.findUnique({ where: { id: productId } });
    if (!product) throw problem(404, 'Không tìm thấy sản phẩm.');

    const newActiveState = action === 'APPROVE';
    await prisma.supplierProduct.update({
      where: { id: productId },
      data: { isActive: newActiveState },
    });

    await audit(prisma, actorId, action === 'APPROVE' ? 'PRODUCT_AI_MODERATION_APPROVED' : 'PRODUCT_AI_MODERATION_REJECTED', 'PRODUCT', productId, {
      action,
      reason,
      productName: product.name,
    });

    return {
      success: true,
      message: action === 'APPROVE' ? 'Đã duyệt sản phẩm thành công.' : 'Đã từ chối và gỡ sản phẩm khỏi sàn sỉ.',
      productId,
      action,
    };
  }
  async function getSystemConfig() {
    return systemConfigService.getConfig();
  }

  async function updateSystemConfig(actorId, body) {
    const updated = systemConfigService.updateConfig(actorId, body);
    try {
      await audit(prisma, actorId, 'SYSTEM_CONFIG_UPDATED', 'SETTING', 'SYSTEM', {
        strictness: updated.aiModeration?.strictness,
        autoModerationEnabled: updated.aiModeration?.autoModerationEnabled,
        forbiddenWordsCount: updated.aiModeration?.criticalForbiddenKeywords?.length,
        restrictedWordsCount: updated.aiModeration?.restrictedKeywords?.length,
        defaultDepositRate: updated.escrowDeposit?.defaultDepositRate,
        maxDepositRate: updated.escrowDeposit?.maxDepositRate,
        orderAutoCancelHours: updated.orderAndDelivery?.orderAutoCancelHours,
        complaintWindowHours: updated.orderAndDelivery?.complaintWindowHours,
        maxConsignmentItems: updated.consignment?.maxConsignmentItemsPerStore,
        minDepositAmount: updated.walletLimits?.minDepositAmount,
        maintenanceMode: updated.systemNotice?.maintenanceMode,
        announcementEnabled: updated.systemNotice?.announcementEnabled,
      });
    } catch {
      // audit failure shouldn't block config update
    }
    return updated;
  }

  async function resetSystemConfig(actorId) {
    const reset = systemConfigService.resetConfig(actorId);
    try {
      await audit(prisma, actorId, 'SYSTEM_CONFIG_RESET', 'SETTING', 'SYSTEM', {
        action: 'RESET_TO_DEFAULT',
      });
    } catch {
      // ignore
    }
    return reset;
  }

  async function addForbiddenWord(actorId, word) {
    const updated = systemConfigService.addKeyword('forbidden', word);
    try {
      await audit(prisma, actorId, 'FORBIDDEN_KEYWORD_ADDED', 'SETTING', word, { word });
    } catch {}
    return updated;
  }

  async function removeForbiddenWord(actorId, word) {
    const updated = systemConfigService.removeKeyword('forbidden', word);
    try {
      await audit(prisma, actorId, 'FORBIDDEN_KEYWORD_REMOVED', 'SETTING', word, { word });
    } catch {}
    return updated;
  }

  async function addRestrictedWord(actorId, word) {
    const updated = systemConfigService.addKeyword('restricted', word);
    try {
      await audit(prisma, actorId, 'RESTRICTED_KEYWORD_ADDED', 'SETTING', word, { word });
    } catch {}
    return updated;
  }

  async function removeRestrictedWord(actorId, word) {
    const updated = systemConfigService.removeKeyword('restricted', word);
    try {
      await audit(prisma, actorId, 'RESTRICTED_KEYWORD_REMOVED', 'SETTING', word, { word });
    } catch {}
    return updated;
  }

  function assertTargetDeletable(actorId, id, user) {
    if (!user) throw problem(404, 'Không tìm thấy tài khoản người dùng.');
    if (id === actorId) throw problem(400, 'Không thể tự xóa tài khoản quản trị đang đăng nhập.');
    if (user.role.code === 'ADMIN') throw problem(403, 'Không được phép xóa tài khoản Quản trị viên.');
  }

  async function evaluateUserDeletion(tx, user) {
    const id = user.id;
    const suppId = user.supplierProfile?.id || null;
    const orderPartiesWhere = suppId ? { OR: [{ buyerId: id }, { supplierId: suppId }] } : { buyerId: id };
    const complaintPartiesWhere = suppId ? { OR: [{ buyerId: id }, { supplierId: suppId }] } : { buyerId: id };

    const [
      openOrders,
      openOrdersCount,
      openComplaintsCount,
      wallet,
      pendingDepositsCount,
      pendingWithdrawalsCount,
      totalOrdersCount,
      totalComplaintsCount,
      walletTxCount,
      depositCount,
      withdrawalCount,
      paymentCount,
      subPaymentCount,
    ] = await Promise.all([
      tx.wholesaleOrder.findMany({
        where: { AND: [orderPartiesWhere, { status: { notIn: OPEN_ORDER_EXCLUDE_STATUSES } }] },
        select: { id: true, status: true },
        take: 5,
        orderBy: { id: 'desc' },
      }),
      tx.wholesaleOrder.count({
        where: { AND: [orderPartiesWhere, { status: { notIn: OPEN_ORDER_EXCLUDE_STATUSES } }] },
      }),
      tx.orderComplaint.count({
        where: { AND: [complaintPartiesWhere, { status: { notIn: CLOSED_COMPLAINT_STATUSES } }] },
      }),
      tx.wallet.findUnique({
        where: { userId: id },
        select: { id: true, balance: true, heldBalance: true },
      }),
      tx.depositRequest.count({ where: { userId: id, status: 'PENDING' } }),
      tx.withdrawalRequest.count({ where: { userId: id, status: { in: ['PENDING', 'APPROVED'] } } }),
      tx.wholesaleOrder.count({ where: orderPartiesWhere }),
      tx.orderComplaint.count({ where: complaintPartiesWhere }),
      tx.walletTransaction.count({ where: { userId: id } }),
      tx.depositRequest.count({ where: { userId: id } }),
      tx.withdrawalRequest.count({ where: { userId: id } }),
      tx.orderPayment.count({ where: { OR: [{ buyerId: id }, { supplierUserId: id }] } }),
      tx.subscriptionPayment.count({ where: { subscription: { userId: id } } }),
    ]);

    const walletBalance = wallet ? number(wallet.balance) : 0;
    const walletHeldBalance = wallet ? number(wallet.heldBalance) : 0;
    const pendingRequestsCount = pendingDepositsCount + pendingWithdrawalsCount;
    const walletClear = walletBalance === 0 && walletHeldBalance === 0 && pendingRequestsCount === 0;
    const ordersClear = openOrdersCount === 0;
    const complaintsClear = openComplaintsCount === 0;
    const alreadyDeleted = Boolean(user.deletedAt);

    const hasTransactionHistory = (
      totalOrdersCount > 0 ||
      totalComplaintsCount > 0 ||
      walletTxCount > 0 ||
      depositCount > 0 ||
      withdrawalCount > 0 ||
      paymentCount > 0 ||
      subPaymentCount > 0
    );
    const mode = hasTransactionHistory ? 'SOFT' : 'HARD';
    const canDelete = !alreadyDeleted && ordersClear && complaintsClear && walletClear;

    const reasons = [];
    if (alreadyDeleted) {
      reasons.push('Tài khoản này đã được xóa trước đó.');
    }
    if (!ordersClear) {
      reasons.push(`Còn ${openOrdersCount} đơn hàng chưa hoàn tất hoặc chưa hủy/từ chối.`);
    }
    if (!complaintsClear) {
      reasons.push(`Còn ${openComplaintsCount} khiếu nại/tranh chấp đang chờ giải quyết.`);
    }
    if (walletBalance !== 0 || walletHeldBalance !== 0) {
      reasons.push(
        `Số dư ví còn ${walletBalance.toLocaleString('vi-VN')} đ` +
        (walletHeldBalance !== 0 ? ` (đang tạm giữ ${walletHeldBalance.toLocaleString('vi-VN')} đ)` : '') +
        '. Phải xử lý hết số dư trước khi xóa.'
      );
    }
    if (pendingRequestsCount > 0) {
      reasons.push(`Còn ${pendingRequestsCount} yêu cầu nạp/rút tiền đang chờ xử lý.`);
    }

    return {
      userId: id,
      username: user.username,
      name: user.name,
      role: user.role.code,
      canDelete,
      mode,
      alreadyDeleted,
      reasons,
      checks: {
        ordersClear,
        openOrdersCount,
        openOrderIds: openOrders.map((o) => o.id),
        complaintsClear,
        openComplaintsCount,
        walletClear,
        walletBalance,
        walletHeldBalance,
        pendingDepositsCount,
        pendingWithdrawalsCount,
      },
      history: {
        hasTransactionHistory,
        totalOrdersCount,
        totalComplaintsCount,
        walletTxCount,
        depositCount,
        withdrawalCount,
        paymentCount,
        subPaymentCount,
      },
    };
  }

  async function getUserDeletionCheck(actorId, id) {
    if (!Number.isInteger(id) || id <= 0) throw problem(400, 'Mã tài khoản không hợp lệ.');
    if (id === actorId) throw problem(400, 'Không thể tự xóa tài khoản quản trị đang đăng nhập.');
    const user = await prisma.user.findUnique({
      where: { id },
      include: { role: true, supplierProfile: { select: { id: true } } },
    });
    assertTargetDeletable(actorId, id, user);
    return evaluateUserDeletion(prisma, user);
  }

  async function deleteUser(actorId, id) {
    if (!Number.isInteger(id) || id <= 0) throw problem(400, 'Mã tài khoản không hợp lệ.');
    if (id === actorId) throw problem(400, 'Không thể tự xóa tài khoản quản trị đang đăng nhập.');

    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id },
        include: { role: true, supplierProfile: true },
      });
      assertTargetDeletable(actorId, id, user);
      if (user.deletedAt) throw problem(409, 'Tài khoản này đã được xóa trước đó.');

      const evaluation = await evaluateUserDeletion(tx, user);
      if (!evaluation.canDelete) {
        throw problem(409, evaluation.reasons.join(' '));
      }

      if (evaluation.mode === 'SOFT') {
        await tx.authSession.deleteMany({ where: { userId: id } });
        await tx.passwordReset.deleteMany({ where: { userId: id } });
        if (user.supplierProfile) {
          await tx.supplierProduct.updateMany({
            where: { supplierId: user.supplierProfile.id, isActive: true },
            data: { isActive: false },
          });
        }
        const deletedAt = new Date();
        await tx.user.update({
          where: { id },
          data: {
            deletedAt,
            isActive: false,
            suspendedUntil: null,
            lockReason: 'Tài khoản đã được xóa (lưu trữ lịch sử giao dịch).',
          },
        });
        await audit(tx, actorId, 'USER_SOFT_DELETED_BY_ADMIN', 'USER', id, {
          deletedUsername: user.username,
          name: user.name,
          role: user.role.code,
          mode: 'SOFT',
          history: evaluation.history,
        });
        return {
          success: true,
          mode: 'SOFT',
          message: `Đã xóa mềm tài khoản "${user.name}" (@${user.username}) và lưu trữ toàn bộ lịch sử đơn hàng, sổ cái ví.`,
          deletedUser: { id: user.id, username: user.username, name: user.name, deletedAt: deletedAt.toISOString() },
        };
      }

      const deletedComplaintIds = [];
      const deletedOrderIds = [];

      const supplierProfile = user.supplierProfile;
      if (supplierProfile) {
        const suppId = supplierProfile.id;

        // Delete WholesaleOrders for supplier
        const suppOrders = await tx.wholesaleOrder.findMany({
          where: { supplierId: suppId },
          select: { id: true },
        });
        const suppOrderIds = suppOrders.map((o) => o.id);
        const suppComplaints = await tx.orderComplaint.findMany({
          where: {
            OR: [
              { supplierId: suppId },
              ...(suppOrderIds.length > 0 ? [{ orderId: { in: suppOrderIds } }] : []),
            ],
          },
          select: { id: true, orderId: true },
        });
        suppComplaints.forEach((c) => {
          deletedComplaintIds.push(c.id);
          deletedOrderIds.push(c.orderId);
        });
        if (suppOrderIds.length > 0) {
          suppOrderIds.forEach((oid) => deletedOrderIds.push(oid));
          await tx.orderComplaint.deleteMany({ where: { orderId: { in: suppOrderIds } } });
          await tx.wholesaleOrderItem.deleteMany({ where: { orderId: { in: suppOrderIds } } });
          await tx.wholesaleOrder.deleteMany({ where: { id: { in: suppOrderIds } } });
        }

        // Delete SupplierQuotes for supplier
        const suppQuotes = await tx.supplierQuote.findMany({
          where: { supplierId: suppId },
          select: { id: true },
        });
        const suppQuoteIds = suppQuotes.map((q) => q.id);
        if (suppQuoteIds.length > 0) {
          await tx.supplierQuoteLine.deleteMany({ where: { quoteId: { in: suppQuoteIds } } });
          await tx.supplierQuote.deleteMany({ where: { id: { in: suppQuoteIds } } });
        }

        // Delete SupplierProducts
        const suppProducts = await tx.supplierProduct.findMany({
          where: { supplierId: suppId },
          select: { id: true },
        });
        const suppProductIds = suppProducts.map((p) => p.id);
        if (suppProductIds.length > 0) {
          await tx.supplierProductPriceHistory.deleteMany({
            where: { productId: { in: suppProductIds } },
          });
          await tx.supplierQuoteLine.deleteMany({
            where: { productId: { in: suppProductIds } },
          });
          await tx.wholesaleOrderItem.deleteMany({
            where: { productId: { in: suppProductIds } },
          });
          await tx.supplierProduct.deleteMany({ where: { id: { in: suppProductIds } } });
        }

        await tx.orderComplaint.deleteMany({ where: { supplierId: suppId } });
        await tx.supplierProfile.delete({ where: { id: suppId } });
      }

      // Buyer orders & complaints & quotes
      const buyerOrders = await tx.wholesaleOrder.findMany({
        where: { buyerId: id },
        select: { id: true },
      });
      const buyerOrderIds = buyerOrders.map((o) => o.id);
      const buyerComplaints = await tx.orderComplaint.findMany({
        where: {
          OR: [
            { buyerId: id },
            ...(buyerOrderIds.length > 0 ? [{ orderId: { in: buyerOrderIds } }] : []),
          ],
        },
        select: { id: true, orderId: true },
      });
      buyerComplaints.forEach((c) => {
        deletedComplaintIds.push(c.id);
        deletedOrderIds.push(c.orderId);
      });
      if (buyerOrderIds.length > 0) {
        buyerOrderIds.forEach((oid) => deletedOrderIds.push(oid));
        await tx.orderComplaint.deleteMany({ where: { orderId: { in: buyerOrderIds } } });
        await tx.wholesaleOrderItem.deleteMany({ where: { orderId: { in: buyerOrderIds } } });
        await tx.wholesaleOrder.deleteMany({ where: { id: { in: buyerOrderIds } } });
      }
      await tx.orderComplaint.deleteMany({ where: { buyerId: id } });

      const buyerQuotes = await tx.supplierQuote.findMany({
        where: { buyerId: id },
        select: { id: true },
      });
      const buyerQuoteIds = buyerQuotes.map((q) => q.id);
      if (buyerQuoteIds.length > 0) {
        await tx.supplierQuoteLine.deleteMany({ where: { quoteId: { in: buyerQuoteIds } } });
        await tx.supplierQuote.deleteMany({ where: { id: { in: buyerQuoteIds } } });
      }

      // Restock plans
      const restockPlans = await tx.restockPlan.findMany({
        where: { ownerId: id },
        select: { id: true },
      });
      const planIds = restockPlans.map((p) => p.id);
      if (planIds.length > 0) {
        await tx.restockPlanLine.deleteMany({ where: { planId: { in: planIds } } });
        await tx.restockPlan.deleteMany({ where: { id: { in: planIds } } });
      }

      // Inventory items
      const items = await tx.inventoryItem.findMany({
        where: { ownerId: id },
        select: { id: true },
      });
      const itemIds = items.map((i) => i.id);
      if (itemIds.length > 0) {
        await tx.inventoryLot.deleteMany({ where: { itemId: { in: itemIds } } });
        await tx.stockMovement.deleteMany({ where: { itemId: { in: itemIds } } });
        await tx.inventoryItem.deleteMany({ where: { id: { in: itemIds } } });
      }

      // Empty wallet (if opened without transactions)
      await tx.wallet.deleteMany({ where: { userId: id } });

      // Recommendations & AI events
      await tx.recommendationRun.deleteMany({ where: { ownerId: id } });
      await tx.aiUsageEvent.deleteMany({ where: { userId: id } });

      // Subscriptions
      const subs = await tx.subscription.findMany({
        where: { userId: id },
        select: { id: true },
      });
      const subIds = subs.map((s) => s.id);
      if (subIds.length > 0) {
        await tx.subscriptionPayment.deleteMany({ where: { subscriptionId: { in: subIds } } });
        await tx.subscription.deleteMany({ where: { id: { in: subIds } } });
      }

      // Auth sessions & password resets
      await tx.authSession.deleteMany({ where: { userId: id } });
      await tx.passwordReset.deleteMany({ where: { userId: id } });

      // Audit logs
      await tx.auditLog.updateMany({ where: { actorId: id }, data: { actorId: null } });

      // Delete user
      await tx.user.delete({ where: { id } });

      await audit(tx, actorId, 'USER_DELETED_BY_ADMIN', 'USER', id, {
        deletedUsername: user.username,
        name: user.name,
        role: user.role.code,
        mode: 'HARD',
      });

      return {
        success: true,
        mode: 'HARD',
        message: `Đã xóa vĩnh viễn tài khoản "${user.name}" (@${user.username}) thành công khỏi nền tảng.`,
        deletedUser: { id: user.id, username: user.username, name: user.name },
        _cleanup: { complaintIds: deletedComplaintIds, orderIds: deletedOrderIds },
      };
    });

    if (result.mode === 'HARD') {
      cleanupUserLocalData(id);
      if (result._cleanup) {
        try {
          deleteWorkflowsByComplaintIds(result._cleanup.complaintIds, result._cleanup.orderIds);
        } catch {}
        delete result._cleanup;
      }
    }
    return result;

  }

  async function listComplaints(query = {}) {
    await evaluateAndApplyExpiredTimeouts(prisma, {});
    const status = typeof query.status === 'string' && query.status.trim() ? query.status.trim() : undefined;
    const where = status === 'IN_PROGRESS'
      ? { status: { in: ['OPEN', 'IN_REVIEW', 'REJECTED', 'ESCALATED'] } }
      : status === 'AUTO_CLOSED'
        ? { status: { in: ['CLOSED_TIMEOUT', 'CLOSED_UNRESOLVED'] } }
        : (status ? { status } : {});
    const complaints = await prisma.orderComplaint.findMany({
      where,
      include: {
        order: {
          include: {
            items: true,
            orderPayment: { include: { refund: true } },
          },
        },
        buyer: { select: { id: true, name: true, phone: true, email: true } },
        supplier: {
          select: {
            id: true,
            businessName: true,
            userId: true,
            user: { select: { name: true, phone: true, email: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return {
      complaints: complaints.map((c) => ({
        ...c,
        workflow: getComplaintWorkflow(c),
        driverPaymentInfo: deliveryService.getDriverInfo(c.orderId)?.paymentInfo || null,
      })),
    };
  }

  async function resolveComplaint() {
    throw problem(410, 'Theo Điều 6 Hợp đồng điện tử, Admin chỉ ghi nhận lịch sử và kết quả thống nhất giữa Tiệm tạp hóa và Chủ vựa, không trực tiếp phân xử thắng/thua.');
  }

  return {
    listUsers, changeAccount, getUserDeletionCheck, deleteUser, unlockSubscription, verifications, review, settings, changeRate,
    settlements, markPaid, analytics, aiMetrics, holidays, createHoliday,
    updateHoliday, deleteHoliday, logs, listModerationQueue, moderateAction,
    getSystemConfig, updateSystemConfig, resetSystemConfig,
    addForbiddenWord, removeForbiddenWord, addRestrictedWord, removeRestrictedWord,
    listComplaints, resolveComplaint,
  };
}
module.exports = { createAdminService, idParam, period, csvCell, holidayInput, serializeHoliday };
