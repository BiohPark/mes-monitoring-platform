# 010 Sign-in with the company directory's password: one LDAP bind, written here

- Status: accepted · 2026-12-23 (A1)

## Context
Sites have an Active Directory and want people to use the password they already have. MMP runs under an ordinary account in a closed network, may be the only thing that still works while other systems are down, and its accounts carry MMP's own roles. A wrong password sent to the directory counts toward the account's lockout there — which would lock the person out of Windows, not only out of MMP.

## Decision
- **Only the password is asked of the directory.** Accounts are made in MMP, each `local` or `ldap`, with an MMP role. MMP binds as `DOMAIN\login` with the typed password and closes the connection: no search, no group lookup, no service account, nothing written. The password is not stored or logged.
- **Local accounts stay**, and at least one active administrator must be local (start, admin saves, migration and restore check all count only those). A wall account is always local.
- **TLS always, verified**: `ldaps://`, or `ldap://` with StartTLS before anything else. No setting switches the check off.
- **MMP stops before the directory locks the account**: at most `MMP_LDAP_MAX_FAILURES` attempts within `MMP_LDAP_FAILURE_MINUTES` of the last. The place is taken in the database before the password is sent, so attempts at the same time and restarts share one count; an account's attempts go out one after another, so that a right password clears only what was answered before it. Once a password has been sent it is never sent again by MMP, not to another server either; only failures before that go on to the next server.
- **Directory trouble never stops MMP**: settings that cannot be used close this one way in (`ldap_config_invalid`), collection and local sign-in go on.
- **A directory account's session ends 14 hours after sign-in**, used or not: MMP does not hear that the directory switched somebody off.
- **The client is our own** (`src/server/ldap.js`): two requests (bind, StartTLS) and an unbind, and the reader of their answers.

## Alternatives
- The package `ldapts` (MIT, no native module): complete and maintained. Not taken because the rule above needs to know exactly whether the password has left the machine, with one deadline across servers and every socket closed at a stop; that would have been a layer over the package as large as the few messages themselves. If MMP ever needs a search (groups), this changes.
- Windows sign-in (Kerberos / NTLM): no typing, but needs a service principal name or a domain account, and a native module or IIS in front.
- OpenID Connect / SAML: right where a site has such a service; a closed network often has none.
- Roles from directory groups: needs a search and a service account, and moves "who may administer MMP" out of MMP's audit trail.
- `user@domain` as the name: another person's explicit principal name can be the same text. `DOMAIN\login` names one account.

## Consequences
- Checked with a synthetic directory in the tests, and once against OpenLDAP 2.6 (right and wrong password, `ldaps` and StartTLS, an untrusted certificate). **Not yet against a real Active Directory**: the first site does that with `--check-directory` and one sign-in.
- Whether an account is local or of the directory can be told from the answers (and the time they take): no dummy password calculation hides it. Which names exist in the directory cannot: only accounts made in MMP are ever asked about.
- Somebody who types wrong passwords for another person's name can close that person's MMP sign-in for the window. The alternative is to let them lock the person's Windows account.
- MMP knows an account by its name only. A name that is given to another person in the directory opens the old account in MMP: switch the MMP account off first (operations.md).

## Revisit when
- A site needs roles from groups, or several domains.
- The first real Active Directory answers something the reader refuses (`ldap_answer_invalid`, `ldap_result`).
