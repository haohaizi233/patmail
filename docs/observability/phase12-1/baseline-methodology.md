# PatMail Phase 12.1 Baseline & Labor Savings Methodology

- Only `manual_efficiency_baselines` rows with `review_status = 'approved'` effective at the operation's `first_occurred_at` enter `baselineWorkloadHours`.
- Unconfigured workflows never receive guessed defaults (e.g., 120s/unit).
- `estimatedNetLaborSavedHours` remains `null` (`暂不可计算`) until human intervention time is measured and comparable cost scopes are established.
- Historical approved baselines cannot be silently overwritten (`PATCH /api/v1/baselines/{id}` returns HTTP 400 on numeric mutation of an approved row); changes must create a new draft version or deprecate the old one.
- No default hourly wage or monetary ROI conversion is assumed.
