---
slug: fintech-banking-ui
name: Fintech, Banking & Loyalty UI
description: Domain-specific UI conventions for banking, e-wallets, loyalty points, tier cards, transaction histories, and high-trust financial workflows.
category: domain
tags: fintech, banking, loyalty, wallet, payments, vietnam
alwaysApply: false
---
# Fintech, Banking & Loyalty UI Skill

Use this skill for digital banking, loyalty programs, payments, wallets, credit/debit cards, and financial dashboards.

## 1. Visual Trust & Brand Restraint
- Financial interfaces must feel **authoritative, calm, and legible** — avoid playful cartoon aesthetics or cluttered rainbow palettes.
- Reserve saturated brand colors (e.g., deep crimson, navy, emerald, gold) for primary hero cards, tier badges, and primary CTAs. Keep surrounding surfaces crisp white/cool neutral (`#F8FAFC`, `#FFFFFF`).
- Surface security & status cues subtly: masked account/card numbers (`•••• 4829`), verified checkmarks, timestamps, and clear transaction IDs.

## 2. Numerical & Currency Precision
- **Always format numbers cleanly** with thousand separators and clear units (`12,450,000 VND`, `24,500 điểm`, `+1,250 pts`).
- Show currency/points unit in a slightly smaller weight/size or muted tone next to the bold headline figure (`28–32px` Bold figure + `14px` Medium unit).
- Include a subtle eye/visibility toggle icon next to balances (`•••••••• VND` state awareness).
- Right-align monetary amounts in tables and transaction rows; color credits in deep green (`#15803D`) with `+` prefix and debits in neutral `#0F172A` or crimson (`#B91C1C`) with `-` prefix.

## 3. Core Financial & Loyalty Patterns
- **Membership / Account Hero Card (`358 × 180–200px` mobile):** Subtle directional gradient in brand tone, tier pill (`Gold` / `Platinum` / `Diamond`), prominent point/cash balance, progress bar toward next tier (`"Còn 1,500 điểm lên hạng Platinum"`), and 1–2 crisp actions.
- **Transaction List Row (`64–72px` tall):** `40×40` circular category icon container left, merchant/action title (`14px` SemiBold) + date/time & channel (`12px #64748B`) center, signed amount + status badge right.
- **Transfer / Redemption Confirmation Screen:** Clear two-card summary (Source → Destination / Reward), itemized breakdown (`Số tiền`, `Phí giao dịch: Miễn phí`, `Tổng cộng`), and a single unmistakable primary confirm CTA at bottom.
- **Approval / Maker-Checker Flows (Back-office):** Explicit status pills (`Draft`, `Pending Approval`, `Approved`, `Rejected`), reviewer metadata, audit trail timeline, and distinct Approve (solid primary/green) vs Reject (outlined red) buttons.
