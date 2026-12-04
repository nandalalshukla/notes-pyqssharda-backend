import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import { PRESENCE_WINDOW_MS } from "../../../config/siteAnalytics.js";
import { Session } from "../../../models/users/session.model.js";
import type { SiteAnalyticsPulseInput } from "../../../validators/social-zod/siteAnalytics.zod.js";
import {
  SiteMetrics,
  SitePageView,
  SitePresence,
} from "../../../models/analytics/siteAnalytics.model.js";

const PRESENCE_EXPIRY_MS = 3 * 60 * 1000;
const PAGE_VIEW_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const hashId = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export const pulseSiteAnalytics = async (req: Request, res: Response) => {
  const { browserId, pageViewId } = req.body as SiteAnalyticsPulseInput;
  const now = new Date();

  // Recheck the session at the write to avoid reviving a concurrent logout.
  // $max keeps delayed requests from moving presence backwards in time.
  const sessionUpdate = req.user ? await Session.updateOne(
    { _id: req.user.sessionId, userId: req.user.userId, expiresAt: { $gt: now } },
    { $max: { lastWebSeenAt: now } },
  ) : null;
  const identity = sessionUpdate?.matchedCount === 1 ? req.user : undefined;

  // Identity comes only from server-validated authentication, never the body.
  // Browser IDs remain hashed; emails are read only by the admin endpoint.
  await SitePresence.updateOne(
    { _id: hashId(browserId) },
    {
      $set: {
        lastSeenAt: now,
        expiresAt: new Date(now.getTime() + PRESENCE_EXPIRY_MS),
        ...(identity && {
          userId: identity.userId,
          sessionId: identity.sessionId,
        }),
      },
      ...(!identity && { $unset: { userId: "", sessionId: "" } }),
    },
    { upsert: true },
  );

  // A page view ID is unique to one client-side route view. Deduplicating it
  // makes repeated heartbeats safe and the transaction prevents the event
  // record and aggregate counter from getting out of sync.
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const result = await SitePageView.updateOne(
        { _id: hashId(pageViewId) },
        {
          $setOnInsert: {
            expiresAt: new Date(now.getTime() + PAGE_VIEW_RETENTION_MS),
          },
        },
        { upsert: true, session },
      );

      if (result.upsertedCount > 0) {
        await SiteMetrics.updateOne(
          { _id: "global" },
          { $inc: { totalPageViews: 1 } },
          { session },
        );
      }
    });
  } finally {
    await session.endSession();
  }

  const [metrics, onlineNow] = await Promise.all([
    SiteMetrics.findById("global").select("totalPageViews").lean(),
    SitePresence.countDocuments({
      lastSeenAt: { $gte: new Date(now.getTime() - PRESENCE_WINDOW_MS) },
    }),
  ]);

  res.setHeader("Cache-Control", "no-store");
  res.json({
    success: true,
    data: {
      totalPageViews: metrics?.totalPageViews ?? 0,
      onlineNow,
    },
  });
};
