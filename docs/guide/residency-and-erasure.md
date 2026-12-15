# Residency and erasure

Where the data lives, how long it stays and how to delete it.

## Where it lives

All data stays in the region of the server and backup bucket the operator chooses. The operator declares that region before receiving data. Backups are optional; when they are on, they leave the server encrypted.

## How long it stays

| Data | Kept for |
|---|---|
| Web events (individual) | 7 days |
| Web statistics per hour and per day | Until the project is erased |
| API metrics per minute | 35 days |
| API metrics per hour and per day | Until the project is erased |
| Sites, services and keys | Until the project is erased |
| Backups, when on | Until they leave the backup window (7 full backups by default) |

## Delete your data

- **A project:** whoever operates the instance erases it with a command on the server; this version of the portal has no screen for it. Its sites, services, keys and collected data, statistics included, are deleted.
- **Old events:** deleted automatically after the periods above.

## Individual visitors

Visitor events are pseudonymised at collection: the session ID depends on a random key that exists only in the gateway's memory and is replaced at the end of each UTC day. After that day nobody, including the operator, can link stored events to a person. Raw events are deleted after 7 days; only counts remain.

What this means for a visitor's erasure request:

- **By themselves, for the current day:** the button to [refuse](script-tag.md#let-visitors-refuse) also erases that browser's visits of the day (UTC), within about 15 minutes, with script v1.8.0 or newer. It works from the same network and browser, for the visits made since the gateway last restarted, and asks the visitor for nothing.
- **With a value that appears in the data,** such as the address of a profile page: whoever operates the instance erases the visits that contain it, with a command on the server. Send them the value. If other people opened the same page, their visits are erased too.
- **After the day of the visit,** with no such value: nothing stored can be tied to that person any more, and the events themselves leave within 7 days. The counts that stay have no visitor in them.
- **On the day of the visit:** the link exists only as the key in the gateway's memory, which nobody can read. It ends by itself at midnight UTC, and the operator can end it at once by restarting the gateway.
- **Everything a site collected:** erasing the project deletes it all.

## What stays

- The audit log keeps the history of actions; when an account is deleted, its user is replaced by `[erased]`.
- Erased data stays in backups until they rotate out.

Full details in [the privacy document](../privacy.md).
