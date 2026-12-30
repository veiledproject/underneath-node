# Security

## Report a vulnerability

Report it privately, through GitHub's private vulnerability reporting:
[report a vulnerability](https://github.com/veiledproject/underneath-node/security/advisories/new).
Only you and the maintainers see the report. If you cannot use it, open an
issue that asks for another channel and gives no details.

A report is most useful with the output of `version` from `underneath`, the
platform, a short program that shows the problem, and what was observed. A
trace or a capture can identify you and others: remove the names, addresses,
bridge lines, keys and credentials that the problem does not need.

A report is answered with a draft advisory, credit for the reporter unless you
ask for none, and a CVE where one applies. The advisory is published with the
release that fixes the problem.

## Which versions get fixes

Only the latest release.

## What counts as a vulnerability

| Anything that                                                                                                                                                                                                                                                   | Is it one                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| lets traffic made through this package leave without Tor, other than through the gate                                                                                                                                                                           | yes                                                                                        |
| looks up a name the application connects to on this machine, other than in the hosts file or the names the application gives                                                                                                                                    | yes                                                                                        |
| passes the gate when it should be refused                                                                                                                                                                                                                       | yes                                                                                        |
| leaves behind what the package promises to remove                                                                                                                                                                                                               | yes                                                                                        |
| reaches Tor itself: connections to relays and bridges, to a dnstt bridge's resolver, and to a snowflake bridge's broker, STUN servers and volunteers, and the lookups and requests for bridges [the guide lists](docs/reaching-tor.md#what-the-network-can-see) | no, unless the session's options rule it out, or it carries something of the application's |
| connects directly to an address the application gives, or its hosts file names, where the gate admits it                                                                                                                                                        | no: the package works as documented                                                        |
| never goes through the package, such as a dispatcher or agent of the application's own                                                                                                                                                                          | no, as [the guide](docs/protection.md) says                                                |

What the guide's [Limitations](docs/limitations.md) describe is known, and no
vulnerability.

A vulnerability in Underneath, the Rust library underneath this package, is
reported to
[Underneath](https://github.com/veiledproject/underneath/security/advisories/new).
