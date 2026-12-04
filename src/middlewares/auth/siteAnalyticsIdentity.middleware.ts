import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import { Session } from "../../models/users/session.model.js";
import { User } from "../../models/users/user.model.js";
import { getRefreshToken } from "../../utils/clientTokens.js";
import { JWT_ALGORITHM } from "../../utils/generateJwtTokens.js";
import { hashToken } from "../../utils/hashToken.js";

// Presence-only fallback after optional access-token authentication. Older
// already-open clients do not request token refresh on their public pulse.
// A valid refresh JWT AND its exact unrevoked persisted session prove identity.
// This does not issue tokens, extend sessions, or authorize protected routes.
export const siteAnalyticsIdentityMiddleware: RequestHandler = async (req, _res, next) => {
  if (req.user) return next();
  const refreshToken = getRefreshToken(req);
  if (!refreshToken) return next();

  let payload: jwt.JwtPayload;
  try {
    const decoded = jwt.verify(refreshToken, env.REFRESH_TOKEN_SECRET, { algorithms: [JWT_ALGORITHM] });
    if (typeof decoded === "string") return next();
    payload = decoded;
    if (typeof payload.userId !== "string" || !/^[a-f0-9]{24}$/i.test(payload.userId)) return next();
    if (payload.sid !== undefined && (typeof payload.sid !== "string" || !/^[a-f0-9]{24}$/i.test(payload.sid))) return next();
  } catch {
    return next();
  }

  try {
    const session = await Session.findOne({
      userId: payload.userId,
      ...(payload.sid && { _id: payload.sid }),
      refreshTokenHash: hashToken(refreshToken),
      expiresAt: { $gt: new Date() },
    }).select("_id").lean();
    if (!session) return next();
    const user = await User.findById(payload.userId).select("role isEmailVerified +isActive").lean();
    if (user?.isActive && user.isEmailVerified === true) {
      req.user = { userId: payload.userId, userRole: user.role, sessionId: session._id.toString() };
    }
    return next();
  } catch (error) {
    return next(error);
  }
};
