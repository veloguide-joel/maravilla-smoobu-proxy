// POST /api/site/event — TRACK1 (owner request 2026-12-09): one anonymous site event ("split your stay" shown / part clicked).
// No personal data. See lib/site-events.js for the contract and migration 0043 for the table.
import { createSiteEventHandler } from "../../lib/site-events.js";

export default createSiteEventHandler({ env: process.env });
