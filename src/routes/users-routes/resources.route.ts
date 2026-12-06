import { Router } from "express";
import { searchFromAllResources } from "../../controllers/user-controllers/searchFromAllResources.js";
import { searchSchema } from "../../validators/users-zod/search.zod.js";
import { validateMiddleware } from "../../middlewares/auth/validate.middleware.js";
import { interactionLimiter } from "../../middlewares/rateLimit/index.js";
import { clampPagination } from "../../middlewares/security/pagination.middleware.js";
import { authMiddleware } from "../../middlewares/auth/auth.middleware.js";
import { fetchMineResources } from "../../controllers/user-controllers/fetchMineResources.js";
import { libraryFile } from "../../controllers/resource/libraryFile.controller.js";

const router = Router();

router.get("/library-file", (_req, res, next) => {
  res.set({ "Cache-Control": "private, no-store", Vary: "Cookie, Authorization" });
  next();
}, authMiddleware, interactionLimiter, libraryFile);

router.get(
  "/mine",
  authMiddleware,
  interactionLimiter,
  clampPagination({ maxLimit: 50 }),
  fetchMineResources,
);

/**
 * Global Search Endpoint
 * Query params: query (required), resourceType (optional), page (optional), limit (optional)
 */
router.get(
  "/search",
  interactionLimiter,
  validateMiddleware(searchSchema),
  clampPagination({ maxLimit: 50 }),
  searchFromAllResources,
);

export default router;
