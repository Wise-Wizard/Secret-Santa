# Team Secret Santa

A Secret Santa site for teams. People open a link, tap their name, set a 4-digit PIN and draw their person on the spot. No accounts, no emails.

- Separate groups, each with its own link (`/g/<group>`)
- Instant draw on joining; no one draws themselves, no duplicates, exclusions respected, and the last person is never stuck
- Wishlists with links, photos, and hobbies/interests; Santa is told when their person's list changes
- Reserve a gift (hidden from the person who listed it)
- Anonymous questions to your person, one unread at a time
- Wishlists visible to everyone, or only to each person's Santa
- After the exchange date: Santas can reveal themselves, and the organiser sees who drew whom
- Organiser dashboard at `/admin`: groups, names, details, exclusions, progress, copyable invites and reminders, WhatsApp share, PIN reset, reset draw

Two groups are created on first start: **team** (13 names) and **test-environment** (Person 1–4).

## Deploy on Render

1. Put these files in a GitHub repository (github.com → New repository → "uploading an existing file" → drag the folder's contents in → Commit).
2. On render.com: New → Blueprint → connect that repository → Apply.
3. When asked for `ADMIN_PASSWORD`, choose the organiser password.
4. Wait for the deploy to finish. Your site is at the address Render shows, such as `https://team-secret-santa.onrender.com`.

On Render's free plan the site sleeps after 15 minutes without visitors and takes about a minute to wake up, and the free database expires after 30 days.
