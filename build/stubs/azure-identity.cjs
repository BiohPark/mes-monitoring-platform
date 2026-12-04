'use strict';
// Build-time stand-in for @azure/identity. EMS connects with SQL logins only; Entra ID (Azure AD) logins are out of scope.
// Dropping the real package removes ~20 transitive packages (one of them outside the license allow-list) from the executable.
const unsupported = name => function () { throw new Error(`Azure identity login (${name}) is not supported in this build`); };
module.exports = new Proxy({}, { get: (_, k) => (k === '__esModule' ? false : unsupported(String(k))) });
