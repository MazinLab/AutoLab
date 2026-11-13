# Project matrix (2026-11-12)

A project page links to a **Matrix**: one row per wafer and device in the
project, with fab step parameters, wafer measurement results, device
measurement results, and analysis results side by side.

- A device row includes its parent wafer's values.
- When a value was recorded more than once, the latest wins.
- Each cell links to the record it came from. The table downloads as CSV.

New endpoint `GET /api/project/{id}/matrix`.
