# Support

Dione and Rômulo are responsible for support, through the [public issue tracker](https://github.com/romulospl/stellytics/issues), as RFP section 3.4 allows. The RFP asks for a response within 5 business days and resolution within 10; those two numbers are the slowest row of the table below, and the faster rows apply to the more serious cases.

- Do not post credentials, personal data or vulnerability details in issues. Vulnerabilities go through the private channel and deadlines in [SECURITY.md](../SECURITY.md).
- Resolution means the fix is confirmed, or a reasoned answer concludes the request, and the requester is told; closing an issue without saying so does not count.

## Response targets by severity

| Severity | Example | First response | Resolution or workaround |
|---|---|---|---|
| Critical | Ingestion or the portal is down for every project | 1 business day | 2 business days |
| High | A dashboard or the read API returns wrong data or no data | 2 business days | 5 business days |
| Normal | Integration questions, minor defects | 5 business days | 10 business days |

- **When the clock starts:** when the issue is opened. A business day is Monday to Friday, counted in UTC.
- **First response:** the first comment from a maintainer that engages with the report. Automatic messages do not count.
- **Workaround:** for critical and high issues, a documented workaround that restores the service for the requester meets the resolution target, as long as the issue stays open until the permanent fix is released.
- **Capacity:** the team is two people with no on-call rotation, so the targets count business days only and the numbers are set to what the team can keep. The availability of the platform itself is covered separately in [sla.md](sla.md).

## How severity is assigned

- The maintainer who writes the first response assigns the severity and records it on the issue with a `severity: critical`, `severity: high` or `severity: normal` label.
- The requester can say in the issue why they think the severity is higher. A maintainer then reassesses it in the next reply; when it is unclear, the higher severity applies.
- If the severity changes, the targets of the new severity still count from the day the issue was opened.

## Security vulnerabilities

Security vulnerabilities do not follow this table. They have their own deadlines (acknowledgement, assessment and fix by CVSS severity) in [SECURITY.md](../SECURITY.md) and in section 5 of [sla.md](sla.md). If you find that data is exposed across projects, or that something else in the platform is unsafe, report it privately as described in [SECURITY.md](../SECURITY.md) and not in a public issue.

## How the targets are measured

The maintainers read the timestamps of the issues and publish the results in the monthly report described in section 3 of [sla.md](sla.md): the number of issues per severity, the time to first response and to resolution, and how many met the target.
