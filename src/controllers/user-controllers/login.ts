import {
  comparePassword,
  DUMMY_PASSWORD_HASH,
} from "../../utils/hashPassword.js";
import { User } from "../../models/users/user.model.js";
import { Session } from "../../models/users/session.model.js";
import { Request, Response } from "express";
import {
  generateAccessToken,
  generateRefreshToken,
  REFRESH_TOKEN_TTL_MS,
} from "../../utils/generateJwtTokens.js";
import { deliverTokens } from "../../utils/clientTokens.js";
import { sendAndStoreOtp } from "../../utils/Otp.js";
import { hashToken } from "../../utils/hashToken.js";
import { serializeAuthUser } from "../../utils/serializeAuthUser.js";
import { Types } from "mongoose";

export const loginUser = async (req: Request, res: Response) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      success: false,
      message: "Email and password are required",
    });
  }

  try {
    const user = await User.findOne({ email }).select(
      "+password +isActive +verificationExpiresAt",
    );

    // Always run a bcrypt compare, even for a nonexistent user, against a
    // fixed dummy hash — otherwise a request for an unknown email returns
    // near-instantly while a wrong password takes ~bcrypt's cost-factor
    // delay, letting an attacker enumerate valid emails by response timing
    // despite the generic "Invalid credentials" message below.
    const isPasswordValid = await comparePassword(
      password,
      user?.password ?? DUMMY_PASSWORD_HASH,
    );

    // Use consistent message for security - don't reveal if email exists
    if (!user || !isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated, please contact support",
      });
    }

    if (user.isEmailVerified !== true) {
      const now = new Date();
      if (!user.verificationExpiresAt || user.verificationExpiresAt <= now) {
        await User.deleteOne({
          _id: user._id,
          isEmailVerified: false,
          $or: [
            { verificationExpiresAt: { $exists: false } },
            { verificationExpiresAt: { $lte: now } },
          ],
        });
        return res.status(410).json({
          success: false,
          message: "Your registration has expired. Please create a new account.",
          code: "REGISTRATION_EXPIRED",
        });
      }

      await sendAndStoreOtp(user.email, "email-verification")
        .catch((emailError) => {
          console.error("⚠️ Failed to send OTP email:", emailError);
          console.error("User can request resend OTP later.");
        });

      return res.status(403).json({
        success: false,
        message: "Please verify your email before logging in",
        code: "EMAIL_NOT_VERIFIED",
        data: { userId: user._id }, // so client can redirect to OTP screen
      });
    }

    const sessionId = new Types.ObjectId().toString();
    const accessToken = generateAccessToken(user._id.toString(), user.role, sessionId);
    const refreshToken = generateRefreshToken(user._id.toString(), sessionId);

    // Create session instead of storing token on user
    await Session.create({
      _id: sessionId,
      userId: user._id,
      refreshTokenHash: hashToken(refreshToken),
      deviceInfo: req.headers["user-agent"],
      ipAddress: req.ip,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    });

    const tokenPayload = deliverTokens(req, res, accessToken, refreshToken);

    return res.status(200).json({
      success: true,
      message: "Login successful",
      data: { user: serializeAuthUser(user), ...tokenPayload },
    });
  } catch (error) {
    throw error;
  }
};
