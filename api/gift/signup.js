// POST /api/gift/signup — GV1 (owner decisions 2026-12-04/05): a guest asks for the $50 MiCasaDirect gift voucher on micasadirect.com/gift.
// Issues one voucher per email address (migration 0039) and emails the code. See lib/gift-voucher.js for the contract.
import { createGiftSignupHandler } from "../../lib/gift-voucher.js";

export default createGiftSignupHandler({ env: process.env });
