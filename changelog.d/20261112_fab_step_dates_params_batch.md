# Fab steps: performed date, parameters, and batch entry (2026-11-12)

**When the step was done.** Fab steps have a **Performed At** time,
defaulting to now. "Create another" keeps it, for entering several steps
from the same day. The wafer's fab flow shows this date. Steps recorded
before this change have none and show "logged" with the date they were
entered.

**Parameters.** A fab recipe can list the parameters its steps record
(`time_s`, `power_w`; units go in the name), each with an optional default.
Picking that recipe on the Fab Step form shows one input per parameter.
Other parameters can be added on the step, and by default they are added to
the recipe's list for next time. Parameters show on the fab flow and can be
edited on the step's page.

**Several wafers.** "+ Another wafer processed together" on the Fab Step
form records the same step on each wafer, numbered per wafer.

**Several steps.** "Add several steps" on a wafer's fab flow opens one row
per step (date, recipe, machine, parameters, notes) and saves them together.
A new row starts from the previous row's date.

New endpoint `POST /api/fab_step/batch` creates steps for several wafers in
one transaction. Schema migration `b5e1c8f3a742`.
