# The AUM Engine — Product, Positioning & Engineering Transformation Blueprint

**Date:** 2026-11-20  
**Project:** The AUM Engine (`https://www.theaumengine.com`)  
**Repo:** `/Users/kosalprum/Documents/AdvDiamondMining`  
**Owner:** Kosal Prum (25+ years financial services wholesaling, recruiting, and advisor distribution)

---

## 1. Executive Thesis: What We Are Actually Building

Most advisor lead-gen platforms sell **raw software, credits, or shared consumer clicks** and leave the advisor to figure out data enrichment, messaging, and follow-through alone.

Our unfair advantage is **25 years on the street** — knowing how advisors actually grow, how wholesalers build trust and move product, and how recruiters place and ramp teams.

**The AUM Engine should not be a DIY data-mining dashboard.** It should be:
1. **For Advisors (Core Growth Service + 4-Screen Portal):** A managed weekly growth system that delivers verified, niche-fit opportunities, prepared outreach, and meeting briefs — paired with hands-on coaching so advisors actually hold meetings and close AUM.
2. **For Wholesalers & Distribution Firms (Phase 2 Flywheel):** A relationship and distribution engine that helps wholesalers and firms build **new advisor relationships → set meetings → track products discussed → track products sold**, powered by helping advisors grow their practices first.

> **Core Rule of Separation:** Advisor/client prospect data stays strictly private to the advisory firm. Wholesalers and recruiters only see permissioned partner/activity metrics (advisor relationships, meetings set, products discussed, products sold) — never an advisor's underlying client/prospect PII.

---

## 2. How We Compete Against Other Advisor Lead Engines

| Platform | How They Get Leads | Published Pricing | Where They Win | How AUM Engine Beats Them |
|---|---|---|---|---|
| **SmartAsset AMP** | Consumer questionnaire (30+ Qs) via SEO/ads (**expressed interest**) | Custom (no public flat rate) | Warm inbound consumer intent + concierge validation | **Exclusivity & niche prep:** SmartAsset matches up to 3 advisors per consumer; we own micro-niches + meeting prep |
| **FINNY** | Public & licensed data + F-Score + AI outreach & follow-up | `$50/mo` + `20 bps/yr` on attributed AUM (`~$2,600/yr` at `$1M`, `~$10,600/yr` at `$5M`) | Automated outbound + low upfront seat fee | **Flat fee + human execution:** No 20 bps AUM tax; we do the research QA and weekly coaching |
| **WealthFeed** | Money-in-motion public records/social/news + CRM enrichment | `$2,399/yr` (1,200 credits; exclusivity = 8 credits) | Money-in-motion signals + CRM sync | **Zero tool fatigue:** Advisors don't buy credits or run enrichment tools; we deliver finished opportunities |
| **Catchlight** | Enriches advisor's own list + third-party lead partners (Connect) | `$2,500/yr` (small firm, 500 profiles) | Fits inside existing advisor CRM workflows | **Done-for-you weekly rhythm:** Combines dormant list reactivation + CPA/attorney intros + researched prospects |

### The Credibility Distinction (Must Be Explicit Everywhere in the UI)
A name in a database is **not** an interested lead. Every record in The AUM Engine must clearly carry one of four stages:
1. **Researched Prospect** — Matches the advisor's niche, geography, and wealth signal (source + verification date shown).
2. **Verified Contact** — Usable email, phone, or LinkedIn verified by our team/pipeline.
3. **Engaged Prospect** — Replied or expressed interest in a planning conversation.
4. **Confirmed Meeting** — Calendar date/time booked.

---

## 3. Live Audit Findings (Verified on `www.theaumengine.com` — 2026-11-19)

The following issues were directly observed on production (`kprum1@gmail.com`) and verified against the codebase:

### Critical & High-Priority Bugs (Fix Before Onboarding Pilot Advisors)
1. **`0 Action Ready` / Empty `Top 8 To Work Now` despite 27 assigned prospects:**
   - **Observed:** Command Center shows `Total Assigned: 27`, `Action Ready: 0`, and an empty `Top 8 To Work Now` queue. Lead Scoreboard defaults to `Ready (0)` and prompts the advisor: *"No enrichment data yet — run Apollo or import enrichment CSV"*.
   - **Code:** `isReady` in `js/pages.js` (lines 10–14 and 465) and `js/app.js` (line 1018). Meanwhile, opening `#1 Nuria Molina` under `Needs Data (27)` shows `3/4 signals enriched`, `n.molina92@icloud.com`, `high confidence`, and `windfall · crunchbase · contactout`.
   - **Fix:** Reconcile `isReady` with the actual `PROSPECTS` schema, remove Apollo/CSV import prompts from the advisor-facing UI, and never render masked phone numbers (`+1 305-***-****`) inside clickable `tel:` links.

2. **Contradictory KPIs & Demo Data Mixed with Live Data:**
   - **Observed:** Command Center top row shows `Contact Rate: 59%` and `Reply Rate: 50%`, while the row directly below shows `Sent: —`, `Replies: —`, `Meetings: —`, `Contact Rate: —`.
   - **Observed:** `Nurture & Booking` and `Meeting Prep` show 4 stale **April** meetings (`Apr 5`, `Apr 9`, `Apr 11`, `Apr 20`) during November with demo rep names (`Maria Lopes`, `Big Nate`) and mix `Meeting Requested` with `Booked`.
   - **Fix:** Drive all KPIs from one consistent activity source and date range. Separate `Requested`, `Confirmed`, `Completed`, and `Overdue` meetings. Purge or clearly quarantine seeded demo records from live advisor accounts.

3. **Mobile (`390×844`) Layout Is Broken:**
   - **Observed:** `<aside class="sidebar">` disappears at `390px` with **no hamburger menu or bottom navigation**, stranding the user. `Create Outreach` clips past the right edge (`415px > 390px`), and the `1229px`-wide Scoreboard table + header buttons overflow off-screen.
   - **Fix:** Add a responsive mobile drawer / bottom nav below `768px`, stack header action buttons, and switch the Scoreboard table to stacked prospect cards on mobile.

4. **Missing Booking Link Blocker Is Buried:**
   - **Observed:** `⚠️ Booking link not set — advisors cannot send outreach booking emails without this` only appears inside `Settings & ICP` (`js/pages.js` line 1657).
   - **Fix:** Surface setup blockers as a checklist banner at the top of the advisor's **Today** screen before they try to send outreach.

5. **Niche Mapping & Meeting Prep Wording Issues:**
   - **Observed (`js/pages.js` line 1501):** Sidebar tooltip & top stepper list **5 stages**, while the heading says `Stage 1 of 3 — Macro Scan`; Stage 1 says `12 niches` while Settings lists `14`; `Q9` asks about pro athletes inside the general scan.
   - **Observed (`js/pages.js` line 1052):** `Discovery Question #4` inserts raw signal tags verbatim (`"How are you currently thinking about Diamond DA42 owner?"`), and `Likely Planning Gaps` are identical boilerplate across all 4 dossiers.
   - **Fix:** Add an **"I already know my niche"** 5-input fast-track (who, where, min investable assets, planning problems, booking link), unify stage/niche counts, and rewrite generated questions into natural language with planning gaps labeled as *hypotheses to explore*.

6. **Public Landing Page Trust Fixes (`index.html`):**
   - Label the hero dashboard preview as illustrative with fictional identities (currently shows `• Live`, `50% REPLY RATE`, and real seeded names like `Nuria Molina` and `Kirk McDonald`).
   - Update the SmartAsset comparison (`competing with 5+ firms` → SmartAsset markets *up to 3* matched advisors).
   - Define **exclusive** accurately (exclusive to one advisor on our platform for the assignment window).
   - Reconcile the `$297/mo locked for life` founding rate promise with the Terms' 7-day price-change clause, tighten the 30-day meeting guarantee terms, and replace blanket compliance claims with concrete approval/logging/suppression controls.

---

## 4. Target Information Architecture: 4 Advisor Screens + Collapsible Operator Tree

Currently, `<aside class="sidebar" id="sidebar">` (`index.html` lines 518–639) exposes **11+ destinations** across 5 groups (`Command Center`, `Prospect Mine`, `Lead Scoreboard`, `Niche Mapping`, `Outreach Studio`, `Nurture & Booking`, `Meeting Prep`, `Client Intake (ED)`, `Manager Console`, `Settings & ICP`, `Admin Dashboard`, `Security Sentinel`).

### A. What Standard Advisors See (4 Core Screens + Settings)
Every advisor logs in and sees only what answers: **Who should I work on? Why this person, now? What is my next action?**

| Screen | What Belongs There |
|---|---|
| **1. Today** | Setup blocker checklist (e.g. Booking Link), replies needing attention, follow-ups due, Top-8 verified prospects to work now, confirmed upcoming meetings, and weekly coaching commitments |
| **2. Opportunities** | One searchable, filterable list of assigned opportunities with clear stage badges (`Researched` / `Verified` / `Engaged` / `Meeting`), source + verification date, why they fit, and a `View details` drawer |
| **3. Messages** | Outreach drafts awaiting advisor approval, active reply threads, and scheduled follow-ups |
| **4. Meetings** | Requested vs. Confirmed vs. Completed meetings, natural-language prep briefs, and post-meeting outcome logging |
| **Settings** | 5-input Niche/ICP profile, Booking Link, approved outreach channels, and CRM/calendar integrations |

### B. What Moves Into a Collapsible `Operator Tools ▾` Tree (Admin / Operator Only)
Hidden completely from standard advisor accounts, and **collapsed by default** in a clean expandable tree for your Operator account (`role: 'operator'` / `masterAdmin: true`):
- `Operator Tools ▾` (collapsed tree)
  - `Data & Enrichment` → `Prospect Mine`, `Lead Scoreboard (Imports / Apollo)`
  - `Onboarding & Routing` → `Niche Mapping (Deep Assessment)`, `Client Intake (ED)`
  - `Management & Ops` → `Manager Console`, `Admin Dashboard`, `Security Sentinel`

---

## 5. Dual-Track Business & Operating Model (Advisors + Wholesalers/Firms)

### Track 1: The 90-Day 3-Team Advisor Growth Pilot
Focus on **3 advisor teams** first to prove repeatability, outcomes, and unit economics before scaling.

1. **60-Minute Team Kickoff:** Lock each team's 1-page growth plan — ideal client, geography, minimum investable assets, 1 core planning offer (e.g., *Pre-sale tax & liquidity prep* for business owners; *Equity comp & retirement timing* for executives), CRM/compliance rules, and named outreach owner.
2. **Three Opportunity Channels (Per Team):**
   - **Reactivate Existing Pipeline:** 30–50 dormant prospects / past event attendees from the team's own records.
   - **Professional Introductions:** 10 warm referral partner targets (CPAs, attorneys, M&A/business brokers) + joint educational topic.
   - **Researched New Prospects:** **5 newly researched, contact-verified prospects per team per week** (15/week across 3 teams = ~60–75 delivered/month from ~150–240 candidate records examined).
3. **Weekly Operating Rhythm:**
   - **Monday:** AUM Engine delivers prioritized opportunities, draft messages, and follow-up queue; team approves actions.
   - **During Week:** Two protected outreach blocks by the team + meeting brief prep by AUM Engine.
   - **Weekly (30 min):** Private pipeline & coaching call with Kosal (diagnose bottlenecks: low replies → audience/message; replies but no meetings → offer/objection handling; meetings but no next step → discovery).
   - **Monthly:** Shared training + results review.
4. **Pilot Economics & Data Sourcing:**
   - **Target pilot pricing hypothesis:** Separate software-only (`$297/mo`) from managed growth pilot (`~$750/mo` for 3 months, scoped to 5 prospects/week + weekly coaching), tracking your own hours + data spend from week 1.
   - **Data budget:** Test 20 candidates per team (60 total) before any annual contract; target `$230–$600/mo` across Apollo / WealthFeed / PDL + verification + n8n + AI, and verify vendor terms for multi-firm distribution (either firm-owned seats or commercial distribution rights).

### Track 2: Wholesaler & Firm Relationship Engine (Built on Top of Track 1)
Once the 3 advisor teams are running smoothly, package the **Wholesaler / Firm Mode** around the exact street workflow you described:
- **Wholesaler Pipeline Stages:**
  1. `Target Advisor / Firm` (new relationship identified via your network, recruiter placement, or growth-oriented profile)
  2. `Relationship Opened` (warm intro or growth-value outreach — leading with practice growth, not a product pitch)
  3. `Meeting Set` (calendar date confirmed)
  4. `Products Discussed` (specific solutions/strategies reviewed in the meeting, with notes & follow-up tasks)
  5. `Products Sold / Funded` (closed business, ticket size / AUM, and ongoing service cadence)
- **How Track 1 Feeds Track 2:** Wholesalers and recruiters introduce advisors who need practice growth to The AUM Engine. Helping those advisors book client meetings earns trust, creates natural wholesaler meetings, and drives products discussed and products sold — without ever exposing an advisor's client data.

---

## 6. Phased Engineering Execution Plan

| Phase | Scope | Acceptance Criteria |
|---|---|---|
| **Phase 1: Trust & Data Integrity** | Fix `isReady` vs `PROSPECTS` schema (`js/pages.js`, `js/app.js`); stop masking `tel:` links; unify KPI data source; separate demo vs live meetings; update `index.html` landing claims | `0` contradictions between Command Center KPIs, Scoreboard counts, and Detail drawer; no April demo meetings on live accounts |
| **Phase 2: 4-Screen Advisor UX + Operator Tree** | Refactor `index.html` sidebar into **Today / Opportunities / Messages / Meetings / Settings** for advisors, and group all admin/mining/import pages under a collapsed `Operator Tools ▾` tree gated by `operator`/`masterAdmin` | Standard advisor login sees exactly 4 core screens + Settings; operator login sees 4 screens + collapsed tree |
| **Phase 3: Mobile & Onboarding Polish** | Add `<768px` mobile nav drawer/bottom bar; stack buttons & use card layout on Scoreboard; surface Booking Link blocker on **Today**; add 5-input "I already know my niche" fast-track; fix Niche Mapping counts & Meeting Prep phrasing | Full navigation and prospect review work cleanly at `390×844` with zero horizontal clipping |
| **Phase 4: Pilot & Wholesaler Tracking** | Add explicit stage tags (`Researched`, `Verified`, `Engaged`, `Meeting`), weekly coaching commitments card, and (in Operator/Wholesaler mode) `Meetings Set → Products Discussed → Products Sold` tracking | 3 pilot teams run weekly Monday–Friday rhythm in-app; Kosal tracks delivery hours, advisor execution, and wholesaler product pipeline |
