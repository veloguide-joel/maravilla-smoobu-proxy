// POST /api/hosts/interest — HS3 (owner decision 2026-11-28): a vacation-rental owner joins the interest list from the guest site's
// "List your property" page. Stores the sign-up (migration 0032) and, when a sending key is configured, e-mails a notice to the owner.
// See lib/host-interest.js for the contract.
import { createHostInterestHandler } from "../../lib/host-interest.js";

export default createHostInterestHandler({ env: process.env });
