const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const {
  normalizeEmail,
  getClaim,
  upsertClaim,
} = require("./store");
const { mintNftToEmail, getActionStatus } = require("./crossmint");

const app = express();
const PORT = process.env.API_PORT || 4000;

app.use(express.json({ limit: "32kb" }));
app.use(
  cors({
    origin: process.env.CORS_ORIGIN || "http://localhost:3000",
  })
);

const mintLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: true,
    message: "Too many mint requests. Please try again later.",
  },
});

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function resolveEnvironment() {
  const configured = (process.env.CROSSMINT_ENVIRONMENT || "").toLowerCase();
  if (configured === "production" || configured === "staging") {
    return configured;
  }

  const apiKey = process.env.CROSSMINT_API_KEY || "";
  if (apiKey.startsWith("sk_production_") || apiKey.startsWith("ck_production_")) {
    return "production";
  }
  return "staging";
}

function getServerConfig() {
  const apiKey = process.env.CROSSMINT_API_KEY || "";
  const collectionId =
    process.env.CROSSMINT_COLLECTION_ID ||
    process.env.REACT_APP_CROSSMINT_COLLECTION_ID ||
    "";
  const environment = resolveEnvironment();
  const chain = (process.env.CROSSMINT_CHAIN || "polygon").toLowerCase();
  const allowProduction =
    String(process.env.CROSSMINT_ALLOW_PRODUCTION_MINT || "").toLowerCase() ===
    "true";

  return { apiKey, collectionId, environment, chain, allowProduction };
}

function isValidEmail(email) {
  return EMAIL_REGEX.test(email) && email.length <= 254;
}

app.get("/api/health", (_req, res) => {
  const { environment, collectionId, allowProduction } = getServerConfig();
  res.json({
    ok: true,
    environment,
    collectionConfigured: Boolean(collectionId),
    productionMintAllowed: allowProduction,
    requiresClaimCode: Boolean(process.env.CROSSMINT_CLAIM_CODE),
  });
});

app.post("/api/mint-nft", mintLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body && req.body.email);
    const claimCode = String((req.body && req.body.claimCode) || "").trim();

    if (!email || !isValidEmail(email)) {
      return res.status(400).json({
        error: true,
        message: "Please enter a valid email address.",
      });
    }

    const requiredClaimCode = process.env.CROSSMINT_CLAIM_CODE;
    if (requiredClaimCode && claimCode !== requiredClaimCode) {
      return res.status(403).json({
        error: true,
        message: "Unable to mint your NFT right now. Please try again.",
      });
    }

    const { apiKey, collectionId, environment, chain, allowProduction } =
      getServerConfig();

    if (!apiKey) {
      console.error("[mint-nft] Missing CROSSMINT_API_KEY");
      return res.status(500).json({
        error: true,
        message: "Unable to mint your NFT right now. Please try again.",
      });
    }

    if (!collectionId) {
      console.error("[mint-nft] Missing CROSSMINT_COLLECTION_ID");
      return res.status(500).json({
        error: true,
        message: "Unable to mint your NFT right now. Please try again.",
      });
    }

    if (environment === "production" && !allowProduction) {
      console.warn(
        "[mint-nft] Blocked production mint. Set CROSSMINT_ALLOW_PRODUCTION_MINT=true to enable."
      );
      return res.status(403).json({
        error: true,
        message:
          "Production minting is disabled until explicitly enabled. Use staging to test.",
      });
    }

    const existing = getClaim(email);
    if (
      existing &&
      (existing.status === "pending" ||
        existing.status === "success" ||
        existing.status === "submitted")
    ) {
      return res.status(409).json({
        error: true,
        message:
          existing.status === "success"
            ? "This email has already claimed an NFT."
            : "A mint request for this email is already in progress.",
        actionId: existing.actionId || undefined,
        status: existing.status,
      });
    }

    const { status, data } = await mintNftToEmail({
      apiKey,
      environment,
      collectionId,
      email,
      chain,
    });

    if (status < 200 || status >= 300) {
      console.error("[mint-nft] Crossmint error status=", status, "message=", data && data.message);
      return res.status(502).json({
        error: true,
        message: "Unable to mint your NFT right now. Please try again.",
      });
    }

    const actionId = data.actionId || data.id;
    upsertClaim(email, {
      status: "pending",
      actionId,
      nftId: data.id,
      createdAt: new Date().toISOString(),
    });

    return res.status(200).json({
      error: false,
      message:
        "Your NFT mint request has been submitted. Please wait while we confirm the mint.",
      actionId,
      status: "pending",
    });
  } catch (error) {
    console.error("[mint-nft] Unexpected error:", error && error.message);
    return res.status(500).json({
      error: true,
      message: "Unable to mint your NFT right now. Please try again.",
    });
  }
});

app.get("/api/mint-status/:actionId", async (req, res) => {
  try {
    const actionId = String(req.params.actionId || "").trim();
    if (!actionId || actionId.length > 80) {
      return res.status(400).json({
        error: true,
        message: "Invalid mint status request.",
      });
    }

    const { apiKey, environment } = getServerConfig();
    if (!apiKey) {
      return res.status(500).json({
        error: true,
        message: "Unable to check mint status right now.",
      });
    }

    const { status, data } = await getActionStatus({
      apiKey,
      environment,
      actionId,
    });

    if (status < 200 || status >= 300) {
      console.error("[mint-status] Crossmint error status=", status);
      return res.status(502).json({
        error: true,
        message: "Unable to check mint status right now.",
      });
    }

    const mintStatus = data.status || "pending";

    // Best-effort local claim update by actionId
    try {
      const storePath = require("path").join(__dirname, "data", "mint-claims.json");
      const fs = require("fs");
      if (fs.existsSync(storePath)) {
        const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
        Object.keys(store.claims || {}).forEach((email) => {
          if (store.claims[email].actionId === actionId) {
            upsertClaim(email, { status: mintStatus });
          }
        });
      }
    } catch (storeError) {
      console.error("[mint-status] store update failed:", storeError.message);
    }

    return res.json({
      error: false,
      actionId: data.actionId || actionId,
      status: mintStatus,
      completedAt: data.completedAt || null,
    });
  } catch (error) {
    console.error("[mint-status] Unexpected error:", error && error.message);
    return res.status(500).json({
      error: true,
      message: "Unable to check mint status right now.",
    });
  }
});

app.listen(PORT, () => {
  const { environment, collectionId, allowProduction } = getServerConfig();
  console.log(
    `[api] listening on http://localhost:${PORT} env=${environment} collection=${
      collectionId ? "set" : "missing"
    } productionMint=${allowProduction}`
  );
});
