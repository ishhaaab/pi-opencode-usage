# pi-opencode-usage

Tracks OpenCode provider (`opencode-go`, `opencode-zen`) token usage in-session with a live status bar, a `/usage` slash command, and cross-session persistence.

## Features

- **Live status bar** — session token count + rolling weekly/monthly progress bars with Unicode block characters
- **`/usage -opencode`** — detailed report widget (Session, Today, 7-day, 30-day, All-time)
- **`/usage -opencode --json`** — export full report to `~/.omp/agent/opencode-usage-report.json`
- **`/usage -opencode --reset`** — clear session counters (keeps daily/all-time aggregates)
- **`/usage -opencode limit <weekly> <monthly>`** — set weekly and monthly token limits
- **Cross-session persistence** — daily aggregates saved to `~/.omp/agent/opencode-usage.json`
- **Resume-safe** — session totals reconstruct from the session branch on startup (handles resume, fork, tree navigation)

## Status bar

Appears in the footer after each OpenCode response:

```
opencode: 12.5K | w:░░░░░ 1% | m:░░░░░ 0% | 3 calls
```

Progress bars use 8-level Unicode block characters (`█▉▊▋▌▍▎▏░`) against configurable weekly/monthly limits.

## Installation

From GitHub:

```bash
omp plugin install github:ishhaaab/pi-opencode-usage
```

Or with `pi`:

```bash
pi install github:ishhaaab/pi-opencode-usage
```

Then restart your session. If already in an interactive session, try `/reload`.

## Usage

| Command | Effect |
|---|---|
| `/usage -opencode` | Show full report widget |
| `/usage -opencode --json` | Export JSON report to file |
| `/usage -opencode --reset` | Reset session counters |
| `/usage -opencode limit 2000000 8000000` | Set weekly=2M, monthly=8M token limits |

## Data

Daily usage aggregates persist to `~/.omp/agent/opencode-usage.json`:

```json
{
  "version": 1,
  "daily": {
    "2026-07-02": {
      "inputTokens": 15000,
      "outputTokens": 8200,
      "calls": 12,
      "costUsd": 0.47
    }
  },
  "settings": {
    "weeklyLimitTokens": 1000000,
    "monthlyLimitTokens": 4000000
  }
}
```

Older entries are automatically trimmed after 1000 days (~3 years). Writes are debounced (2s) and atomic (temp-write + rename).

## Security

Pi/OMP extensions run as local code with your user permissions. Review extension source before installing packages from any third-party source.

## License

MIT
