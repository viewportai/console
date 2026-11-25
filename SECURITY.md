# Security policy

`@viewportai/console` is a local, self-hostable control plane that holds a paired key for each of your daemons,
streams their sessions and answers agent approvals. We treat flaws in pairing, sign-in and roles, the approvals
inbox, webhook verification, receipts and the rendering of agent output as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/console](https://github.com/viewportai/console/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release.

## Scope

In scope: this package (server, web UI, CLI, client) and its use of the daemon wire protocol. The daemon, relay,
HITL and Evals have their own repositories and policies. Out of scope by design: hiding metadata (hub ids, sizes,
timing) from a relay operator.
