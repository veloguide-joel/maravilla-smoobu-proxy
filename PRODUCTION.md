# Production launch: working plan and state

Owner decisions (Joel, 2026-11-20): domain micasadirect.com; English, USD; 16% IVA + 5% state lodging tax added to every
total; full payment at booking for launch (50% deposit with the balance 60 days before arrival is the first post-launch
upgrade); all catalog listings sell direct; cancellation and refunds are manual (Hostaway, then the Stripe dashboard).
Cancellation policy: 90+ days before arrival, refund less a $250 fee; 89 to 0 days, no refund but a credit (less $250)
toward a stay in the same unit within one year. Claude merges and deploys test work; ChatGPT reviews sprint reports.

## Proven on TEST (2026-11-20)
One booking ran end to end with no human step after payment: kickoff run 44786323065, pipeline 44786599480
(reservation 72064398, capture, record: once each), confirmation 44789242238 (one email, delivered), status OK.

## Design rule for going live
TEST and LIVE are never mixed. Every safety check compares against the CONFIGURED mode ("test" by default) instead of the
literal "test": the database marker (`booking.instance`), the intent's environment, and Stripe's `livemode`. Production
gets its own database (marker `live`), its own GitHub environment and arm variable, and its own keys.

## Slices
| # | Slice | State |
|---|---|---|
| P1 | Taxes (`lib/checkout/tax-policy.js`, migration 0029). Off until `MV_CHECKOUT_TAX_POLICY=mx-iva16-ish5-v1` and 0029 are applied | merged (#237) |
| P2a | Checkout API + webhook take the mode from the gate; LIVE needs the full contract AND `MV_CHECKOUT_LIVE_ACTIVATION=live-payments-approved` | merged (#238) |
| P2b-1 | Reservation, capture, recording and compensation workers: `mode` option ("test" default); database marker, intent environment and payment livemode fences compare against it | merged (#239) |
| P2b-2 | Proofs (`capture-proof`, `compensation-proof`, `recovery-plan`) bind evidence to the intent's own recorded `payment.livemode` (a boolean) instead of the literal `false`; the workers' fences decide which mode may act. Cleanup and mirror stay TEST-only | merged (#240) |
| P2c-1 | Pipeline coordinator: `mode` + one explicit live listing (`coordinatorScope`). A full LIVE happy path passes on the throwaway cluster | merged (#242) |
| P2c-2 | `scripts/mv-pipeline.mjs` core `runPipelineOnce` (config check, marker check, advisory lock, selection by mode / allowlist / state / `notBefore`, per-booking coordinator call) | merged (#243) |
| P2c-3 | `scripts/mv-pipeline-wiring.mjs`, CLI env parsing (`MV_PIPELINE_*`), session-mode database only, `.github/workflows/mv-pipeline.yml` (manual dispatch only; takes effect only once on `main`). TEST wiring complete; not yet run against real providers | merged (#244) |
| P2c-4 | `createE7StripeLiveSend` (restricted live key only, `livemode` true on replies) and LIVE provider wiring. No live key exists anywhere | merged (#246) |
| P2d-1 | Recipient scope by environment: migration 0030 (`booking.gn_recipient_in_scope` admits a real address only when the marker is exactly `live`; TEST scope unchanged), `isRecipientInScopeFor`, `buildLiveBookingConfirmationRequest`, Resend executor and notification worker take `mode` | merged (#245) |
| P2d-2 | Confirmation step in `mv-pipeline` (confirmed bookings with one queued, never-attempted `guest.notify`; at most 3 per run; one worker invocation each) and `createConfirmationWiring` (accepted Resend executor / exchange, sender bookings@mail.micasadirect.com). Optional `MV_PIPELINE_RESEND_KEY` | merged (#247) |
| P2d-3 | Confirmation copy contract `bcc-v2` (MiCasaDirect, "taxes included", cancellation policy, contact info@micasadirect.com; en + es), migration 0031 (`claim_guest_notification_v3`, render CHECK admits `bcc-v1` / `bcc-v2`), worker option `copyContract`, runner sends `bcc-v2` | merged (#255); 0031 applied to both databases |
| P3 | Production database (schema at marker `live`, backups), production Vercel env, GitHub environment `mv-live` + secrets | P3-1 database done (#253); P3-2 todo |
| P4-1 | Guest checkout page `public/checkout.html` + `checkout.js` + `checkout.css` (stay from the link `?listing=&from=&to=&guests=[&name=]`, guest wording, Taxes line, the cancellation policy before payment, identical to the email; logic imported from `checkout-test.js`) and `GET /api/checkout/config` (`mode`, `termsVersion`; same gate as the checkout API) | merged (#258); "Book this new stay" for a returning guest (this PR) |
| P4-2 | Guest site (`maravilla-booking-ui`): "Book now" in the booking panel for a server-confirmed stay, linking to the checkout page; only on hosts in `CHECKOUT_ENVIRONMENTS` (today the `mcd-catalog` preview alias) | merged to `mcd-catalog` and `DEV` (booking-ui #7, #8, #9) |
| P4-3 | Go-live plan (section "Go-live runbook"); approach approved by the owner 2026-11-20 (branch `production`, `book.micasadirect.com`); owner states the Hostaway calendar is current for all listings | merged (#260) |
| P4-4 | `MV_PUBLIC_CATALOG=launch`: the 28 USD listings in any environment, never the two MXN pilots or 606998 | merged (#261) |
| P4-5 | Guest site: MiCasaDirect title, US dollar format (`$1,012.50`), `micasadirect.com` / `www` -> `https://book.micasadirect.com` for API and checkout. The proxy CORS allowlist takes the production guest origins from `BOOKING_UI_ORIGINS` (no code change) | merged to `mcd-catalog` and `DEV` (booking-ui #10, #11); browser suites not run (no Chromium here) |
| P5 | TEST proof of the new runner with taxes on ($169.40), retire the old armed chain, then one owner-approved live booking | TEST proof done 2026-11-21 (below); live booking todo |

## P2c design: the unattended chain for production

**What exists (TEST).** Four runner scripts on `main` (kickoff 799 lines, pipeline 1351, confirmation 808, status 476) driven by
GitHub Actions schedules in the `e7-test-auto` environment. Each is bound to the one TEST booking shape:
- `listingId: 606998`, `currency: "USD"`, `dbEnvironment: "test"`, the TEST Stripe account id and the Supabase project ref are constants
  in the pipeline runner and in `lib/checkout/pipeline-kickoff-plan.js` (`PINNED_PLAN_CONSTANTS`, `KICKOFF_SCOPE`, `buildPlan`);
- Hostaway URL allowlists are built from that one listing id; the dispatch transport hard-codes `listingId: 606998`;
- the kickoff request row is written by the 0024 trigger only for TEST / 606998 / USD, and `claim_pipeline_kickoff` carries the
  runner's source and closure digests as SQL literals (0026, 0028), so any runner change needs a migration;
- each runner pins one tooling commit; the arm variable is a digest over the runner files (`scripts/e7-test-arm/manifest.json`);
- the pipeline calls `runTestPipelineCoordinator` (fixed to 606998 / 'test' / livemode false);
- confirmations go only to `.invalid` addresses or the sink `delivered@resend.dev` (`booking.gn_recipient_in_scope`, 0025).

**Decision: do not convert that chain. Add one small runner that reuses the proven parts.**
The safety that matters lives in the workers, proofs, SQL claims and fences (now mode-aware: P2a, P2b). The chain around them
(kickoff request table, per-booking workflow dispatch, plan hashes, digest literals in SQL, arm digest) was built to supervise
one TEST booking at a time and is the part that cannot scale to 28 listings without a migration per change.

`scripts/mv-pipeline.mjs`, one scheduled job per environment:
1. Config from the job's environment: run mode (`test` | `live`), listing allowlist (`id:USD,...`, the same value the checkout uses),
   Stripe account id, Hostaway custom-field id, time zone. Refuses unless the database marker equals the mode.
2. Selects intents in `payment_authorized` (and the in-flight states) for allowlisted listings, oldest first, a bounded number per run;
   one database advisory lock so two runs never overlap.
3. For each: the mode-aware coordinator (P2c-1) runs reservation -> capture -> recording with the existing workers and
   `createPhaseExecutors` (`scripts/e7-connected/executor-adapters.mjs`), write budget 1 / 1 / 1 per intent, the existing protected
   reservation ids refused. Anything ambiguous stops that intent and the job exits non-zero (GitHub emails the owner).
4. Then the confirmation send for bookings that reached `confirmed` (P2d), and a status summary line.
Production: workflow `mv-live.yml`, GitHub environment `mv-live` (main only, its own secrets), schedule every 10 minutes.
TEST: the same script with mode `test` replaces the four armed runners once P5 proves it (then the arm variable is deleted).

**Slices and size.** P2c-1 small (coordinator ~340 lines, mostly constants to config). P2c-2 medium (new ~400-line script, workflow,
DB tests on the throwaway cluster with fake providers). P2d medium (one migration, worker gate, email text). P3 and P4 need the owner
for secrets and are otherwise small to medium. P5 is one TEST payment by the owner.

**Owner actions (Joel), each a form the agent opens, values typed by Joel only.**
- Stripe: create a restricted live key and a live webhook endpoint for the production URL; enter key, signing secret and account id in Vercel Production.
- Production database: choose the project (a separate Supabase project from TEST); enter its connection string where asked (Vercel Production, GitHub environment `mv-live`).
- GitHub environment `mv-live`: enter the Stripe live key, Hostaway token, database URL and Resend key.
- One TEST payment for P5 and one real booking for the final check.

## Known constraints
- The armed TEST runners on `main` pin tooling commits and a release digest (`scripts/e7-test-arm/manifest.json`). Changes on
  `e7-test` do not reach them until the pins are updated; that re-pin is part of P2c / P3.
- The CI job `c119-s4-tooling` has been red since the C136 worker fences (a frozen-`lib` assertion in a one-off 0027 packet test).
- Fenced, never touched: the C120 `outcome_unknown` notification op, the historic notification rows, and reservations
  70636076 / 71045356 / 71072615 / 71081885.

## P5 plan: TEST booking with taxes through the new runner (Mon 2026-11-23, 10:00 Mexico City = 16:00Z)

Read-only checks, 2026-11-20 21:40Z:
- Shared TEST database (Supabase `maraVilla Booking DEV`, ref `mxotevtiscernhqilyiu`): marker `test`, applied versions exactly 1..28.
- Open claims on 606998 from today on: Nov 21, 23, 28, 30; Dec 1, 8, 15, 21, 22 (`reserved`); Dec 17 (`authorized`, the fenced C120 row,
  older than any `notBefore` we set, so never selected). Free in the database: Dec 2-7, Dec 9-14. Proposed night: **Dec 10** (re-check
  Hostaway on the morning; the dashboard calendar did not render in the pane today).
- Vercel: the e7-test preview is served by project `maravilla-smoobu-proxy` (it holds every `MV_*` variable, all scoped Preview / `e7-test`).
  `-fia6` and `-eww2` are duplicates of the same repository. `MV_CHECKOUT_TAX_POLICY` is not set anywhere.
- `main` 0244e61c: the old kickoff runs on schedule (`13,43 * * * *`), last four runs green. `main` and `e7-test` are far apart
  (520 commits one way, 44 the other), so a merge is not a small step.

**A. Making the workflow dispatchable.** A `workflow_dispatch` workflow must be on the default branch. Chosen: one small PR to `main` that
adds only `.github/workflows/mv-pipeline.yml`, with an extra required input `ref` (40-hex commit of `e7-test`) used by the checkout step.
Nothing else on `main` changes. The arm digest covers only the files in `scripts/e7-test-arm/manifest.json` (arm gate, kickoff, pipeline,
confirmation: script + tests + workflow each); none of them is touched. Not chosen: merging `e7-test` into `main` (too large for this step;
it happens when the old chain is retired).

**B. One processor per booking.** The old chain picks up every new TEST / 606998 booking, and it re-prices without tax, so a taxed
booking would be refused by it. Before the test the old chain is disarmed: delete repository variable `E7_TEST_AUTO_ARMED` (GitHub web UI).
Its scheduled runs then end `CLOSED_NOOP` (0 SQL, 0 HTTP). Re-arm = re-create the variable with the release digest
(b1d6bb63...22b6 on record; re-read it from the latest armed run log before deleting).

**C. Schema.** Apply 0029 (tax) and 0030 (recipient scope by environment) to the shared TEST database through the SQL editor as the
owner, one transaction, mirroring `db/lib/migrate.js` `migrateUp`: refuse unless marker `test` and versions exactly 1..28;
`set_config('booking.migration_environment','test',true)`; the migration bytes; one `booking_migrations.applied` row each (version,
name, up / down sha256, environment); then a readback (versions 1..30). Both are additive: untaxed prices stay valid, TEST recipient
scope is unchanged. The old runners pin the schema-28 catalog and will refuse on schema 30 (fail-closed), which is consistent with B.
Order: B first, then C, so the old chain does not raise alarms.

**D. Vercel** (after C): `MV_CHECKOUT_TAX_POLICY=mx-iva16-ish5-v1`, Preview, branch `e7-test`, project `maravilla-smoobu-proxy`; redeploy.
Check: the checkout quote for one night on 606998 shows $140.00 + $29.40 tax = **$169.40**.

**E. GitHub repository variables** (not secrets): `MV_TEST_PIPELINE_LISTINGS=606998:USD`, `_NOT_BEFORE=<instant of B>`,
`_STRIPE_ACCOUNT=acct_1TyHE42B9LTneQgw`, `_REF_FIELD_ID=105433`, `_TIME_ZONE=America/Mexico_City`, `_ACCOUNT_REF=hostaway-e7-test`.
Secrets already exist in environment `e7-test-auto`. Then one empty dispatch (no bookings): expected `OK`, all counts 0. That is the
runner's first contact with the real database.

**F. Monday.** Owner: open the TEST checkout, night Dec 10, confirm the page shows $169.40, pay with the Stripe TEST card, guest
email the sink address. Claude: check the stored booking and the Stripe authorization are $169.40, dispatch `mv-pipeline` (mode test),
then verify one Hostaway reservation, one capture of $169.40, one recording, one confirmation to the sink, and a second dispatch that
does nothing.

**G. Going back.** Remove the Vercel variable and redeploy (prices return to untaxed). The old chain cannot simply be re-armed at
schema 30: it would need the 0030 and 0029 down migrations (TEST only, and 0029 down fails once a taxed price row exists). In practice the
fallback is fixing the new runner; the workers, proofs and fences under it are the ones proven on 2026-11-20.

Owner go-ahead for B and C: given 2026-11-20 ("Go").

**Done 2026-11-20:**
- B: repository variable `E7_TEST_AUTO_ARMED` deleted (owner confirmed GitHub access with his passkey), between 21:57Z and 22:26Z.
  Value before deletion: b1d6bb6395205f59f4c6dc7a0629edc6b3c6aaada7a0415a155745a3b84822b6 (equal to the recorded digest).
- C: 0029 + 0030 applied 22:28Z in one transaction through the SQL editor (script sha256 00c9833c...7485, checked in the page before
  running; precheck marker `test` and versions exactly 1..28). Readback: versions 1..30, rows 29 `price_tax` (up c7bf74acd99c...) and
  30 `gn_live_recipient_scope` (up 6ed5c3325f63...), environment `test`; 20 intents, 0 taxed; `gn_recipient_in_scope` is STABLE, refuses a
  real address and admits the sink; column `tax_minor` exists.
- A: PR #249 merged to `main` (cc210027): only `.github/workflows/mv-pipeline.yml`, inputs `mode` and `ref`.
- D: `MV_CHECKOUT_TAX_POLICY=mx-iva16-ish5-v1` created (Preview, branch `e7-test`, project `maravilla-smoobu-proxy`).
- E: the six `MV_TEST_PIPELINE_*` repository variables created (`_NOT_BEFORE` = 2026-11-20T22:30:00.000Z).
- First run of `mv-pipeline` against the real TEST database: run 44829950271 (main cc210027, ref bf254e92), success,
  `{"mode":"test","outcome":"OK","code":"NOTHING_TO_DO"}`, all counts 0.
- Quote check on the redeployed e7-test preview (Dec 12-13, 1 guest, unpaid intent that expires on its own): Accommodation $100.00,
  Cleaning $50.00, discount -$10.00, Taxes $29.40, total **$169.40**.

Remaining for Monday: step F only.

## P3-1: production database

Supabase project **MiCasaDirect Production**, ref `ewfkrzuwdkbkjeeztzsv` (created by the owner 2026-11-20). TEST stays
`mxotevtiscernhqilyiu`; `scripts/mv-db-setup.mjs` refuses that ref.

`scripts/mv-db-setup.mjs` + `.github/workflows/mv-db-setup.yml` (manual dispatch, environment `mv-live-admin`), one run as the schema
owner over the session pooler with the pinned CA:
1. every migration with environment `live` (`db/lib/migrate.js`; repeatable, forward only);
2. runtime login `mv_booking_app_live` (member of `mv_booking_app` only, no elevated attribute, role timeouts 5s / 10s);
3. its password is set by sending the SCRAM-SHA-256 verifier computed in the job (checked in tests against PostgreSQL's own hashing);
4. a login as that role proves identity, marker `live`, the timeout, and that the migration table is denied.

Owner inputs (pasted by the owner into GitHub, never seen by Claude): secrets `MV_LIVE_DB_OWNER_PASSWORD` (the database password
from project creation) and `MV_LIVE_DB_APP_PASSWORD` (a new one, 32 letters and digits). Variables: `MV_LIVE_DB_HOST`,
`MV_LIVE_DB_PROJECT_REF`. The runtime URL for Vercel production and for `mv-pipeline` live is
`postgresql://mv_booking_app_live.<ref>:<app password>@<host>:6543/postgres` (P3-2).

**Done 2026-11-20 23:0xZ:** run 44833976104 (`mv-db-setup`, action setup, ref 0cc6774d, main dea22865), host
`aws-0-us-east-2.pooler.supabase.com`: `{"outcome":"OK","code":"READY","migrationsRun":30,"applied":30,"roleCreated":true,
"checks":{"identity":true,"marker":true,"statementTimeout":true,"migrationTableDenied":true}}`. Environment `mv-live-admin` holds the
two secrets (entered by the owner).

## Cancellation policy (owner, approved 2026-11-20)

- Cancel by email to info@micasadirect.com (the owner sets up this inbox before launch).
- 90 days or more before arrival: refund of the amount paid including taxes, less a fee of US$250 + 16% IVA (US$290).
- 89 days or fewer: no refund; the amount paid less the same fee is a credit toward a stay at the same property that begins within one
  year of the original arrival date; not usable at another property.
The wording lives in `lib/checkout/booking-confirmation-copy.js` (`bcc-v2`). The production checkout page (P4) must show the same text.

**0031 applied 2026-11-21 (UTC):** TEST through the SQL editor (script sha256 e85aefdd...88aa, precheck versions exactly 1..30;
readback 31 versions, `claim_guest_notification_v3` present, CHECK names `bcc-v2`); production by `mv-db-setup` run 44841403485
(ref b84763f2: `migrationsRun` 1, `applied` 31, login checks all true). Monday's TEST booking must run `mv-pipeline` at a ref at or
after b84763f2 (the runner sends `bcc-v2`).

## P5 TEST proof (2026-11-21 UTC; done on Friday evening instead of Monday)

Booking MV-TK3NP7NN, 606998, Dec 10-11, intent a7b7d5a6. Owner paid on Stripe TEST at 00:40Z; stored price 16940 (tax 2940),
authorized 16940. `mv-pipeline` (main cc210027+, ref f3373f46, mode test), manual dispatches:
- 44845486783: `create` 1, PENDING / NOT_DUE (reservation created; the next step is scheduled about two minutes later);
- 44845660658: PENDING / NOT_DUE, no write (dispatched a few seconds early);
- 44845853741: CONFIRMED, `capture` 1, `record` 1, confirmations sent 1;
- 44846176643: NOTHING_TO_DO.
Readback: state `confirmed`, Hostaway reservation 72081660, captured 16940, offline charge recorded, every operation `succeeded`
with attempts 1 (one create, one capture, one record, one `guest.notify`), render `gn-v2` / `bcc-v2` / `en`.
Consequence for scheduling: a booking needs two runs a few minutes apart, so a 5-minute schedule confirms within about 10 minutes.

## Go-live runbook (P4-3, written 2026-11-21 from the code; target: soft launch Wed 2026-12-02)

**Shape of production**
- Guest site = repo `maravilla-booking-ui` (Vercel project `maravilla-booking-ui`); production branch `main`, which today holds only
  retired pages. `DEV` (search, property pages, Book now) is promoted to `main` at launch. Domain: `micasadirect.com` + `www`.
- Booking system = this repo (Vercel project `maravilla-smoobu-proxy`). `main` has only `api/health.js` and the dispatch workflows, so
  production serves nothing today. Proposal: a branch **`production`**, created from a tested `e7-test` commit and set as the Vercel
  Production Branch; releases are fast-forwards of `production`. `main` stays the home of the workflows (they run a given commit).
  Domain: `book.micasadirect.com` (checkout page + APIs; the checkout API accepts only its own origin).
- LIVE needs `VERCEL_ENV=production`, the full contract below and, last, `MV_CHECKOUT_LIVE_ACTIVATION=live-payments-approved`.

**Production settings, Vercel project `maravilla-smoobu-proxy`, target Production** (`validateLiveContract`, `intentApiGate`)
| Name | Value | Who |
|---|---|---|
| `STRIPE_LIVE_SECRET_KEY` | the restricted key `rk_live_...` ("MiCasaDirect booking") | owner pastes |
| `STRIPE_LIVE_WEBHOOK_SECRET` | `whsec_...` of the live webhook endpoint | owner pastes |
| `STRIPE_LIVE_ACCOUNT_ID` | `acct_1TyHE42B9LTneQgw` | Claude |
| `BOOKING_DATABASE_URL` | `postgresql://mv_booking_app_live.ewfkrzuwdkbkjeeztzsv:<app password>@aws-0-us-east-2.pooler.supabase.com:6543/postgres` | owner pastes (Claude gives the line with one placeholder) |
| `BOOKING_DATABASE_CA_PEM` | the public Supabase CA certificate (sha256 7007...f3b7) | Claude |
| `MV_CHECKOUT_ALLOWED_ORIGIN` / `MV_CHECKOUT_RETURN_URL` | `https://book.micasadirect.com` / `https://book.micasadirect.com/checkout.html` | Claude |
| `MV_CHECKOUT_LIVE_LISTINGS` | the 28 ids as `id:USD` (628346; 628372-628380; 628382-628386; 628388-628400), max 60 | Claude |
| `MV_CHECKOUT_TERMS_VERSION` | `terms-2026-12` (must not contain "test") | Claude |
| `MV_CHECKOUT_TAX_POLICY` | `mx-iva16-ish5-v1` | Claude |
| `MV_RATE_LIMIT_SALT` | 32+ random characters | owner pastes (password manager) |
| `HOSTAWAY_ACCOUNT_ID`, `HOSTAWAY_CLIENT_SECRET` | exist for Preview only; extend the existing variables to Production if Vercel allows it without showing the value, else owner pastes | Claude / owner |
| `MV_PUBLIC_CATALOG`, `BOOKING_UI_ORIGINS` | production catalog mode (P4-4); `https://micasadirect.com,https://www.micasadirect.com` | Claude |
| `MV_CHECKOUT_LIVE_ACTIVATION` | `live-payments-approved`; **added last, on the owner's word** | Claude |
No TEST name may exist on Production (`MV_CHECKOUT_TEST_*`, `MV_STRIPE_TEST_WEBHOOK`, `STRIPE_TEST_*`): the contract refuses mixed settings.

**GitHub environment `mv-live`** (runner): has `MV_LIVE_STRIPE_KEY`. Still needed: `MV_LIVE_BOOKING_DATABASE_URL` (same line as above),
`MV_LIVE_HOSTAWAY_TOKEN` (Hostaway has one account for test and real listings; the owner pastes the access token he already created
for the test runner, or creates a new one in Hostaway), `MV_LIVE_RESEND_KEY` (owner pastes a sending key). Variables (Claude):
`MV_LIVE_PIPELINE_LISTINGS` (as above), `_NOT_BEFORE` (activation instant), `_STRIPE_ACCOUNT`, `_REF_FIELD_ID` 105433 (confirm it is
the same custom field for real listings), `_TIME_ZONE` America/Mexico_City, `_ACCOUNT_REF`. A `schedule` (every 5 minutes, live mode)
is added to `mv-pipeline.yml` on `main` at activation; a booking needs two runs, so about 10 minutes from payment to confirmation.

**Stripe (live)**: webhook endpoint `https://book.micasadirect.com/api/checkout/stripe-webhook`, events `checkout.session.completed`,
`checkout.session.expired`, `payment_intent.payment_failed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`.
Open check: the webhook reads `GET /v1/account` with the restricted key (`verifyAccount`); if Stripe refuses it, one more read
permission is added to the key. Checked with a Stripe test delivery before activation.

**Runbook**
| # | Step | Who | When |
|---|---|---|---|
| 1 | P4-4 production catalog mode; P4-5 guest-site branding, money format, production hosts | Claude | Sat 21 - Sun 22 Nov |
| 2 | Owner approves this approach (branch `production`, `book.micasadirect.com`) | Joel | by Mon 23 Nov |
| 3 | Create `production` from tested `e7-test`; set it as Vercel Production Branch; add the non-secret settings; domain `book.micasadirect.com` (one DNS record at Squarespace) | Claude | Mon 23 Nov |
| 4 | One sitting of pastes (about 20 minutes): Stripe key, database line and salt into Vercel; database line, Hostaway token and email key into GitHub; create the Stripe webhook and paste its secret | Joel, forms opened by Claude | Mon 23 - Tue 24 Nov |
| 5 | Production checks with activation OFF: catalog shows the 28 listings, quotes, checkout page answers "not available", webhook test delivery, runner `status` run in live mode refuses nothing unexpected | Claude | Tue 24 Nov |
| 6 | **Availability gate:** Hostaway must hold every existing reservation (Tokeet import / Airbnb connection) before any real guest can book; otherwise the site could sell taken nights | Joel (and Jillian) | before step 8 |
| 7 | Inbox `info@micasadirect.com` exists and is read | Joel | before step 8 |
| 8 | Activation on the owner's word; schedule on; **one real booking by the owner** (cheapest available night), verified end to end, then cancelled and refunded by hand | Joel + Claude | Wed 25 - Fri 27 Nov |
| 9 | Fixes from step 8; guest site `DEV` -> `main`; `micasadirect.com` DNS to the guest site | Claude, DNS on the owner's word | Mon 30 Nov - Tue 1 Dec |
| 10 | Soft launch | - | Wed 2 Dec |
| 11 | After launch: 50% deposit / balance 60 days before arrival; retire the old test runners on `main`; remove the duplicate Vercel projects | Claude | December |

**Going back at any time:** remove `MV_CHECKOUT_LIVE_ACTIVATION` **and redeploy production** (a removed Vercel variable takes effect only in a new deployment; until the redeploy finishes checkout still accepts payments), and disable the schedule. This procedure has not been rehearsed yet. Paid bookings
already in the pipeline can still be finished by manual runs.

**Runbook step 3, done 2026-11-21 02:1xZ (owner approved the approach 2026-11-20):**
- Branch `production` created at e7-test 18737728; Vercel Production Branch of `maravilla-smoobu-proxy` set to `production` (was `main`).
- Production had no variables. Added (plain, Production only): `STRIPE_LIVE_ACCOUNT_ID`, `MV_CHECKOUT_ALLOWED_ORIGIN`,
  `MV_CHECKOUT_RETURN_URL`, `MV_CHECKOUT_LIVE_LISTINGS` (28 ids), `MV_CHECKOUT_TERMS_VERSION` = `terms-2026-12`,
  `MV_CHECKOUT_TAX_POLICY`, `MV_PUBLIC_CATALOG` = `launch`, `BOOKING_UI_ORIGINS`, `BOOKING_DATABASE_CA_PEM` (copied from the preview
  variable; sha256 equals the official CA 7007...f3b7, checked in the page before posting).
- `HOSTAWAY_ACCOUNT_ID` and `HOSTAWAY_CLIENT_SECRET`: the existing variables were extended to Production (values not shown or read).
- No TEST-named variable exists on Production. `MV_CHECKOUT_LIVE_ACTIVATION` is NOT set. No secret was entered.
- Domain `book.micasadirect.com` added to the Vercel project. DNS record still to add at Squarespace (needs the owner's passkey):
  CNAME `book` -> `7e85b09589a25110.vercel-dns-017.com`.
- Note: `micasadirect.com` already has Google Workspace MX records, so `info@micasadirect.com` can be a Google Workspace address.

## 2026-11-26 changes (work resumed after a pause, 2026-11-21 to 2026-11-25)

**DNS for micasadirect.com (Squarespace), added 2026-11-20 and 2026-11-26.** `book` CNAME to Vercel; TXT `@` SPF `v=spf1 include:_spf.google.com ~all`;
TXT `google._domainkey` (Google Workspace DKIM, 2048-bit); TXT `_dmarc` `v=DMARC1; p=none; rua=mailto:info@micasadirect.com`. The three Resend
records (`rsend.mail`, `send.mail`, `resend._domainkey.mail`) are untouched. A message from info@micasadirect.com showed SPF pass and DKIM pass
(header read 2026-11-26) but landed in spam; DMARC was added after that and has not been re-tested.

**Guest site (booking-ui PR #12, `mcd-catalog`).** Search quotes four listings at a time, cards change together, one short count line.
Owner confirmed it on the preview. Not yet merged to `DEV`.

**Checkout (PRs #265, #266, #267).** Guest wording for refusals; own wording and no price button when a listing or dates cannot be booked
(`LISTING_NOT_AVAILABLE`, `LISTING_NOT_CONFIGURED`, `NOT_AVAILABLE`); TEST listing ceiling 10 -> 60.

**TEST preview settings (Vercel, branch e7-test), changed 2026-11-26 on the owner's instruction.** `MV_CHECKOUT_TEST_LISTINGS` = 606998 plus
the 28 launch listings (all USD); `MV_PUBLIC_CATALOG` = `launch`; `MV_CHECKOUT_RETURN_URL` = `.../checkout.html` (was `checkout-test.html`,
which sent the owner to the operator page after a TEST payment). `MV_TEST_PIPELINE_LISTINGS` is still `606998:USD`, so a TEST payment on
any other listing is NOT processed by the runner: no Hostaway reservation is created. One such unprocessed TEST authorization exists
(owner, 2026-11-26, total $1,225.13); left as is.

**Confirmed on a real iPhone (owner, 2026-11-26).** The checkout reaches the API (no `ORIGIN_NOT_ALLOWED`), a TEST payment completes and
returns from Stripe.


## 2026-11-26 (later): safety items from the owner's review of 2026-11-21

**Live runner locked to an approved commit (main PR #270).** In live mode `mv-pipeline` stops before checkout unless it was dispatched from
`main` and `inputs.ref` equals repo variable `MV_LIVE_APPROVED_REF` (40 hex). The variable is NOT set: every live run refuses. Environment
`mv-live` now admits the `main` branch only (GitHub setting). The guard has not been fired yet (first live attempt should be a wrong ref).

**Read-only status (PR #271; main PR #272).** `scripts/mv-status.mjs`: one READ ONLY transaction, no lock, no provider call, database URL
only. `mv-pipeline` input `action: status`. Proven on TEST, run 45871169735: `ATTENTION / PAID_ON_UNLISTED_LISTING`, `unlistedPaid: 2`
(the owner's two TEST payments of 2026-11-26 on launch listings, which the TEST runner may not process). Expected, left as is.

**Watchdog (main PR #273).** `mv-watchdog.yml`, manual dispatch for now: job `status` (the script above) and job `freshness` (last
successful `mv-pipeline` run younger than N minutes). Proven on TEST, run 45871746182: both jobs failed as they should (`unlistedPaid 2`;
`RUNNER_STALE`). A failed job emails the owner through GitHub. To do at activation: add the schedules (runner every 5 minutes, watchdog
every 15 with `max_runner_age_minutes` 15). Not built: the daily three-way reconciliation (database / Stripe / Hostaway); alerts by
text message. Both run on GitHub, so a GitHub outage silences runner and watchdog together.

**Operator test page off the production hosts (PR #271).** `vercel.json` redirects `/checkout-test.html` to `/checkout.html` on
`book.micasadirect.com` and `maravilla-smoobu-proxy.vercel.app`. On e7-test only: the `production` branch has NOT been updated since
2026-11-21, so production still serves the old page and lacks today's checkout wording. Promotion needs the owner's go.

**Production read-only sweep (2026-11-26, current production deployment).** All 28 launch listings answer the quote API in USD; 26 priced
in one of two sample weeks, the other two (628376, 628388) priced in a third week (their sample weeks were booked). Pilot listing 404;
`/api/checkout/config` 404 (activation off). `https://book.micasadirect.com/checkout.html` loads over HTTPS and quotes.

**Guest site.** booking-ui `mcd-catalog` merged to `DEV` (search fix).

## 2026-11-26 (afternoon): promotion and runbook step 4 (the owner's paste sitting), done

**Promotion (owner: "promote").** `production` fast-forwarded fde99ab -> 66f3f120. Checked on `book.micasadirect.com`: `/checkout-test.html`
lands on `/checkout.html`; new checkout wording served; `/api/checkout/config` 404; five sample listings quote in USD; pilot 404.

**Vercel Production, pasted by the owner (all type sensitive, Production only):** `MV_RATE_LIMIT_SALT`, `BOOKING_DATABASE_URL`,
`STRIPE_LIVE_SECRET_KEY` (a second restricted key "MiCasaDirect website": Payment Intents write, Checkout Sessions write; the first key
stays the runner's), `STRIPE_LIVE_WEBHOOK_SECRET`. No TEST-named variable on Production. `MV_CHECKOUT_LIVE_ACTIVATION` is NOT set.
These four take effect at the next production deployment (none has happened since they were added).

**Stripe live webhook** `micasadirect-live-checkout` -> `https://book.micasadirect.com/api/checkout/stripe-webhook`, five events
(the four `checkout.session.*` and `payment_intent.payment_failed`), snapshot payload, API version 2026-06-24.dahlia. Not yet delivered to.

**GitHub environment `mv-live`, pasted by the owner:** `MV_LIVE_BOOKING_DATABASE_URL`, `MV_LIVE_HOSTAWAY_TOKEN` (the access token used for
the TEST runner; one Hostaway account), `MV_LIVE_RESEND_KEY` (sending access, domain `mail.micasadirect.com`). Repo variables (Claude):
`MV_LIVE_PIPELINE_LISTINGS` (28), `_NOT_BEFORE` 2026-11-26T19:00:00.000Z, `_STRIPE_ACCOUNT`, `_REF_FIELD_ID` 105433, `_TIME_ZONE`,
`_ACCOUNT_REF` hostaway-live, and `MV_LIVE_APPROVED_REF` = 66f3f1204a8a315a94694b214ed6e177d5329170 (the promoted commit).

**Proofs (live mode, nothing to process):**
- run 45882726763, wrong ref: stopped at the guard, `LIVE_REFUSED: ref is not the approved commit`, nothing checked out.
- run 45882909910, `action: status`: `OK / NOTHING_IN_FLIGHT` (the live database line and CA are right).
- run 45886371510, `action: run`: `OK / NOTHING_TO_DO`, confirmations `DONE` (wired). Configuration complete, live key kind accepted,
  lock taken and released. No provider was called (no candidates), so the Hostaway token, the Stripe key's permissions and the Resend
  key are NOT yet proven; they are proven by the owner's first real booking.

**Open before activation:** production redeploy so the four settings load; webhook delivery and `GET /v1/account` with the website key
(both only answer once activation is on); `_REF_FIELD_ID` 105433 confirmed for real listings; stop procedure rehearsed; schedules.
For the first booking: `MV_CHECKOUT_LIVE_LISTINGS` and `MV_LIVE_PIPELINE_LISTINGS` reduced to ONE listing.

**Correction to the settings table (2026-11-26, found at activation):** Production also needs `MV_CHECKOUT_MODE` = `live`. Without it the
mode defaults to `test`, which refuses any deployment that can see LIVE settings, so `/api/checkout/config` stayed 404 after
`MV_CHECKOUT_LIVE_ACTIVATION` was added. Added on the owner's "go live" of 2026-11-26 together with the activation value;
`MV_CHECKOUT_LIVE_LISTINGS` narrowed to `628392:USD` for the owner's first booking.

## 2026-11-26: first LIVE booking by the owner (runbook step 8), and the stop rehearsal

**Activation (owner: "go live", 14:xx Mexico City).** Production `MV_CHECKOUT_LIVE_LISTINGS` = `628392:USD`, `MV_CHECKOUT_MODE` = `live`,
`MV_CHECKOUT_LIVE_ACTIVATION` set; production redeployed; `/api/checkout/config` -> `{ mode: live, termsVersion: terms-2026-12 }`.

**First attempt stopped before payment (nothing charged).** Pay step answered 503; intent stayed `details_collected`, no case.
Cause, proven with the read-only workflow `mv-stripe-key-check` (main PRs #277-#279; runs 45889151218, 45889748549): a restricted
key gets 403 `more_permissions_required` on `GET /v1/account` unless it has `connected_account_read` = the row **Accounts: Read**
(group Connect) in Stripe's key form. The owner added it to both keys ("MiCasaDirect website", "MiCasaDirect booking"); run
45892402219 then returned 200 and the configured account id for the runner key. Required key permissions are therefore:
website key = Payment Intents write, Checkout Sessions write, Accounts read; runner key = those plus Charges and Refunds read.

**Second attempt, end to end.** Listing 628392, 2027-05-18 to 2027-05-20, 2 guests, total USD 163.35 (150.00 - 15.00 + 28.35 tax).
Intent 93090208-931e-4dd8-9d6f-f30512d5cb2f.
- status run 45893297907: `payment_authorized` 1 minute after payment (live webhook delivered and verified; website key works).
- run 45893595173: `PENDING / NOT_DUE`, writes create 1 (Hostaway reservation created; the Hostaway token works).
- run 45894399723: `CONFIRMED`, writes capture 1, record 1; confirmations sent 1 (runner key captures; Resend key sends).
Still to do by hand: owner confirms the email arrived and the reservation in Hostaway; cancel the reservation in Hostaway; refund in
Stripe (owner clicks); three-way reconciliation; record the external cancellation.

**Stop rehearsal.** `MV_CHECKOUT_LIVE_ACTIVATION` deleted from Production at 2026-11-26T20:56:25Z. As documented, the running deployment
kept answering until the redeploy; see the times below.

**Stop rehearsal, result (2026-11-26).** Activation deleted 20:56:25Z; `/api/checkout/config` still 200 at 20:56:44Z (old deployment);
`production` fast-forwarded 20:58:12Z, deployment ready 20:58:24Z; at 21:00:03Z config 404 and the webhook path 404, quotes still
answer. So stopping takes one redeploy, about 2 to 4 minutes end to end. Production is now: `MV_CHECKOUT_MODE` = `live`,
`MV_CHECKOUT_LIVE_LISTINGS` = `628392:USD` (ONE listing; restore the 28 before launch), activation ABSENT. Payments are off.
Owner confirmed: reservation visible and confirmed in Hostaway; confirmation email arrived in the inbox (not spam) at 14:55 local.
Open: the owner cancels the Hostaway reservation and refunds USD 163.35 in Stripe; then reconcile and record the external cancellation.
The first attempt's intent (2027-05-11 to 05-13) is still `details_collected`; it expires by itself.

**P7 (PR #281, e7-test only; NOT promoted).** Owner feedback after the live booking. The guest checkout page now reads the status by
itself every 30 s for up to 25 minutes while a paid booking is being confirmed (server limit 40 reads per booking per 10 minutes);
"Refresh status" is hidden while it checks and once the booking is settled. Waiting picture: a plane flying to a pin labelled Bucerias
(inline SVG, CSS motion path, still under reduced motion). Seen animating on the e7-test preview (element forced visible); the automatic
reads have not been watched through a real waiting state yet.

**Not started: confirmation email content (owner feedback).** No property name, ISO dates, no arrival details, plain text. The copy is
a versioned contract (`bcc-v2`: DB CHECK, claim function v3, worker, executor), so adding the property name and long dates means a new
`bcc-v3`, migration 0032 on both databases and a trusted source for the listing name. Planned as its own slice.

**Known wait.** On a 5-minute schedule a booking needs two runner passes: about 10 minutes from payment to confirmation (the first
pass creates the Hostaway reservation and sets a due time a few minutes ahead; the second verifies, captures, records and sends).

## 2026-11-26 (evening): promoted, schedules on, guest-site hygiene (owner: "you can do your next steps")

**Production** = e7-test f492f0a (P7 waiting page + P7-1b). `MV_CHECKOUT_LIVE_LISTINGS` restored to the 28 launch listings.
`MV_CHECKOUT_LIVE_ACTIVATION` is ABSENT: payments are off (`/api/checkout/config` 404, webhook 404; quotes answer).

**Schedules (main PR #284).** `mv-pipeline` every 5 minutes and `mv-watchdog` at :07/:22/:37/:52, both LIVE with
ref = `MV_LIVE_APPROVED_REF` (66f3f120; the runner code has not changed since). Scheduled jobs run only while repo variable
`MV_LIVE_SCHEDULE` = `on`; it was set at 23:21Z. First scheduled runs: runner 45910861848 `OK / NOTHING_TO_DO`; watchdog 45911036193
status `OK / NOTHING_IN_FLIGHT`, freshness `OK` (1 minute). To stop the schedule: delete or change `MV_LIVE_SCHEDULE` (no commit).
Left on overnight on purpose, with payments off, to measure how late GitHub starts scheduled runs (the watchdog's limit is 30 minutes).
`MV_LIVE_PIPELINE_LISTINGS` holds the 28 listings (an attempt to narrow it to one did not save; harmless).

**Guest site (booking-ui PRs #14, #15; `mcd-catalog` and `DEV`).** `.vercelignore`: only the guest page is deployed. The old admin page
(its `/api/holds/*` endpoints no longer exist), old drafts, reference pages, `tools/` and `tests/` stay in the repository but answer 404.
Checked on the preview: 28 cards, `/` and `/property/:id` 200, the excluded paths 404.

**Still running on main:** the old `e7-hosted-*` scheduled workflows (kickoff, status, booking-confirmation). They are disarmed
(`E7_TEST_AUTO_ARMED` deleted) and report success without doing anything; to retire after launch.

**Launch steps left (each on the owner's word):** booking-ui `DEV` -> `main`; micasadirect.com added to the booking-ui Vercel project
and pointed in Squarespace DNS; decide indexing (the guest page has no noindex and robots.txt allows all); add
`MV_CHECKOUT_LIVE_ACTIVATION` and redeploy. Before that: the owner cancels reservation MV-Z6KV455M in Hostaway and refunds USD 163.35.

## 2026-11-28: guest-site additions and the owner interest list (TEST only so far)

- **Manage my booking (M1, PR #289):** `public/manage.html`; `POST /api/checkout/intent-step {step:"lookup", ref, email}` (no bearer, read-only,
  complete or host-cancelled bookings only, 10 tries/hour per reference). Not yet promoted. No link from the guest site or the e-mail yet.
- **Full listing descriptions (PR #288):** `PUBLISH_DESCRIPTION = true` behind the private-content scan (owner decision). Not yet promoted.
- **Owner interest list (HS3, PR #290):** `POST /api/hosts/interest` (`lib/host-interest.js`), migration `0032_host_interest`.
  - 0032 is **applied to the TEST database only** ("maraVilla Booking DEV", 2026-11-28, SQL editor, one transaction). **NOT applied to LIVE.**
    Until it is, the LIVE endpoint answers 503 and the hosts page falls back to a pre-filled e-mail. Apply to LIVE only on the owner's word.
  - Vercel **Preview** settings: `MV_HOST_INTEREST_FROM=hosts@mail.micasadirect.com`, `MV_HOST_INTEREST_TO=info@micasadirect.com`,
    `MV_HOST_INTEREST_RESEND_KEY` (owner-pasted; sending access; set for Preview AND Production). Production still needs FROM and TO
    before notices are sent there.
  - `MV_HOST_INTEREST_CONFIRM=enabled` (Preview) also sends a fixed-text confirmation to the person who signed up; replies go to the owner.
  - The runtime role can add a sign-up and mark its notice sent; it cannot read the list. The owner reads `booking.host_interest` in Supabase.
- **Reminders set for the owner:** security review before live payments (2026-11-30); light code clean-up (2027-01-11).

## 2026-11-28 (afternoon): owner interest list made live on the booking system (owner: "ready to make live")

- Migration **0032 applied to the LIVE database** ("MiCasaDirect Production", SQL editor, one transaction; environment marker read back `live`;
  table present, row security on, runtime role may add and mark only, 0 rows).
- Vercel **Production**: `MV_HOST_INTEREST_FROM`, `MV_HOST_INTEREST_TO`, `MV_HOST_INTEREST_CONFIRM=enabled` added; the sending key was already there.
- **Promoted** e7-test `61074fb` to `production` (fast-forward). This also took live: checkout brand colours, full listing descriptions behind
  the scan, and Manage my booking (which answers 404 while payments are off, like the rest of the intent API).
- Read back on book.micasadirect.com: `/api/health` 200, `/api/booking/listings` 200, `/api/checkout/config` 404 (payments still OFF;
  `MV_CHECKOUT_LIVE_ACTIVATION` absent), `/api/hosts/interest` answers (403 to a non-guest-site origin).
- **Not done:** the guest site itself is still preview-only (micasadirect.com is not attached), so no live sign-up has been made yet.
  `MV_LIVE_APPROVED_REF` (the runner's commit) is unchanged.

## 2026-11-28 (evening): security fixes, and the bcc-v3 confirmation e-mail made live (owner: "YES, go")

- **Security review, first pass (read-only) and three fixes:** anti-framing / no-sniff / referrer headers on every response (both sites);
  GitHub secret scanning and push protection on (both repositories); branch protection (no force-push, no deletion, admins included) on
  `production` and `main` here and `main` of the guest-site repository. Both repositories stay public while the owners are the only hosts;
  the booking repository goes private before third-party hosts are connected. From now on this file carries no booking references, guest
  details or account identifiers.
- **Schedules measured (two days, all runs successful):** the 5-minute runner starts a median of 7 minutes apart, longest gap 31. The
  watchdog's runner-age limit is now 45 minutes.
- **Confirmation e-mail `bcc-v3`** (home name, written-out dates, Manage my booking link):
  - Migration **0033 applied to TEST and to LIVE** (SQL editor, one transaction each; read back: environment marker, the claim function and
    the CHECK both admit bcc-v3, the CHECK is valid, runtime role may execute, public may not). `bcc-v1` / `bcc-v2` remain admitted.
  - Proven on TEST with a real test booking on the pilot listing: confirmed, and the render row records `gn-v2 / bcc-v3 / en`, notify
    succeeded. (A test booking made with a real address is held back with `RECIPIENT_OUT_OF_V1_SCOPE`, as designed.)
  - `production` promoted to e7-test `4c5707a`; **`MV_LIVE_APPROVED_REF` moved to the same commit**; the next scheduled LIVE runner pass
    checked out that commit and reported OK / NOTHING_TO_DO.
  - Not yet seen in a real inbox: the first LIVE booking after this is the first real send of the new wording.
- **TEST runner note:** it is confined to the pilot listing. A test booking on any other listing is never processed (the status look
  reports it as paid-on-unlisted); use the direct checkout link for the pilot listing and the sink address as the guest e-mail.
- Payments remain OFF (`MV_CHECKOUT_LIVE_ACTIVATION` absent).

## 2026-11-28 (night) — cancellations made in Hostaway are detected automatically (XC1)

- The runner reads each upcoming confirmed booking's status from Hostaway (GET only), each booking about once every half hour
  (6 five-minute slots, at most 10 reads a run). Output has a new `cancellations` block: upcoming / checked / recorded / unknown / attention.
- Hostaway "cancelled" -> `booking.record_detected_cancellation` (migration 0034) records it through the 0027 function and releases the
  nights. Recorded as attested_by `system`, justification `DETECTED_CANCELLED_IN_HOSTAWAY`, refund `pending`.
- An unclear or failed read is never treated as cancelled. A refusal by a 0027 rule makes the run ATTENTION (watchdog flags it).
- Migration 0034 applied on TEST and LIVE (owner's yes, 2026-11-28). Proven on TEST: owner cancelled a test reservation in Hostaway,
  the next due run recorded it and released the claim.
- Cancelling and refunding themselves stay manual (Hostaway / Stripe). NOT built yet: reading the refund from Stripe; an email notice to the owner.
- Known trade-off: the web runtime shares the runner's database role, so it can also call the 0034 function (it can release nights for a
  booking whose reservation number it supplies; it cannot move money). Splitting the roles belongs to the January clean-up.

## 2026-11-29 — speed: listing feed, card photos, search (PERF1–3)

- PERF1: `/api/booking/listings?cdn=1` from an allowlisted origin is served from Vercel's CDN (5 min fresh, then stale-while-revalidate).
  The guest site requests it with `cache: "no-store"` so the browser keeps no copy. Without the parameter the route is unchanged.
  Effect: a Hostaway edit to a name / photo / description can take about 5 minutes to show. Prices and availability are not cached.
- PERF2 (guest site): card photos go through Vercel image resizing (480/768/1080 webp, fallback to the original); only the first row
  loads eagerly. Only the 28 card photos are resized (plan quota not checked).
- PERF3: a quote keeps a listing's constraints in instance memory for 5 minutes and starts the calendar read in parallel; the guest site
  shows each home's answer as it arrives, 6 checks at a time. Calendar and price are read fresh for every quote.
- Measured on preview: first load 5.6 s -> 0.65 s; 28-home search 7.9 s -> about 3 s (first price at about 0.5 s).
- Known ceiling: a search still makes about 2 Hostaway calls per home; Hostaway documents 15 req/10 s per IP and 20 per account. Before
  third-party hosts (March 2027): keep our own calendar/price copy refreshed in the background and search that.

## 2026-11-29 (afternoon) — refunds read from Stripe; cancellation and refund e-mails (XC2)

- Migration 0035 applied on TEST and LIVE (owner's yes, 2026-11-29). Additive only. On LIVE the one cancellation recorded before it is
  held (`PREDATES_NOTICES`), so no e-mail is ever sent for it.
- Runner (new `followups` block in its output): for a recorded cancellation still waiting for a refund it reads the PaymentIntent from
  Stripe (GET only, about every half hour, for 60 days). An amount above zero is recorded through the 0027 function as `system`.
  Zero writes nothing ("no refund" is never inferred).
- Guest e-mails, owner-approved wording, English: "cancelled" (no amount) after Hostaway confirms the cancellation in the same run;
  "refunded" (amount) after Stripe confirms the recorded amount in the same run. One of each per booking, at most. Recipient scope is the
  database's existing rule. The owner gets a one-line note for each (booking reference only).
- Manage booking shows the refunded amount.
- Proven on TEST: owner cancelled in Hostaway and refunded in Stripe test mode; one run recorded both and sent both e-mails; a second
  run sent nothing.
- Production code promoted and `MV_LIVE_APPROVED_REF` = `5e37a1d772417387a9d03330896e52dce4c0aa30` (owner confirmed, 2026-11-29 evening).
  First scheduled live run on it: OK / NOTHING_TO_DO, `followups` DONE, nothing sent.
- Still manual: cancelling (Hostaway) and refunding (Stripe). A refund without a cancellation is not handled.

## 2026-11-29 (night) — linked units block each other for direct bookings (LINK1); calendar facts

- Migration 0036 applied on TEST and LIVE (owner's yes). `booking.listing_links`: Victoria View #201 two-bedroom (628396) -> one-bedroom
  (628397), studio (628398); Las Vueltas Unit B two-bedroom (628393) -> one-bedroom (628394), studio (628395). A claim on a parent is
  refused while a child holds overlapping nights and the reverse; siblings do not block each other. Callers answer DATES_CLAIMED.
  Covers bookings made HERE only. The partner unit still shows as available on the site until Pay (follow-up after launch).
- Tested against a real local database (`npm run test:db`, file `test/db/link1-linked-listings.test.mjs`). NOTE: the full `test/db`
  suite has 84 failures that predate this change (schema-pin tests not updated for migrations after 0028) — January clean-up.
- Calendar facts learned today (read-only review): Hostaway's bookings for the 28 homes are iCal PLACEHOLDERS fed from the legacy
  channel manager, not real reservations; they matched it night for night for 15 months. Of about 154 upcoming bookings there, only 16
  are Airbnb; the rest are direct and must be imported into Hostaway before the legacy system is switched off.
- Do NOT use Hostaway's own "Linked listings" while the legacy feed is running: the feed's mirrored blocks on the parent are pushed down
  to both children, and unlinking keeps them (tried 2026-11-29; 38 nights had to be reopened by hand). Link in Hostaway only at the
  Airbnb switch, after the feed is gone.

## 2026-11-30 — Legacy-system migration: direct bookings imported, Airbnb pricing prepared

No code change. State of the booking system of record (the PMS) after today:

- **Direct bookings imported.** All upcoming direct bookings from the legacy system were loaded into the PMS
  through its "Import reservations" CSV (all three automation boxes unticked; a one-row trial first, which sent
  nothing). Bookings missing an email carry the owners' inbox as a stand-in, to be corrected during clean-up.
  Re-importing a row with the same external id replaces it, so top-ups are safe.
- **Stand-ins.** Each home still has the legacy calendar feed; its stand-in reservations sit beside the real
  ones (same nights). Removing a home's feed with "keep existing reservations" unticked deletes the stand-ins
  and leaves the real bookings — verified on one home (its feed is now removed; link kept privately).
  **Do not remove a feed on a home with channel (Airbnb) stays until the channel bookings have arrived.**
- **Night-by-night check** after the import: 28 of 28 homes identical to the legacy system through July 2028.
- **Prices.** PMS nightly / weekly / monthly prices match the legacy 2026/27 rates on all 28 homes.
- **Owner pricing decisions applied in the PMS (all 28 homes):** Airbnb markup 20% (covers the host-only
  service fee, rounded up); cleaning fee USD 50 on every channel including direct; "suitable for children" and
  "suitable for infants" ticked (no child equipment amenities). The owner's own two older listings and the TEST
  listing were not touched.
- **Consequence for our checkout:** quotes now carry a `fee` line "Cleaning fee" (50). The 10% direct discount
  applies to accommodation only. **To do before launch:** run a full TEST booking with a fee line through
  payment; change the "average per night" display so it does not include the fee.
- **PMS dashboard automation notes:** buttons respond to `element.click()` and to focus + Enter; list pickers
  need keyboard (Enter, ArrowDown) and load more rows on scroll; "Copy settings to other listings" on Price &
  fees copies chosen fields to chosen homes (never "Select all" — it includes the owner's own listings);
  amenities were ticked per home, not bulk-copied.
- **Remaining for changeover (needs the Airbnb account holder present):** disconnect the legacy system from
  Airbnb, connect the account to the PMS, map (never import) the 28 listings, confirm channel bookings arrived,
  remove the remaining feeds, top-up import, two owner blocks, link the two linked-unit groups, re-run the
  night-by-night check, then disconnect the owner's own channel link. Legacy system stays on as fallback.

## 2026-11-30 — Book Direct v2 (on e7-test and the catalog preview; NOT in production)

Owner decision: the Book Direct discount is measured against the listing-channel (Airbnb) price, per home.

- `direct-v2` in `lib/direct-pricing.js`; per-home settings at the foot of `lib/direct-policy.js`
  (20% channel markup on all 28 homes; discount 15%, and 20% on 628374, 628383, 628384, 628385, 628388, 628389).
  Changing a home's discount = edit that list. The markup there must equal the PMS Airbnb markup.
- No migration. In a v2 price `standard`/`eligible` are channel-price figures; `pmsTotalMinor`, `markupBps`,
  `markupMinor` are in the snapshot and the quote fingerprint. Listings without a setting stay on `direct-v1`.
- Runner: `scripts/mv-pipeline-wiring.mjs` passes `DIRECT_REFERENCE_MARKUP_BPS` from the stored price.
  **Going live needs:** promote e7-test → production AND move `MV_LIVE_APPROVED_REF` to a commit that
  contains this change (otherwise the runner cannot reproduce a v2 price and will refuse the booking).
- Guest site (`mcd-catalog`): crossed-out Airbnb price, "Save N% vs Airbnb", nightly rate without fees.
- **Do not show this publicly before the Airbnb account is connected to the PMS:** until then Airbnb still
  shows the plain rate, so "Airbnb price" on our site would be 20% higher than the real one.
- **Still to do before launch:** one full TEST booking with the cleaning fee and a v2 price through payment,
  reservation and confirmation; owner to review the preview.

### 2026-11-30 (later) — discount now covers the cleaning fee

Owner: the fee outside the discount made the saving look smaller than stated on short stays. For the 28 homes the
rate is taken from the whole channel total (accommodation at the channel price + cleaning fee at face value), so
crossed-out total and direct total differ by exactly the home's rate. PMS cleaning fee is now USD 55 on all 28
homes. Per-home `discountFees: true`; stored prices carry `discountFees` / `feesInDiscountMinor`; the runner passes
`DIRECT_DISCOUNT_FEES`. Verified on e7-test for all 28 homes (fee 55, six homes at 20%). Production still runs
direct-v1 and is not public.

## 2026-12-01 — Airbnb moved from Tokeet to Hostaway

- Tokeet's access to the host Airbnb account was removed; the account is now connected to Hostaway.
- All 28 Airbnb listings are mapped to their Hostaway listings (mapped, not imported). One extra,
  unused-looking Airbnb listing was left unmapped pending the owner's answer.
- Every Airbnb booking arrived in Hostaway as a real Airbnb reservation.
- Linked listings set in Hostaway: 628394 and 628395 under 628393; 628397 and 628398 under 628396.
- The temporary Tokeet calendar feed has been removed from 26 of the 28 homes. It remains on
  628376 and 628391 only, because each carries an owner block that exists only in that feed.
  Next: enter those two owner blocks in Hostaway by hand, then remove the last two feeds.
- Night-by-night check after the removals: all 28 homes match the Tokeet calendar of 2026-11-30.
  The only difference is 628396 now correctly blocked for a stay booked on its studio (linked unit).
- Still to do: owner disconnects his own Airbnb account from Hostaway; friend's Airbnb test booking;
  TEST-system booking with a test card; then, on the owner's word, domain, live payments, real-card test.
- Payments remain OFF. Guest site remains preview-only and noindex.

### 2026-12-01 (later) — channel and TEST proofs

- Channel round trip proven: a booking made on Airbnb blocked the home on our calendar within about a minute, and its
  cancellation freed the nights again within about a minute.
- Channel prices checked against a real Airbnb quote: 20% markup, the PMS weekly discount, cleaning fee and 21% tax all agree
  (difference of about a dollar from the channel's whole-dollar nightly rounding).
- Guest site preview (`mcd-catalog`): Airbnb total and direct total are shown with taxes included.
- The pilot TEST listing follows the standard direct-v2 rule (#316) so TEST bookings use the v2 price path.
- **Full TEST booking with a fee line and a v2 price: passed** (runner at `516cb8b`): reservation created, payment captured,
  booking recorded as confirmed; total 298.27 (240 + 50 fee, 15% off the channel total, 51.77 tax). The confirmation was held
  because the owner used a real address (out-of-scope rule, as designed). This closes the "still to do before launch" TEST item.

## 2026-12-01 — LIVE: guest site public, payments on, faster confirmation

- **Guest site live** at `www.micasadirect.com` (apex redirects). booking-ui `main` = the reviewed catalogue branch; both domains on
  the booking-ui Vercel project; DNS at the registrar: `A @ 216.150.1.1`, `CNAME www` to the Vercel target. Still **noindex**
  (page metas and a site-wide `X-Robots-Tag` header in `vercel.json`): remove both when the owner says.
- **Payments ON**: `MV_CHECKOUT_LIVE_ACTIVATION` set on Production; `/api/checkout/config` reports live. To stop: remove it and redeploy.
- **First live booking on direct-v2 with a fee line passed** (owner, real card): reservation, capture, record, confirmation e-mail,
  nights blocked. To be cancelled in the PMS and refunded by the owner.
- **`production` = e7-test `812c6d0`.** `MV_LIVE_APPROVED_REF` is still `33420e2` (runner code is identical for the 28 homes; the later
  commits are the TEST-listing setting, the checkout page and notes). Move it at the next runner change.
- **FAST1 (workflow on `main` only, PRs #317-#321):** the scheduled LIVE job makes its pass, then watches for about 14 minutes: a
  read-only status look every 5 s, and the same pipeline script runs at once when a paid booking is in flight (a queued e-mail alone:
  once a minute; a full pass at least every 5 minutes). The next scheduled job queues behind it. Manual runs: input `watch`.
  Measured on TEST: reservation created about 10 s after payment, confirmed in a little over 2 minutes.
  **Depends on free Actions minutes for public repositories**: before the repositories go private, replace it with a dispatch on
  payment (needs a token the owner creates) or another host.
- **Why not faster:** the PMS create reply does not echo our booking reference, so the reservation worker takes the
  `CREATE_REF_NOT_ECHOED` path and waits `FRESH_AFTER_DISPATCH_MS` (2 minutes; the database enforces the same rule) before the
  read-back proof. Next job: get the reference echoed at create (or an equally strong immediate proof) so capture can follow at once.
  Do not simply shorten the wait.
- **W2 checkout page (#320, live):** journey animation timed to the wait, steps from server-reported screens, saving against the
  channel total (tax included), tips from our own guide, arrival screen with View my booking, site navigation; no Refresh / reset
  controls on the happy path (reset only on problem screens or after the 25-minute pause). Status reads: 30 s, 15 s between minutes
  2 and 3, then 40 s (at most 20 per 10 minutes).
- **Open:** two owner blocks keep the legacy feed on 628376 and 628391 (feed ends 2026-12-16); share preview title and image;
  do-not-translate home names on the guest site; remove noindex; old TEST confirmations stay queued on TEST (held by design).

### 2026-12-01 (afternoon) — W3 live: confirmation in about half a minute

- **W3 (#322):** in the step after the create, and only within 45 s of it, the reservation worker makes ONE by-id read of the
  reservation id recorded on the settled create row (executors bound to that id, `reservation-recovery` factory). A complete
  "created" match for the booking's plan, including our ref, applies the create outcome as on the ordinary created path; anything
  else changes nothing and the fresh by-ref + by-id reads decide after `FRESH_AFTER_DISPATCH_MS`, as before. No migration.
  Actions: `CREATE_REF_NOT_ECHOED:COMPLETED_BY_ID_READ`, `WAIT:COMPLETION_READ_NOT_PROVEN`.
- **Proven on TEST against the real PMS:** one pass did create 1 / capture 1 / record 1 and sent the confirmation; the owner timed
  about 28 s from payment to the confirmed page.
- **Live:** `production` = `058097a`; **`MV_LIVE_APPROVED_REF` = `058097a`** (owner passkey); the next scheduled runner passed the
  approved-commit gate and is watching. Checkout page: status reads every 8 s for the first 40 s (#323), wording "usually takes
  less than a minute" and a 45 s boat (#324).
- **Guest site live (booking-ui `main`):** compact hero search driving the one real search, "Book Stays" in the menu, Open Graph
  title / description / 1200x630 share image. Still noindex.
- DB test note: `test/db` suites need a local Postgres (`service postgresql start`) and `npm ci`; compare failures against an
  unchanged worktree, several older suites fail on both.

### 2026-12-01 (later) — open to search engines; December promotion

- **Guest site open to search engines** (owner go): page noindex tags and the site-wide `X-Robots-Tag` header removed on booking-ui
  `main`; `sitemap.xml` (home, guide, about pages, contact, 28 property URLs) and `robots.txt` with the sitemap. The manage page and
  the hosts page stay `noindex` (hosts: earlier owner decision; ask before listing it). Home names carry `translate="no"`.
  Checkout pages on `book.` stay `noindex`. **Search Console (done 2026-12-01, owner):** domain property verified by a DNS TXT record at the registrar (keep it);
  sitemap submitted, status Success, 33 pages discovered.
- **December promotion (entered in the PMS from another session, owner's instruction):** open nights 1-19 December at half the
  nightly rate on the homes with availability. Checked from the live quote API: every such home quotes exactly half, the night of
  the 20th is back to the normal rate, the channel comparison and the 15% / 20% direct discount are unchanged. Nothing to undo:
  only those dates were changed.

## 2026-12-01 (later): maraVilla site revamp, SEO pass, and backlog

maravillanayarit.com (Squarespace) now points guests at MiCasaDirect:
- Home page: one Code block in the section "Home 2026" (slug `book-direct-home`); the old banner, old rentals section and "End" section are disabled, not deleted. MiCasaDirect links open in a new tab.
- Site-wide footer script ("maraVilla book-direct helper"): on every rental page it replaces the Tokeet calendar blocks with a "book direct" card (mapped to `/property/<id>` for 30 pages, the MiCasaDirect front page otherwise), replaces hand-typed prices with a "live rates" link, and opens the announcement bar in a new tab. The Casita Adelaide "Entire House" page is skipped until a whole-house listing exists in Hostaway.
- Menu: "Book Direct" link added by the owner; "Properties for Sale" spelling fixed.
- SEO: site description rewritten; own search title and description on 35 unit pages; share image on the home page and banner photos as share images on 43 pages; 18 leftover/duplicate pages hidden from search; 12 test, duplicate or unused pages disabled (all reversible in page settings). Home and building search titles deliberately unchanged.
- Known follow-ups: privacy policy page is disabled and should return with a footer link; older duplicate building pages are still linked from a few unit pages; for-sale page descriptions are thin.

MiCasaDirect: "Book Stays" in the menu opens the search calendar (booking-ui NB1).

Backlog decided today:
- Spanish version of MiCasaDirect: language in the URL (`/en`, `/es`), one text file with both languages, EN/ES toggle, hreflang and sitemap entries; language carried into checkout, e-mail and manage page; Spanish listing text kept on our side. Prices stay in USD. Planned for the week of 2026-12-07.
- Until then: small improvements from guest and family feedback.
- Next on maraVilla: building pages (Casa Phemilia as the template).

## 2026-12-02: brand palette changed to navy and turquoise (PAL1)

Owner decision after team feedback: the green and terracotta are retired. Roles: navy `#12365E` (logo mark, "MiCasa", headings, navigation), bright turquoise `#1EA7DD` ("Direct" in the wordmark, the wave), deeper turquoise `#0A78A6` (buttons, links, selected states, so white text stays readable), pale sky `#E3F3FB` (soft backgrounds). Navy is an accent, not a large surface; the hero photo stays.
- Live on micasadirect.com (booking-ui main and mcd-catalog), the checkout and manage pages (`public/checkout.css` variables `--brand`, `--accent`, `--wave`, `--direct`, with dark-mode values), the share image, and the maraVilla announcement bar (Squarespace Custom CSS).
- Also live since 2026-12-01 evening: checkout asks for the email twice (EM1) and names the confirmation address after payment (EM2).
- Open from the same feedback: "browse by property" grouping and a West/East side filter exist only as a mock-up; which property is on which side is still to be supplied.
## 2026-12-02 — DEP1: 50% deposit, balance 90 days before arrival (LIVE since 2026-12-03)
Owner decision (Joel, 2026-12-02): "under 90 days: 100%; more than 90 days: 50% now and the balance 90 days before". Choices, all as
suggested: balance date exactly 90 days before arrival; failed balance = payment link to the guest, reminder after 3 days, owner alert
after 7 days, nothing cancelled automatically; cancellation policy unchanged and applied to what was actually paid; the guest may always
pay in full. Eligible when arrival is MORE than 90 days away (at exactly 90 the balance would be due the same day, so full payment).
- Stage 1 (PR #330 branch `dep1`): migration 0037 (`pay_plan`, `booking.plan_charge_minor`, guard on the database clock; every
  "money paid at checkout" check compares with the plan's charge; deposit facts in the bcc-v3 envelope). Checkout page offer; the
  Stripe session saves the card (`setup_future_usage=off_session`, `customer_creation=always`). Off until `MV_CHECKOUT_DEPOSIT=on`.
- Stage 2 (same branch): migration 0038 (`booking.balance_payments`, scheduled by trigger when a deposit booking is confirmed;
  claim / settle / mark / link functions). Runner step (`scripts/balance-wiring.mjs`): off-session charge with ONE idempotency key per
  booking (`bal:<intent>:1`, at most 3 attempts), Hostaway offline charge "MiCasaDirect balance mvbal1-<intent>", receipt / failure /
  reminder / owner e-mails. Manage booking: balance line and "Pay the balance" (Stripe Checkout for exactly the balance; the runner
  reads the session). `MV_PIPELINE_BALANCE=off` turns the step off.
- Order to go live: apply 0037 + 0038 (TEST, then LIVE), deploy code, then set `MV_CHECKOUT_DEPOSIT=on`. Code before the migrations
  breaks the recording claim (it calls `booking.plan_charge_minor`).
- Stripe keys to check (owner): the pipeline's restricted LIVE key must allow PaymentIntents write (off-session charge) and Checkout
  Sessions read (payment-link check); the checkout key must allow creating a Checkout Session with a new Customer.
- Known limit: refunds stay manual. The automatic refund check (XC2) reads the deposit's charge only; when a guest who also paid the
  balance cancels, both charges are refunded by hand in Stripe and the balance refund is not read automatically.
- **0037 + 0038 applied to the TEST database** ("maraVilla Booking DEV", 2026-12-02 ~23:30Z, SQL editor, one transaction, owner's yes):
  packet `db/apply/dep1-0037-0038-test.sql` (sha256 00806872...e892), checked in the page before running. Precheck: marker `test` and
  the 13 replaced functions + 2 constraints fingerprinted equal to the schema-36 definitions. Readback: marker test, balance table,
  plan function, `pay_plan` column, both triggers. Note: this database's `booking_migrations.applied` stops at 31 (0032..0036 were
  applied without rows); no rows were added for 0037 / 0038 either.
- **DEP1 proven on TEST (2026-12-02, owner's Stripe TEST payments on the pilot listing, runner dispatched by hand at e7-test):**
  deposit booking confirmed (deposit captured, Hostaway reservation = full total); balance date moved to today in the TEST database,
  then charged once off-session, recorded in Hostaway, receipt sent; a 3DS-always card (4000 0027 6000 3184) refused the balance
  (`AUTHENTICATION_REQUIRED`), failure e-mail sent, then paid through Manage booking -> Pay the balance, picked up by the runner,
  recorded, receipt sent. Fixes found on the way, merged to e7-test: NAME1 (#331, names the reservation step refuses are refused at
  checkout), Manage booking reads the balance through `balance_link_lookup`, thank-you after paying the balance.
  Two TEST bookings stalled on names with a digit (pre-NAME1): authorization holds only, left to lapse.
- **To go LIVE (owner, next session):** (1) Stripe restricted LIVE key used by the pipeline: PaymentIntents write + Checkout Sessions
  read (owner checks in the dashboard); (2) owner's yes to apply 0037 + 0038 on LIVE (same fingerprint-checked packet, marker `live`);
  (3) owner's go: promote `production` to e7-test, move `MV_LIVE_APPROVED_REF`, set `MV_CHECKOUT_DEPOSIT=on` for Production.
- **DEP1 LIVE (2026-12-03, owner GO):** (1) owner confirmed the pipeline key "MiCasaDirect booking" has PaymentIntents write and
  Checkout Sessions write. (2) 0037 + 0038 applied to LIVE ("MiCasaDirect Production") with `db/apply/dep1-0037-0038-live.sql`
  (sha256 3c8536c1...eec3, checked in the page before running): precheck marker `live`, the same two fingerprints as TEST; readback
  marker live, balance table, plan function, 0 deposit intents. `booking_migrations.applied` on LIVE also stops at 31; no rows added.
  (3) `MV_CHECKOUT_DEPOSIT=on` (Config) for Production in Vercel; PR #335 merged e7-test 21bded7 into `production` = a209682;
  `MV_LIVE_APPROVED_REF` = a2096827373c959b4fcee62138b5a52216bce32c (owner passkey). Checked on book.micasadirect.com: a stay
  arriving 2027-04-10 offers "Pay 50% today, balance on January 10, 2027" or pay in full.

## GV1 gift voucher (2026-12-05)
- Owner rules (revised 2026-12-05): USD 50 off, one per email, NEW bookings only (never an existing reservation), any booking from 2026-12-05 with check-in by 2027-12-31, min 2 nights, stacks with every discount, before tax, usable again after a refunded cancellation.
- Stage 1 (sign-up + code email): migration 0039 applied on TEST only (`db/apply/gv1-0039-test.sql` + revision `gv1b-0039-test-revise-book-from.sql`); LIVE packet `gv1-0039-live.sql` (revised rules) ready, NOT applied.
- TEST settings (Preview, e7-test, Config): `MV_GIFT_SIGNUP=enabled`, `MV_GIFT_FROM=hola@mail.micasadirect.com`, `MV_GIFT_REPLY_TO=info@maravillanayarit.com`; key falls back to `MV_HOST_INTEREST_RESEND_KEY`.
- Guest page: booking-ui branch `gift` (also merged into preview branch `mcd-catalog`, which the TEST proxy already allows); not on main.
- Stage 2 (checkout redemption) not started.
- GV2 (checkout redemption) on TEST: migrations 0040 (hold / lock / holder-dead functions) + 0041 (intents.voucher_minor + voucher-aware price_arithmetic / price_tax_policy + price_voucher) applied on TEST via `db/apply/gv2-0040-test.sql`, `gv2-0041-test.sql`; LIVE packets ready, NOT applied. TEST setting `MV_GIFT_REDEEM=enabled` (Preview, e7-test). Checkout page: "Gift voucher code" + Apply on the details step.
- GV2 TEST results (2026-12-05): listing 606998, 2 nights: $298.27 -> $237.77 with the voucher (-$50 + tax on it); refusals VOUCHER_NOT_FOUND / MIN_NIGHTS / STAY_TOO_LATE verified; page re-prices without a refused code. Not yet run: a paid TEST booking with a voucher (needs a test card typed by the owner), the in-use refusal and the release after a refunded cancellation.

### GV2c (2026-12-05): a used gift voucher is non-refundable
- Owner rule: once a voucher is used on a paid booking it stays used, even if that booking is later cancelled or refunded.
- 0040 revised (holder-dead = ended unpaid only; the refund-attestation clause is removed). Voucher email text updated.
- TEST: apply db/apply/gv2c-0040-test-revise-nonrefundable.sql (0040 was already applied there). LIVE: gv2-0040-live.sql already carries the revised 0040.

### GV live (2026-12-05, owner GO)
- LIVE database: 0039, 0040 (revised, non-refundable), 0041 applied.
- Production settings added: MV_GIFT_SIGNUP, MV_GIFT_FROM, MV_GIFT_REPLY_TO, MV_GIFT_REDEEM.
- Promoted e7-test → production (PR #348). booking-ui /gift published (PR #78).
- Checked on live: sign-up issues and emails a code (test sink address); checkout prices the $50 line before tax.

### HCONF1 (2026-12-09): booking confirmation into the Hostaway conversation
- Owner request: Jillian sees the confirmation in the Hostaway inbox and the guest's replies continue that thread (owner-tested by hand: Hostaway e-mail goes out from a per-conversation host.hostaway.info address; replies come back into the conversation).
- Migration 0042: Hostaway receipt table + booking.complete_guest_notification_hostaway + notify_op_fence alternative 'hostaway:<message id>'. Packets db/apply/hconf1-0042-{test,live}.sql.
- Transport forms H10 (GET reservation conversations) and H11 (POST one e-mail message, body only). Executor lib/notify/hostaway-conversation-executor.js; worker accepts it under the same fences.
- Wiring: CONFIRM_VIA_HOSTAWAY = { test: true, live: false }; conversation not found -> Resend as before. Go-live flips live.
- HCONF1 live (owner GO 2026-12-09): 0042 applied on LIVE; CONFIRM_VIA_HOSTAWAY.live = true. Verified on TEST (MV-2NDTLSHU -> Hostaway conversation, receipt recorded, no Resend send).
- 2026-12-09: MV_LIVE_APPROVED_REF moved a2096827 (DEP1, Dec 3) -> d2e87dee (owner click). It had NOT been moved for the GV1/GV2, COPY1 and HCONF1 promotions, so their pipeline parts only became live now.
- GO-LIVE CHECKLIST (pipeline changes): after the e7-test -> production merge, the owner sets repo variable MV_LIVE_APPROVED_REF to the new production merge commit; confirm the next scheduled run's checkout shows it.

## TRACK1 (2026-12-09): split-stay counts — LIVE
- Migration 0043 booking.site_events applied on TEST and LIVE; POST /api/site/event live; booking-ui sends "split_shown" / "split_click" (anonymous: dates, party size, home only).
- Not a pipeline change (approved ref unchanged). Weekly counts: SELECT date_trunc('week', created_at)::date, count(*) FILTER (WHERE event='split_shown'), count(*) FILTER (WHERE event='split_click') FROM booking.site_events GROUP BY 1 ORDER BY 1 DESC;
- One LIVE split_shown row on 2026-12-09 is the post-release check.

## OKFIX (2026-12-11): a paid booking stalled at the payment record — fixed, LIVE
- Cause: Hostaway began sending guest-charge ids as text. The create reply was refused (REPLY_CHARGE_ID_INVALID) and the one confirming read
  3 s later did not list the charge yet, so the recording went outcome_unknown + owner case; the confirmation waited on it.
- Fixes (approved ref b9726fac): text ids accepted for the charge list / create reply only (OKFIX4); quick re-check after an unusable reply;
  the worker's own re-check 15 min later settled by 0044 booking.recording_auto_resolve under the owner-resolution proof; one owner e-mail
  per open case to info@ (0044 owner_alerts). 0044 applied on TEST and LIVE.
- The affected booking was confirmed by the worker's re-check and its confirmation sent into the Hostaway conversation (2026-12-11).
- Note: GitHub "run failed" e-mails go to the GitHub account, not info@; the 0044 owner e-mail is the alert to watch.

## 2026-12-11 — last Tokeet feeds removed; checkout PRICE1 live
- 628376: owner block (office use) now a Hostaway calendar block 2026-12-11 → 2027-07-31; Tokeet feed removed.
- 628391: the Dec 24–31 Tokeet placeholder was a real Airbnb booking from the Tokeet period; entered by hand in Hostaway
  (Hostaway Direct, host note explains; price shown is Hostaway's estimate, the guest paid on Airbnb); Tokeet feed removed.
- No Tokeet feeds remain. Both checked on the public quote/split endpoints (unavailable for those dates).
- PRICE1 (checkout): total + Airbnb saving + WhatsApp/email question line directly under the stay; cancellation policy beside the accept box.

## MAP1/MAP2 — "Where you'll be" map (live 2026-12-11)
- Public listings carry `area` {lat,lng,radiusM}: the home's Hostaway coordinates snapped to a fixed 0.0025° grid (~275 m); only the cell centre is published, radius 225 m covers the whole cell. Missing/outside-bay coordinates → null (no map).
- booking-ui home pages show the section (self-hosted Leaflet, OpenStreetMap tiles), the owner's line per building (AREA_TEXT.byBuilding in consumer/booking-test.html) and "exact address sent after you book". Hacienda 5 de Mayo has no building line yet.
- A wrong circle means the home's location in Hostaway is wrong; fix it there. After editing booking-test.html, run `node tools/seo/prerender-properties.mjs`.

## SPLIT2 — "Book both homes" (live 2026-12-11)
- public/split.html + split.js: prices both stays (two intents), one details form, opens BOTH Stripe payment pages before leaving (the pay step is what claims a home's dates), then sends the guest to home 1's payment. checkout.html offers home 2 (sessionStorage `mv.split.v1`) as soon as home 1 is authorized; "Both homes are booked" when home 2 completes.
- Owner rules: two separate bookings, each with its own price, deposit plan and terms; if the second isn't completed the first stands under its own terms (shown before agreeing). No vouchers on split stays (vouchers are owner-specific; current $50 voucher valid only on the owner's own homes — scope per owner when other hosts join).
- The hold protects against other MiCasaDirect checkouts, not an Airbnb booking landing in the minute between payments; then the guest is offered "Book my second home again".
- Step 2 (with host onboarding): one card entry, both-or-nothing, per-owner payouts.

## ES3 (2026-12-11): Spanish checkout and e-mails — TEST
- PRs #384, #385 (+ ES3c) on e7-test. Migration 0045 (`booking.intent_guests.lang`, default 'en') applied on TEST; LIVE packet `db/apply/es3-0045-live.sql` ready, NOT applied.
- Booking pages: `public/i18n.js` reads `?lang=es|en` (links from the guest site carry it; kept in localStorage `mv.lang`), EN|ES switch, Spanish texts, es-MX dates, US$. USD / pay-in-your-currency note before payment (both languages).
- Details step accepts `lang`; e-mails follow it: confirmation (bcc-v3 es, manage link `?lang=es`), balance (guest e-mails), cancellation/refund notices, gift voucher (sign-up `lang`).
- TEST check: Spanish details step stored lang 'es'; English rows unchanged.
- To go LIVE (with the Spanish site): apply 0045 on LIVE first, then promote e7-test -> production; this touches the pipeline, so the owner updates MV_LIVE_APPROVED_REF afterwards. booking-ui es1 -> main after the proxy (the /es gift page sends `lang`, refused by the old sign-up API).
- 2026-12-11 LIVE: 0045 applied on LIVE (9 existing guest rows, all 'en'); production merge #387 = a66b05c0; booking-ui #88 (Spanish site /es) on main. Owner to set MV_LIVE_APPROVED_REF = a66b05c0f22c2b720e59312648bfbc5f03cd2b49. After that: resubmit sitemap in Google Search Console.

## 2026-12-18: CARE1 property-care requests (CasaSure), TEST only

- `POST /api/care/request` (`lib/care-request.js`), migration `0046_care_request` (applied on TEST, `db/apply/care1-0046-test.sql`;
  LIVE packet `care1-0046-live.sql` not applied). Same shape and settings as the host interest list (HS3): write-only table, rate limits,
  notice and confirmation through the `MV_HOST_INTEREST_*` settings. The notice goes to the owners' inbox; only the LIVE deployment also
  sends it to CasaSure. TEST never e-mails CasaSure.
- Guest-site page: "For Owners" > Property care (booking-ui `mcd-catalog`).
