//to manage all the users

import { Request, Response } from "express";
import { User } from "../../models/users/user.model.js";
import { NotFoundError } from "../../utils/errors/AppError.js";

interface UserCounts {
  total: number;
  active: number;
  inactive: number;
  emailVerified: number;
}

//fetch all users
export const fetchAllUsers = async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const query = typeof req.query.query === "string" ? req.query.query.trim() : "";
  const filter: Record<string, unknown> = {};
  if (query) {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    filter.$or = [{ name: regex }, { username: regex }, { email: regex }];
  }
  if (req.query.isActive === "true") filter.isActive = true;
  if (req.query.isActive === "false") filter.isActive = false;

  const hasFilter = Object.keys(filter).length > 0;
  const [users, countRows, filteredTotal] = await Promise.all([
    User.find(filter)
      .select(
        "name email username role contributions isEmailVerified isActive createdAt modRequest",
      )
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    User.aggregate<UserCounts>([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ["$isActive", true] }, 1, 0] } },
          inactive: { $sum: { $cond: [{ $eq: ["$isActive", false] }, 1, 0] } },
          emailVerified: {
            $sum: { $cond: [{ $eq: ["$isEmailVerified", true] }, 1, 0] },
          },
        },
      },
      {
        $project: {
          _id: 0,
          total: 1,
          active: 1,
          inactive: 1,
          emailVerified: 1,
        },
      },
    ]),
    hasFilter ? User.countDocuments(filter) : Promise.resolve(null),
  ]);

  const counts: UserCounts = countRows[0] ?? {
    total: 0,
    active: 0,
    inactive: 0,
    emailVerified: 0,
  };
  const total = filteredTotal ?? counts.total;

  res.status(200).json({
    success: true,
    users,
    counts,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasMore: page * limit < total,
    },
  });
};

export const fetchActiveUsers = async (req: Request, res: Response) => {
  const users = await User.find({ isActive: true })
    .select(
      "name email username role contributions isEmailVerified isActive createdAt modRequest",
    )
    .lean();
  res.status(200).json({ success: true, users });
};

export const fetchInactiveUsers = async (req: Request, res: Response) => {
  const users = await User.find({ isActive: false })
    .select(
      "name email username role contributions isEmailVerified isActive createdAt modRequest",
    )
    .lean();
  res.status(200).json({ success: true, users });
};

//deactivate a user account
export const deactivateUser = async (req: Request, res: Response) => {
  const { userId } = req.params;
  const user = await User.findById(userId);
  if (!user) {
    throw new NotFoundError("User");
  }
  user.isActive = false;
  await user.save();
  return res.status(200).json({
    success: true,
    message: "User account deactivated successfully",
  });
};

//activate a user account
export const activateUser = async (req: Request, res: Response) => {
  const { userId } = req.params;
  const user = await User.findById(userId);
  if (!user) {
    throw new NotFoundError("User");
  }
  user.isActive = true;
  await user.save();
  return res
    .status(200)
    .json({ success: true, message: "User account activated successfully" });
};

//delete a user account
export const deleteUser = async (req: Request, res: Response) => {
  const { userId } = req.params;
  const user = await User.findByIdAndDelete(userId);
  if (!user) {
    throw new NotFoundError("User");
  }
  return res
    .status(200)
    .json({ success: true, message: "User account deleted successfully" });
};
