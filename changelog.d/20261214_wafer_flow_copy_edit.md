# Wafer fab flow: clone, copy, and edit as a table (2026-12-14)

- Cloning a wafer offers **Copy fab flow from ON4 (76 steps)**, checked by
  default. Every step is copied to the new wafer with its recipe, machine,
  parameters, and notes; performed dates start blank.
- A wafer with no steps offers **Copy steps from another wafer**. This is
  also the retry if the copy during a clone failed.
- **Edit steps** opens the saved flow as a table. Change any step, insert
  rows, move them up or down, or remove them, then save everything at
  once. Removed steps stay visible, struck through, until the save.
- Steps tagged **as copied** still have the recipe, machine, parameters,
  and notes of the step they were copied from, which marks the notes not
  yet revised for the new wafer. The tag shows in the flow list too.
- If someone else changed the wafer's steps in the meantime, the save is
  refused and offers a reload.

New endpoints `POST /api/entities/{id}/fab_flow/copy` and
`PUT /api/entities/{id}/fab_flow`.
