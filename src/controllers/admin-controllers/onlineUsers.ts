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
  const [result] = await SitePresence.aggregate<{
    users: { _id: string; name: string; email: string; username: string; role: string; lastSeenAt: Date }[];
    totals: { count: number }[];
  }>([
    { $match: {
      lastSeenAt: { $gte: new Date(now.getTime() - PRESENCE_WINDOW_MS) },
      userId: { $type: "objectId" },
      sessionId: { $type: "objectId" },
    } },
    // Revoked/expired sessions must disappear immediately, even when the
    // browser's most recent heartbeat is still within the presence window.
    { $lookup: {
      from: Session.collection.name,
      let: { sessionId: "$sessionId", userId: "$userId" },
      pipeline: [
        { $match: { $expr: { $and: [
          { $eq: ["$_id", "$$sessionId"] },
          { $eq: ["$userId", "$$userId"] },
          { $gt: ["$expiresAt", now] },
        ] } } },
        { $project: { _id: 1 } },
      ],
      as: "session",
    } },
    { $match: { "session.0": { $exists: true } } },
    // One account may have several browsers or devices online.
    { $group: { _id: "$userId", lastSeenAt: { $max: "$lastSeenAt" } } },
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
  ]);

  const total = result?.totals[0]?.count ?? 0;
  res.setHeader("Cache-Control", "no-store");
  res.json({
    success: true,
    users: result?.users ?? [],
    pagination: {
      page, limit, total,
      totalPages: Math.ceil(total / limit),
      hasMore: page * limit < total,
    },
    asOf: now.toISOString(),
  });
};
