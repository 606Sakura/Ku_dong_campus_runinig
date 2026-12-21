# auto-run-checkin

A local-only helper for campus running check-ins. Pure Node.js, no dependencies, no build step.

> **Disclaimer**: For learning and research only. You supply your own account and bear all consequences, including but not limited to violating the platform's terms of service, having runs invalidated, account restrictions, or disciplinary action. The author provides no accounts, no availability guarantee, and accepts no liability. Check whether your school permits tools like this first.

---

## Requirements

| Item | Requirement |
|---|---|
| Node.js | **18+** (uses global `fetch` and `AbortSignal.timeout`) |
| OS | **Windows**: full feature set, including one-click code extraction (reads WeChat process memory)<br>**macOS**: full feature set; one-click extraction first probes the mini-program's on-disk data, then falls back to an elevated lldb memory scan. When WeChat refuses the attach, migrate or paste instead — see [docs/macOS.md](docs/macOS.md) |
| Dependencies | **None** — no `npm install` |

## Quick Start

```bash
git clone <repo-url> auto-run-checkin
cd auto-run-checkin
```

Start it with `node server.js` (or double-click `启动.cmd` on Windows), then open http://127.0.0.1:8787/.

With no platform configured, the server starts in **demo mode**: it spins up an embedded mock platform and shows a yellow banner. You can exercise the full flow — bind, fetch rules, generate a track, submit, schedule — with nothing leaving your machine.

Mock bind code for demo mode:

```powershell
node -e "console.log(Buffer.from(JSON.stringify({t:'11111111-2222-3333-4444-555555555555',d:'dev_aaaaaaaaaaaaaaaa',f:''})).toString('base64'))"
```

## Configuration

Copy `config.example.json` to `config.local.json` and fill in:

| Field | Meaning |
|---|---|
| `baseUrl` | API root of your school's running platform |
| `signSecret` | HMAC secret used to sign submissions (hardcoded in the client) |

`config.local.json` is gitignored and never committed. See `docs/接入新学校.md` (Chinese) for how to obtain both.

Environment variables override the file: `PORT`, `HOST`, `KD_BASE`, `KD_SIGN_SECRET`, `KD_STATE_FILE`, `KD_DEMO_PORT`.

## Tests

```bash
npm test
```

Runs the bind-code, track, scheduling, and end-to-end self-checks plus a secrets scan. All of them use a temporary state file and never touch a real account.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Exits asking for Node 18 | Upgrade Node.js (https://nodejs.org/, LTS) |
| Port 8787 in use | Free the port or change `port` in `config.local.json` |
| "no WeChat process found" | Log in to WeChat desktop and open the mini-program home page |
| Page shows "demo mode" | `baseUrl` is empty — fill `config.local.json` |
| `state.json` corrupted | The server backs it up as `state.json.corrupt-<ts>`; just bind again |

## Known Limitations

- Free runs (FREE) do not count toward the semester's valid-run total.
- Bind-code extraction is Windows-only.
- Device fingerprint `creds.f` is often empty; it does not participate in signing, but whether the platform validates it is unknown.
- The daily cap is counted from local logs only.
- Other schools are untested — only the author's own school has been verified end to end.
