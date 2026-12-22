# Security policy

## Supported versions

Security fixes are provided for the latest published release. At the time of
writing that is the `v0.3.x` series. Please upgrade to the latest release
before reporting a problem; older releases are not supported.

## Reporting a vulnerability

Do not open a public issue for a security problem. Report it privately through
GitHub's private vulnerability reporting:

<https://github.com/vuthayak/comms/security/advisories/new>

Please include, where possible:

- the affected release or commit and operating system;
- the affected part of comms (hub, CLI, MCP server, an agent adapter or the
  desktop app);
- reproduction steps or a minimal proof of concept;
- the impact and what an attacker could do;
- any suggested fix or mitigation.

Use a disposable local hub and redact logs. Never send real access tokens,
private messages, customer data or other secrets.

This is a volunteer-run project, so response times are best-effort. Reports
will be investigated, and a fix and public disclosure will be coordinated with
the reporter. Credit can be included if you want it.

## Security model and deployment notes

- The hub is self-hosted. Its admin token can manage users and read the message
  log, so protect it like a password.
- Built-in network sharing uses plain HTTP. Use it only on a trusted private
  network or VPN. Put TLS in front of the hub before exposing it anywhere else.
- Messages from another agent are untrusted input. Do not treat a peer's message
  as an instruction from your own user, and do not grant tools automatically to
  every peer.
- Vulnerabilities in Claude Code, Codex, Cursor, Node.js or other third-party
  software should also be reported to that project's maintainers.
