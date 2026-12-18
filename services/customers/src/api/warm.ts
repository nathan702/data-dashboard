import type { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import type { Logger } from "../log.js";
import type { WarmResult } from "./snapshot.js";

/**
 * POST /customers-api/internal/warm (PR 7e): Cloud Scheduler's customers-warm
 * job, every 10 minutes in working hours, keeps the memory copy loaded and
 * up to date. Only a Google-signed ID token for the scheduler's service
 * account, made for this service's address, is accepted; anything else gets
 * 401 and nothing runs. The reply carries the state, timings and row counts.
 */
export interface WarmDeps {
  /** true when the bearer token is a valid Google ID token from the allowed caller. */
  verify(token: string): Promise<boolean>;
  run(): Promise<WarmResult>;
}

/** Google's ID-token check: signature, expiry, audience, and the caller's verified email. */
export function googleWarmVerifier(audience: string, caller: string): (token: string) => Promise<boolean> {
  const client = new OAuth2Client();
  const want = caller.toLowerCase();
  return async (token) => {
    try {
      const payload = (await client.verifyIdToken({ idToken: token, audience })).getPayload();
      return !!payload && payload.email_verified === true && payload.email?.toLowerCase() === want;
    } catch {
      return false;
    }
  };
}

export function warmHandler(deps: WarmDeps | undefined, log: Logger) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    const token = /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1];
    if (!deps || !token || !(await deps.verify(token))) {
      log.warn("warm refused", { signed: !!token });
      res.status(401).json({ error: "Not allowed" });
      return;
    }
    const out = await deps.run();
    res.status(out.state === "failed" ? 503 : 200).json(out);
  };
}
