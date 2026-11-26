---
"@trainheroic-unofficial/dto": patch
"@trainheroic-unofficial/js": patch
"@trainheroic-unofficial/core": patch
---

Personal sessions no longer show "1 sets" after `athlete_prescribe_set`. On the athlete's own personal session the planned sets are also written to the session plan (template), which is where the app reads the set count; the result reports `planRowsUpdated`. Coach-scheduled plans are untouched.
