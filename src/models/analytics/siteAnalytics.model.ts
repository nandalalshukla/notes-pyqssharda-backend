import mongoose, { Schema } from "mongoose";
import { PRESENCE_WINDOW_MS } from "../../config/siteAnalytics.js";
import { Session } from "../users/session.model.js";

const siteMetricsSchema = new Schema(
  {
    _id: { type: String, required: true },
    totalPageViews: { type: Number, required: true, default: 0, min: 0 },
  },
  { timestamps: true, versionKey: false },
);

const sitePresenceSchema = new Schema(
  {
    _id: { type: String, required: true },
    lastSeenAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    sessionId: { type: Schema.Types.ObjectId, ref: "Session" },
  },
  { versionKey: false },
);
sitePresenceSchema.index({ lastSeenAt: 1 });
sitePresenceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const sitePageViewSchema = new Schema(
  {
    _id: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);
sitePageViewSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SiteMetrics = mongoose.model("SiteMetrics", siteMetricsSchema);
export const SitePresence = mongoose.model("SitePresence", sitePresenceSchema);
export const SitePageView = mongoose.model("SitePageView", sitePageViewSchema);

export const ensureSiteAnalyticsIndexes = async (initialPageViews: number) => {
  await Promise.all([
    SitePresence.createIndexes(),
    SitePageView.createIndexes(),
  ]);

  // Seed only once. Setting an initial total in deployment configuration
  // never overwrites the live counter after the first successful startup.
  await SiteMetrics.updateOne(
    { _id: "global" },
    { $setOnInsert: { totalPageViews: initialPageViews } },
    { upsert: true },
  );

  // Carry forward only recent, authenticated browser presence during the
  // rollout to session-based tracking. This never creates/revives sessions.
  const now = new Date();
  const recentSessions = await SitePresence.aggregate<{
    _id: { sessionId: mongoose.Types.ObjectId; userId: mongoose.Types.ObjectId };
    lastSeenAt: Date;
  }>([
    { $match: {
      lastSeenAt: { $gte: new Date(now.getTime() - PRESENCE_WINDOW_MS) },
      userId: { $type: "objectId" }, sessionId: { $type: "objectId" },
    } },
    { $group: { _id: { sessionId: "$sessionId", userId: "$userId" }, lastSeenAt: { $max: "$lastSeenAt" } } },
  ]);
  if (recentSessions.length) {
    await Session.bulkWrite(recentSessions.map((row) => ({ updateOne: {
      filter: { _id: row._id.sessionId, userId: row._id.userId, expiresAt: { $gt: now } },
      update: { $max: { lastWebSeenAt: row.lastSeenAt } },
      upsert: false,
    } })));
  }
};
