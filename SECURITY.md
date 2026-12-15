# Security policy

## Report a vulnerability

Do not report security vulnerabilities in public GitHub issues, pull requests or discussions.

Report them privately in one of these ways:

- Email [security@activeloop.ai](mailto:security@activeloop.ai).
- Use GitHub private vulnerability reporting: open the repository's **Security** tab and click **Report a vulnerability**.

Include as much of this as you can:

- The type of issue (for example command injection, path traversal, credential exposure).
- The affected version of `@deeplake/hivemind`, the harness (Claude Code, Codex, Cursor, Hermes, OpenClaw, pi) and the operating system.
- The paths of the source files that are related to the issue.
- Steps to reproduce, and proof-of-concept code if you have it.
- The impact: what an attacker can do.

You should receive a reply within 72 hours. If you do not, send a follow-up email.

## Supported versions

Fixes are released in the latest published version of `@deeplake/hivemind`. Update to the latest version to get them.

## Verify a release

Each npm release is published from `.github/workflows/release.yaml` with npm provenance. To verify the packages you installed, run:

```bash
npm audit signatures
```

## Third-party dependencies

Report vulnerabilities in a third-party dependency to its maintainers. If the dependency makes Hivemind exploitable, report that to us also.
