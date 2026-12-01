#!/usr/bin/env node
'use strict';

/**
 * Imports DHIS2 options from a large JSON file ({ "options": [...] }) in chunks.
 * Usage: node import-options.js [--config config.json] [--dry-run]
 */

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  file: 'icd11_options.json',
  chunkSize: 1000,
  concurrency: 1,
  importStrategy: 'CREATE_AND_UPDATE',
  maxRetries: 3,
  requestTimeoutMs: 600000,
  logDir: 'logs',
};

const CONSOLE_ERRORS_PER_CHUNK = 10;

// ---------------------------------------------------------------- setup

function parseArgs(argv) {
  const args = { config: 'config.json', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') args.config = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function loadConfig(configPath) {
  const abs = path.resolve(configPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Config not found: ${abs} (copy config.example.json to config.json and fill it in)`);
  }
  const cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(abs, 'utf8')) };
  for (const key of ['baseUrl', 'username', 'password']) {
    if (!cfg[key]) throw new Error(`Config "${key}" is required`);
  }
  for (const key of ['chunkSize', 'concurrency', 'requestTimeoutMs']) {
    if (!Number.isInteger(cfg[key]) || cfg[key] < 1) throw new Error(`Config "${key}" must be a positive integer`);
  }
  if (!Number.isInteger(cfg.maxRetries) || cfg.maxRetries < 0) throw new Error('Config "maxRetries" must be an integer >= 0');

  // Accept "https://host", "https://host/", or "https://host/api".
  cfg.baseUrl = cfg.baseUrl.replace(/\/+$/, '').replace(/\/api$/, '');
  // Relative paths in the config are relative to the config file.
  const dir = path.dirname(abs);
  cfg.file = path.resolve(dir, cfg.file);
  cfg.logDir = path.resolve(dir, cfg.logDir);
  return cfg;
}

function createLogger(logFile) {
  const stream = fs.createWriteStream(logFile, { flags: 'a' });
  const write = (level, msg, toConsole = true) => {
    const line = `${new Date().toISOString()} [${level}] ${msg}`;
    stream.write(line + '\n');
    if (toConsole) (level === 'INFO' ? console.log : console.error)(line);
  };
  return {
    info: (m) => write('INFO', m),
    warn: (m) => write('WARN', m),
    error: (m) => write('ERROR', m),
    fileOnly: (level, m) => write(level, m, false),
    close: () => new Promise((resolve) => stream.end(resolve)),
  };
}

// ---------------------------------------------------------------- http

class AuthError extends Error {}

async function request(cfg, method, urlPath, body) {
  const res = await fetch(cfg.baseUrl + urlPath, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64'),
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(cfg.requestTimeoutMs),
  });
  if (res.status === 401 || res.status === 403) {
    throw new AuthError(`HTTP ${res.status} on ${method} ${urlPath}: check username/password and the user's authorities`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON (e.g. proxy error page); keep text
  }
  return { status: res.status, json, text };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- pre-flight

async function preflight(cfg, options, log) {
  const info = await request(cfg, 'GET', '/api/system/info');
  if (info.status !== 200 || !info.json) {
    throw new Error(`Could not reach ${cfg.baseUrl}/api/system/info (HTTP ${info.status})`);
  }
  log.info(`Connected to ${cfg.baseUrl} (DHIS2 ${info.json.version || 'unknown version'}) as ${cfg.username}`);

  const optionSetIds = new Set();
  const attributeIds = new Set();
  for (const o of options) {
    if (o.optionSet && o.optionSet.id) optionSetIds.add(o.optionSet.id);
    for (const av of o.attributeValues || []) if (av.attribute && av.attribute.id) attributeIds.add(av.attribute.id);
  }

  const problems = [];
  for (const id of optionSetIds) {
    const r = await request(cfg, 'GET', `/api/optionSets/${id}?fields=id,name`);
    if (r.status === 200) log.info(`Option set ${id} found: "${r.json.name}"`);
    else problems.push(`Option set ${id} not found on the instance (HTTP ${r.status}); create it before importing`);
  }
  for (const id of attributeIds) {
    const r = await request(cfg, 'GET', `/api/attributes/${id}?fields=id,name,optionAttribute`);
    if (r.status !== 200) problems.push(`Attribute ${id} not found on the instance (HTTP ${r.status})`);
    else if (!r.json.optionAttribute) problems.push(`Attribute ${id} ("${r.json.name}") exists but is not assigned to Option (optionAttribute=false)`);
    else log.info(`Attribute ${id} found: "${r.json.name}"`);
  }
  if (problems.length) {
    problems.forEach((p) => log.error(p));
    throw new Error('Pre-flight checks failed; nothing was imported');
  }
  return [...optionSetIds];
}

// ---------------------------------------------------------------- import

/** DHIS2 2.38+ wraps the import report in "response"; older versions return it at top level. */
function extractReport(json) {
  if (!json) return null;
  if (json.response && (json.response.typeReports || json.response.stats)) return json.response;
  if (json.typeReports || json.stats) return json;
  return null;
}

function collectErrors(report, chunkOptions) {
  const errors = [];
  for (const tr of report.typeReports || []) {
    for (const or of tr.objectReports || []) {
      const opt = (or.uid && chunkOptions.find((o) => o.id === or.uid)) || chunkOptions[or.index];
      for (const er of or.errorReports || []) {
        errors.push({ option: opt, uid: or.uid || (opt && opt.id), code: er.errorCode, message: er.message });
      }
    }
  }
  return errors;
}

async function importChunk(cfg, chunk, dryRun, log) {
  const qs = new URLSearchParams({
    importStrategy: cfg.importStrategy,
    importMode: dryRun ? 'VALIDATE' : 'COMMIT',
    atomicMode: 'NONE', // one invalid option must not reject the whole chunk
  });
  const label = `Chunk ${chunk.no}/${chunk.total}`;

  for (let attempt = 1; ; attempt++) {
    let res;
    let retryReason;
    try {
      res = await request(cfg, 'POST', `/api/metadata?${qs}`, { options: chunk.options });
      if (res.status >= 500 || res.status === 429) retryReason = `HTTP ${res.status}`;
    } catch (e) {
      if (e instanceof AuthError) throw e;
      retryReason = e.name === 'TimeoutError' ? `timed out after ${cfg.requestTimeoutMs} ms` : `network error: ${e.message}`;
    }
    if (!retryReason) return res;
    if (attempt > cfg.maxRetries) {
      const detail = res ? ` ${(res.json && res.json.message) || res.text.slice(0, 300)}` : '';
      return { failed: `${retryReason} after ${attempt} attempt(s).${detail}` };
    }
    const wait = 2000 * 2 ** (attempt - 1);
    log.warn(`${label}: ${retryReason}; retrying in ${wait / 1000}s (attempt ${attempt + 1}/${cfg.maxRetries + 1})`);
    await sleep(wait);
  }
}

async function processChunk(cfg, chunk, dryRun, log) {
  const label = `Chunk ${chunk.no}/${chunk.total} (options ${chunk.from}-${chunk.to})`;
  const started = Date.now();
  const res = await importChunk(cfg, chunk, dryRun, log);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const result = { chunk, stats: {}, failedOptions: [], state: 'OK' };

  const report = res.failed ? null : extractReport(res.json);
  if (!report) {
    const reason = res.failed || `HTTP ${res.status}, unexpected response: ${(res.json && res.json.message) || res.text.slice(0, 300)}`;
    log.error(`${label}: FAILED in ${secs}s, ${reason}`);
    return { ...result, state: 'FAILED', failedOptions: chunk.options };
  }

  const stats = report.stats || {};
  result.stats = stats;
  const errors = collectErrors(report, chunk.options);
  const failedIds = new Set(errors.map((e) => e.uid).filter(Boolean));
  result.failedOptions = chunk.options.filter((o) => failedIds.has(o.id));
  if (report.status === 'ERROR' && result.failedOptions.length === 0) {
    // Whole request rejected without per-object detail.
    result.failedOptions = chunk.options;
  }
  if (result.failedOptions.length === chunk.options.length) result.state = 'FAILED';
  else if (result.failedOptions.length > 0) result.state = 'PARTIAL';

  const statLine = `created=${stats.created || 0} updated=${stats.updated || 0} ignored=${stats.ignored || 0}`;
  const line = `${label}: ${result.state} in ${secs}s, status=${report.status}, ${statLine}, failed=${result.failedOptions.length}`;
  (result.state === 'OK' ? log.info : result.state === 'PARTIAL' ? log.warn : log.error)(line);

  if (errors.length === 0 && result.state !== 'OK') {
    log.error(`  ${label}: DHIS2 status ${report.status} with no error details. Response: ${JSON.stringify(res.json).slice(0, 500)}`);
  }
  errors.forEach((e, i) => {
    const msg = `  - ${e.uid || '?'} (${(e.option && e.option.code) || '?'}): ${e.code || ''} ${e.message}`;
    if (i < CONSOLE_ERRORS_PER_CHUNK) log.error(msg);
    else log.fileOnly('ERROR', msg);
  });
  if (errors.length > CONSOLE_ERRORS_PER_CHUNK) {
    log.error(`  ... ${errors.length - CONSOLE_ERRORS_PER_CHUNK} more errors in this chunk (see log file)`);
  }
  return result;
}

// ---------------------------------------------------------------- verify

async function verifyLinks(cfg, optionSetIds, options, log) {
  for (const id of optionSetIds) {
    const r = await request(cfg, 'GET', `/api/optionSets/${id}?fields=id,options[id]`);
    if (r.status !== 200 || !r.json) {
      log.warn(`Could not verify option set ${id} (HTTP ${r.status})`);
      continue;
    }
    const linked = new Set((r.json.options || []).map((o) => o.id));
    const expected = options.filter((o) => o.optionSet && o.optionSet.id === id);
    const missing = expected.filter((o) => !linked.has(o.id));
    const msg = `Verify: option set ${id} has ${linked.size} options; ${expected.length - missing.length}/${expected.length} options from the file are linked to it`;
    (missing.length ? log.warn : log.info)(msg);
    if (missing.length) log.warn(`  first unlinked: ${missing.slice(0, 5).map((o) => `${o.id} (${o.code})`).join(', ')}`);
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node import-options.js [--config config.json] [--dry-run]');
    return 0;
  }
  const cfg = loadConfig(args.config);
  fs.mkdirSync(cfg.logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logFile = path.join(cfg.logDir, `import-${stamp}.log`);
  const log = createLogger(logFile);
  const started = Date.now();

  try {
    log.info(`Log file: ${logFile}`);
    log.info(`Mode: ${args.dryRun ? 'DRY RUN (importMode=VALIDATE, nothing is saved)' : 'COMMIT'}`);

    const data = JSON.parse(fs.readFileSync(cfg.file, 'utf8'));
    const options = Array.isArray(data) ? data : data.options;
    if (!Array.isArray(options) || options.length === 0) throw new Error(`No "options" array in ${cfg.file}`);
    // Import in sortOrder so options are appended to the option set in order.
    options.sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity));
    log.info(`Loaded ${options.length} options from ${cfg.file}`);

    const optionSetIds = await preflight(cfg, options, log);

    const chunks = [];
    const total = Math.ceil(options.length / cfg.chunkSize);
    for (let i = 0; i < options.length; i += cfg.chunkSize) {
      const slice = options.slice(i, i + cfg.chunkSize);
      chunks.push({ no: chunks.length + 1, total, from: i + 1, to: i + slice.length, options: slice });
    }
    log.info(`Importing in ${total} chunks of up to ${cfg.chunkSize} options, ${cfg.concurrency} chunk(s) at a time, strategy=${cfg.importStrategy}`);

    const results = [];
    for (let i = 0; i < chunks.length; i += cfg.concurrency) {
      const batch = chunks.slice(i, i + cfg.concurrency);
      results.push(...(await Promise.all(batch.map((c) => processChunk(cfg, c, args.dryRun, log)))));
      const done = Math.min(i + cfg.concurrency, chunks.length);
      log.info(`Progress: ${done}/${chunks.length} chunks done`);
    }

    // Summary
    const sum = (k) => results.reduce((n, r) => n + (r.stats[k] || 0), 0);
    const count = (s) => results.filter((r) => r.state === s).length;
    const failed = results.flatMap((r) => r.failedOptions);
    const mins = ((Date.now() - started) / 60000).toFixed(1);
    log.info('================ SUMMARY ================');
    log.info(`Chunks: ${count('OK')} OK, ${count('PARTIAL')} partial, ${count('FAILED')} failed (of ${results.length})`);
    log.info(`Options: created=${sum('created')} updated=${sum('updated')} ignored=${sum('ignored')} failed=${failed.length} (of ${options.length})`);
    log.info(`Duration: ${mins} min`);

    if (failed.length) {
      const failedFile = path.join(cfg.logDir, `failed-options-${stamp}.json`);
      fs.writeFileSync(failedFile, JSON.stringify({ options: failed }, null, 2));
      log.warn(`${failed.length} failed options saved to ${failedFile}`);
      log.warn(`To retry them, set "file" in the config to that path and run again`);
    }

    if (!args.dryRun) await verifyLinks(cfg, optionSetIds, options, log);
    return failed.length ? 1 : 0;
  } catch (e) {
    log.error(e.message);
    return 2;
  } finally {
    await log.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(2);
  }
);
