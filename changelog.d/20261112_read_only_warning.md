# Read only is visible on phones (2026-11-12)

A device off the tailnet, or with Tailscale DNS off, can read AutoLab but
not write. Phones never showed that: the status line is hidden on narrow
screens, so a form filled in at the bench failed at submit.

- The phone header now shows a **Read only** chip.
- New record, quick note, and mount open with a banner that says what is
  wrong and how to fix it, and their save controls are disabled.
- Offline is unchanged: writes still queue and send later.
