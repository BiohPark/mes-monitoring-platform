'use strict';
// Collector credentials: a source may only name environment variables with the EMS_SRC_ prefix, so it can never
// reach the platform DB login (EMS_DB_*), the first admin password or anything else in the process environment.
const ENV_NAME = /^EMS_SRC_[A-Z0-9_]{1,64}$/;

const allowedEnv = name => typeof name === 'string' && ENV_NAME.test(name);

// Every "*_env" key anywhere in a config must name an allowed variable.
function envErrors(cfg, where = 'config') {
  const errs = [];
  const walk = (o, p) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (/_env$/.test(k) && !allowedEnv(v)) errs.push(`${where}.${p}${k}: must name a collector variable EMS_SRC_<NAME> (A-Z, 0-9, _)`);
      walk(v, `${p}${k}.`);
    }
  };
  walk(cfg, '');
  return errs;
}

// -> { values } | { reason: 'secret_env_forbidden' | 'secret_env_missing' }. Forbidden names are not even looked up.
function readEnv(env, names) {
  if (names.some(n => !allowedEnv(n))) return { reason: 'secret_env_forbidden' };
  const values = names.map(n => env[n]);
  if (values.some(v => v == null)) return { reason: 'secret_env_missing' };
  return { values };
}

module.exports = { ENV_NAME, allowedEnv, envErrors, readEnv };
