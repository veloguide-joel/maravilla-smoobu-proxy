// POST /api/care/request — CARE1 (owner request 2026-12-18): a property owner asks for CasaSure (ongoing care, a rental check or a home
// inspection) from the guest site's "For Owners" > Property care page. Stores the request (migration 0046) and e-mails the owners
// (and, on the live deployment, CasaSure). See lib/care-request.js for the contract.
import { createCareRequestHandler } from "../../lib/care-request.js";

export default createCareRequestHandler({ env: process.env });
