import type { Request, Response } from "express";
import { PRESENCE_WINDOW_MS } from "../../config/siteAnalytics.js";
import { SitePresence } from "../../models/analytics/siteAnalytics.model.js";
import { Session } from "../../models/users/session.model.js";
import { User } from "../../models/users/user.model.js";

export const fetchOnlineUsers = async (req: Request, res: Response) => {
  // Express 5 reparses req.query on access, so do not depend on mutations
  // made by pagination middleware. It still enforces the maximum offset.
  const positiveInteger = (value: unknown, fallback: number) => {
    if (typeof value !== "string" || !/^\d+$/.test(value)) return fallback;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  };
  const page = positiveInteger(req.query.page, 1);
  const limit = Math.min(100, positiveInteger(req.query.limit, 25));
  const now = new Date();
  const cutoff = new Date(now.getTime() - PRESENCE_WINDOW_MS);
  const [accountResults, browserResults] = await Promise.all([
    Session.aggregate<{
      users: { _id: string; name: string; email: string; username: string; role: string; lastSeenAt: Date }[];
      totals: { count: number }[];
    }>([
      { $match: { lastWebSeenAt: { $gte: cutoff }, expiresAt: { $gt: now } } },
      // One account may have several browsers or devices online.
      { $group: { _id: "$userId", lastSeenAt: { $max: "$lastWebSeenAt" } } },
      { $lookup: {
        from: User.collection.name,
        localField: "_id",
        foreignField: "_id",
        pipeline: [
          { $match: { isActive: true, isEmailVerified: true } },
          { $project: { name: 1, email: 1, username: 1, role: 1 } },
        ],
        as: "user",
      } },
      { $unwind: "$user" },
      { $sort: { lastSeenAt: -1, _id: 1 } },
      { $facet: {
        users: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $project: {
            _id: 1,
            name: "$user.name",
            email: "$user.email",
            username: "$user.username",
            role: "$user.role",
            lastSeenAt: 1,
          } },
        ],
        totals: [{ $count: "count" }],
      } },
    ]),
    SitePresence.aggregate<{ total: number; identified: number }>([
      { $match: { lastSeenAt: { $gte: cutoff } } },
      { $lookup: {
        from: Session.collection.name,
        let: { sid: "$sessionId", uid: "$userId" },
        pipeline: [
          { $match: { $expr: { $and: [
            { $eq: ["$_id", "$$sid"] },
            { $eq: ["$userId", "$$uid"] },
            { $gt: ["$expiresAt", now] },
          ] } } },
          { $lookup: {
            from: User.collection.name, localField: "userId", foreignField: "_id",
            pipeline: [{ $match: { isActive: true, isEmailVerified: true } }, { $project: { _id: 1 } }],
            as: "account",
          } },
          { $match: { "account.0": { $exists: true } } },
          { $project: { _id: 1 } },
        ],
        as: "identity",
      } },
      { $group: {
        _id: null,
        total: { $sum: 1 },
        identified: { $sum: { $cond: [{ $gt: [{ $size: "$identity" }, 0] }, 1, 0] } },
      } },
      { $project: { _id: 0, total: 1, identified: 1 } },
    ]),
  ]);

  const result = accountResults[0];
  const browsers = browserResults[0] ?? { total: 0, identified: 0 };

  const total = result?.totals[0]?.count ?? 0;
  res.setHeader("Cache-Control", "no-store");
  res.json({
    success: true,
    users: result?.users ?? [],
    summary: {
      onlineBrowsers: browsers.total,
      onlineAccounts: total,
      identifiedBrowsers: browsers.identified,
      unidentifiedBrowsers: browsers.total - browsers.identified,
    },
    pagination: {
      page, limit, total,
      totalPages: Math.ceil(total / limit),
      hasMore: page * limit < total,
    },
    asOf: now.toISOString(),
  });
};
