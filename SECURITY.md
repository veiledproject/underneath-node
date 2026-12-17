# Security

Report a vulnerability privately, through GitHub's private vulnerability
reporting:
[report a vulnerability](https://github.com/veiledproject/underneath-node/security/advisories/new).
If you cannot use it, open an issue that asks for another channel and
gives no details.

A vulnerability is anything that lets traffic made through this package
leave without Tor other than through the exposure gate, look a name up
on the machine other than in the hosts file or the names the application
gives, pass the gate when it should be refused, or leave behind what the
package promises to remove. A direct connection the gate admits, to an
address the application gives or its hosts file names, is the package
working as documented. Traffic that never goes through the package, such
as through a dispatcher or agent of the application's own, is outside
its promise, as the README says.

A report is answered with a draft advisory, credit for the reporter, and
a CVE where one applies. A vulnerability in Underneath, the Rust library
underneath this package, is reported to
[Underneath](https://github.com/veiledproject/underneath/security/advisories/new).
