/*
 * Trustabl — Azure DevOps pipeline task.
 *
 * Downloads the trustabl release binary (sha256-verified against the release
 * checksums.txt), scans the target, computes the
 * readiness/risk score, gates the build on risk/severity thresholds, publishes
 * JSON + SARIF artifacts, and uploads a markdown run summary.
 *
 * Proprietary — see LICENSE. Not open source.
 */

import tl = require('azure-pipelines-task-lib/task');
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ---- types (subset of the trustabl JSON ScanResult we read) ----
interface Finding { severity?: string; tool_name?: string; confidence?: number; }
interface Readiness { tool_name?: string; weighted_severity?: number; }
interface ScanResult { overall_score?: number; findings?: Finding[]; readiness?: Readiness[]; }

// ---- scoring (mirrors trustabl's own readiness/risk formula) ----
function severityWeight(s: string): number {
  return s === 'critical' ? 1.0 : s === 'high' ? 0.7 : s === 'medium' ? 0.4 : s === 'low' ? 0.15 : 0.05;
}
function sevRank(s: string): number {
  return s === 'critical' ? 4 : s === 'high' ? 3 : s === 'medium' ? 2 : s === 'low' ? 1 : s === 'info' ? 0 : -1;
}
// Per-tool weight removed when the given severities are "resolved".
function removed(findings: Finding[], rm: string[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (const f of findings) {
    if (f.severity && rm.indexOf(f.severity) >= 0) {
      const t = f.tool_name || '?';
      m[t] = (m[t] || 0) + severityWeight(f.severity) * (typeof f.confidence === 'number' ? f.confidence : 0);
    }
  }
  return m;
}
// Re-apply trustabl's own scoring with `rm` severities resolved → projected readiness [0,1].
function projected(readiness: Readiness[], findings: Finding[], rm: string[]): number {
  const r = removed(findings, rm);
  if (!readiness || readiness.length === 0) return 1;
  let min = Infinity;
  for (const e of readiness) {
    let w = (typeof e.weighted_severity === 'number' ? e.weighted_severity : 0) - (r[e.tool_name || '?'] || 0);
    if (w < 0) w = 0;
    let s = 1 - w / 3.0;
    if (s < 0) s = 0;
    if (s < min) min = s;
  }
  return min === Infinity ? 1 : min;
}
const p100 = (x: number): number => Math.floor(x * 100 + 0.5);
const clampScore = (x: number): number => (x < 0 ? 0 : x > 100 ? 100 : x);

// ---- release resolution + checksum verification ----
// The trustabl release used when the `version` input is empty. 'latest' is
// resolved at run time, so pipelines pick up new releases without a new
// extension version. Keep it equal to the `version` defaultValue in task.json.
const DEFAULT_VERSION = 'latest';

// The github.com /releases/latest URL redirects to /releases/tag/<tag> and skips
// prereleases. Returns the tag from the final URL, or '' when it is not a tag URL
// or the tag is not a plain release name.
function tagFromReleaseUrl(url: string): string {
  const m = url.trim().match(/\/releases\/tag\/([^/?#]+)$/);
  return m && /^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(m[1]) ? m[1] : '';
}

// checksums.txt is `<sha256>  <filename>` (sha256sum format). Returns the
// lowercase digest listed for exactly `asset`, or '' when it is not listed.
function expectedSha256(checksums: string, asset: string): string {
  for (const line of checksums.split('\n')) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2].trim() === asset) return m[1].toLowerCase();
  }
  return '';
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---- run a tool, capture stdout + exit code (never throws on nonzero) ----
function capture(tool: string, args: string[], env?: NodeJS.ProcessEnv): { code: number; stdout: string } {
  const res = tl.execSync(tool, args, { silent: true, ignoreReturnCode: true, env } as any);
  return { code: res.code, stdout: res.stdout || '' };
}

// ---- enrich: AI explanations + suggested fixes for findings (best-effort) ----
interface EnrichResult { enrichedJsonFile: string; }
const ENRICHED_JSON = 'enriched.json';

function runEnrich(
  exe: string,
  jsonFile: string,
  llmProvider: string,
  llmKey: string,
  enrichModel: string,
  enrichRules: string[],
): EnrichResult {
  tl.setSecret(llmKey);

  let r = capture(exe, ['llm', 'provider', 'set', llmProvider]);
  if (r.code !== 0) {
    tl.warning('Enrich skipped: failed to set LLM provider.');
    return { enrichedJsonFile: '' };
  }

  r = capture(exe, ['llm', 'key', 'set', llmKey]);
  if (r.code !== 0) {
    tl.warning('Enrich skipped: failed to set LLM key.');
    return { enrichedJsonFile: '' };
  }

  if (enrichModel) {
    const mr = capture(exe, ['llm', 'model', 'set', enrichModel]);
    if (mr.code !== 0) {
      tl.warning(`Enrich: failed to set model "${enrichModel}", using default.`);
    }
  }

  const args = ['enrich', '--input', jsonFile, '--repo', '.', '--output', ENRICHED_JSON];
  for (const rule of enrichRules) args.push('--rule', rule);

  r = capture(exe, args);
  if (r.code !== 0) {
    tl.warning(`Enrich failed (exit ${r.code}).`);
    return { enrichedJsonFile: '' };
  }

  return { enrichedJsonFile: ENRICHED_JSON };
}

async function run(): Promise<void> {
  try {
    // ---- inputs ----
    const target = tl.getInput('target', false) || tl.getVariable('Build.SourcesDirectory') || '.';
    const version = tl.getInput('version', false) || DEFAULT_VERSION;
    const detectors = tl.getInput('detectors', false) || '';
    const strict = tl.getBoolInput('strict', false);
    const rulesRef = tl.getInput('rulesRef', false) || '';
    const rulesRepo = tl.getInput('rulesRepo', false) || '';
    const sarifFile = tl.getInput('sarifFile', false) || 'trustabl.sarif';
    const jsonFile = tl.getInput('jsonFile', false) || 'trustabl.json';
    const rst = parseInt(tl.getInput('riskScoreThreshold', false) || '0', 10) || 0;
    const st = (tl.getInput('severityThreshold', false) || 'none').toLowerCase();
    const publishArtifact = tl.getBoolInput('publishArtifact', false);
    const artifactName = tl.getInput('artifactName', false) || 'trustabl-scan-results';
    const githubToken = tl.getInput('githubToken', false) || process.env['GITHUB_TOKEN'] || '';
    const enrich = tl.getBoolInput('enrich', false);
    const llmProvider = tl.getInput('llmProvider', false) || 'anthropic';
    const llmKey = tl.getInput('llmKey', false) || '';
    const enrichModel = tl.getInput('enrichModel', false) || '';
    const enrichRules = (tl.getInput('enrichRules', false) || '').split(',').map((r) => r.trim()).filter(Boolean);

    if (enrich && !llmKey) {
      tl.setResult(tl.TaskResult.Failed, 'llmKey is required when enrich is true');
      return;
    }

    const authHeader = githubToken ? ['-H', `Authorization: Bearer ${githubToken}`] : [];

    // ---- resolve version ----
    let ver = version;
    if (ver === 'latest') {
      // Follow the github.com redirect rather than call the REST API: the API
      // allows 60 unauthenticated requests an hour per IP, which a busy agent
      // pool exhausts. No token is sent to github.com; it is for the API only.
      const sink = path.join(tl.getVariable('Agent.TempDirectory') || os.tmpdir(), 'trustabl-latest.out');
      const redirect = capture('curl', ['-sSIL', '--max-time', '30', '-o', sink, '-w', '%{url_effective}', 'https://github.com/trustabl/agent-reliability-analyzer/releases/latest']);
      ver = redirect.code === 0 ? tagFromReleaseUrl(redirect.stdout) : '';
      if (!ver) {
        console.log('Could not read the latest trustabl release from github.com; trying the GitHub API.');
        const api = capture('curl', ['-sSL', ...authHeader, 'https://api.github.com/repos/trustabl/agent-reliability-analyzer/releases/latest']);
        try { ver = JSON.parse(api.stdout).tag_name || ''; } catch { ver = ''; }
      }
      if (!ver) {
        tl.setResult(tl.TaskResult.Failed, "Could not resolve the latest trustabl release (tried the github.com redirect and the GitHub API). Set 'version' to an exact tag such as v0.1.18, or set a GitHub token.");
        return;
      }
      console.log(`Resolved latest trustabl release: ${ver}`);
    }
    const vnum = ver.replace(/^v/, '');
    console.log(`trustabl version: ${ver}`);

    // ---- detect OS/arch, install binary ----
    const osName = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const ext = osName === 'windows' ? 'zip' : 'tar.gz';
    const asset = `trustabl_${vnum}_${osName}_${arch}.${ext}`;
    const dest = path.join(tl.getVariable('Agent.TempDirectory') || os.tmpdir(), 'trustabl-bin');
    tl.mkdirP(dest);
    const archivePath = path.join(dest, asset);
    const url = `https://github.com/trustabl/agent-reliability-analyzer/releases/download/${ver}/${asset}`;

    const dl = capture('curl', ['-fSL', '-H', 'Accept: application/octet-stream', ...authHeader, '-o', archivePath, url]);
    if (dl.code !== 0) {
      tl.setResult(tl.TaskResult.Failed, `Failed to download ${asset} from ${url}`);
      return;
    }

    // ---- verify sha256 against the release checksums.txt ----
    // Mandatory. A checksums.txt that cannot be fetched, or that does not list
    // this asset, fails the task just like a mismatch: those are the shapes a
    // substituted release takes, and nothing the scan reports could be trusted.
    const checksumsPath = path.join(dest, 'checksums.txt');
    const checksumsUrl = `https://github.com/trustabl/agent-reliability-analyzer/releases/download/${ver}/checksums.txt`;
    const sums = capture('curl', ['-fsSL', ...authHeader, '-o', checksumsPath, checksumsUrl]);
    if (sums.code !== 0) {
      tl.setResult(tl.TaskResult.Failed, `Could not fetch checksums.txt for ${ver}; refusing to run an unverified trustabl binary.`);
      return;
    }
    const expected = expectedSha256(fs.readFileSync(checksumsPath, 'utf8'), asset);
    if (!expected) {
      tl.setResult(tl.TaskResult.Failed, `${asset} is not listed in checksums.txt for ${ver}; refusing to run an unverified trustabl binary.`);
      return;
    }
    const actual = sha256File(archivePath);
    if (actual !== expected) {
      tl.setResult(tl.TaskResult.Failed, `Checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);
      return;
    }
    console.log(`checksum verified: ${asset}`);

    // bsdtar (Windows 10+) extracts zip; gnu tar extracts tar.gz.
    const untar = capture('tar', ['-xf', archivePath, '-C', dest]);
    if (untar.code !== 0) {
      tl.setResult(tl.TaskResult.Failed, `Failed to extract ${asset}`);
      return;
    }
    const exe = path.join(dest, osName === 'windows' ? 'trustabl.exe' : 'trustabl');

    // ---- scan ----
    const env = { ...process.env };
    if (rulesRepo) env['TRUSTABL_RULES_REPO'] = rulesRepo;

    const baseArgs = ['scan', target];
    if (detectors) baseArgs.push('--detectors', detectors);
    if (strict) baseArgs.push('--strict');
    if (rulesRef) baseArgs.push('--rules-ref', rulesRef);

    // Run 1: SARIF
    const sarif = capture(exe, [...baseArgs, '--format', 'sarif'], env);
    fs.writeFileSync(sarifFile, sarif.stdout);
    const nativeCode = sarif.code;

    // Run 2: JSON (drives metrics + gates)
    const jsonRes = capture(exe, [...baseArgs, '--format', 'json'], env);
    fs.writeFileSync(jsonFile, jsonRes.stdout);
    let data: ScanResult = {};
    try { data = JSON.parse(jsonRes.stdout || '{}'); } catch { data = {}; }

    const findings = data.findings || [];
    const readiness = data.readiness || [];
    const sevs = findings.map((f) => f.severity || '');
    const count = sevs.length;
    const cnt = (s: string) => sevs.filter((x) => x === s).length;
    const sevCrit = cnt('critical'), sevHigh = cnt('high'), sevMed = cnt('medium'), sevLow = cnt('low'), sevInfo = cnt('info');

    const raw = typeof data.overall_score === 'number' ? data.overall_score : 1;
    const score = clampScore(Math.round(raw * 100));
    const risk = 100 - score;

    let maxSev: string;
    if (count === 0) maxSev = 'none';
    else if (sevs.indexOf('critical') >= 0) maxSev = 'critical';
    else if (sevs.indexOf('high') >= 0) maxSev = 'high';
    else if (sevs.indexOf('medium') >= 0) maxSev = 'medium';
    else if (sevs.indexOf('low') >= 0) maxSev = 'low';
    else maxSev = 'info';

    // projection ladder
    const pCrit = p100(projected(readiness, findings, ['critical']));
    const pCh = p100(projected(readiness, findings, ['critical', 'high']));
    const pChm = p100(projected(readiness, findings, ['critical', 'high', 'medium']));
    const pChml = p100(projected(readiness, findings, ['critical', 'high', 'medium', 'low']));
    const pAll = p100(projected(readiness, findings, ['critical', 'high', 'medium', 'low', 'info']));
    const dAll = pAll - score;

    // ---- enrich (best-effort) ----
    let enrichResult: EnrichResult = { enrichedJsonFile: '' };
    if (enrich) {
      enrichResult = runEnrich(exe, jsonFile, llmProvider, llmKey, enrichModel, enrichRules);
    }

    // ---- output variables ----
    tl.setVariable('readinessScore', String(score), false, true);
    tl.setVariable('riskScore', String(risk), false, true);
    tl.setVariable('maxSeverity', maxSev, false, true);
    tl.setVariable('findingsCount', String(count), false, true);
    tl.setVariable('exitCode', String(nativeCode), false, true);
    tl.setVariable('enrichJsonFile', enrichResult.enrichedJsonFile, false, true);

    // ---- console report ----
    const repo = tl.getVariable('Build.Repository.Name') || target;
    console.log('');
    console.log('================ TRUSTABL SCAN REPORT ================');
    console.log(`Repository      : ${repo}`);
    console.log(`Readiness       : ${score} / 100   (projected all-fixed: ${pAll}, +${dAll})`);
    console.log(`Risk            : ${risk} / 100`);
    console.log(`Findings        : ${count}   (critical ${sevCrit}, high ${sevHigh}, medium ${sevMed}, low ${sevLow}, info ${sevInfo})`);
    console.log(`Max severity    : ${maxSev}`);
    console.log(`Native exit     : ${nativeCode}`);
    console.log('-----------------------------------------------------');
    console.log(`Fix critical    : ${score} -> ${pCrit}`);
    console.log(`Fix +high       : ${pCrit} -> ${pCh}`);
    console.log(`Fix +medium     : ${pCh} -> ${pChm}`);
    console.log(`Fix +low        : ${pChm} -> ${pChml}`);
    console.log(`Fix +info       : ${pChml} -> ${pAll}`);
    if (enrichResult.enrichedJsonFile) {
      console.log(`Enriched        : ${enrichResult.enrichedJsonFile}`);
    }
    console.log('=====================================================');
    console.log('');

    // ---- markdown summary (Azure run summary tab) ----
    const md: string[] = [];
    md.push('## Trustabl scan');
    md.push('');
    md.push(`**\`${repo}\` · ${count} findings**`);
    md.push('');
    md.push(`Readiness \`${score}\` → \`${pAll}\` (**+${dAll}**) if all findings resolved`);
    md.push('');
    md.push('| Severity | Count |');
    md.push('|---|---|');
    md.push(`| critical | ${sevCrit} |`);
    md.push(`| high | ${sevHigh} |`);
    md.push(`| medium | ${sevMed} |`);
    md.push(`| low | ${sevLow} |`);
    md.push(`| info | ${sevInfo} |`);
    md.push('');
    md.push('| Metric | Value |');
    md.push('|---|---|');
    md.push(`| Readiness score | \`${score}\` |`);
    md.push(`| Risk score | \`${risk}\` |`);
    md.push(`| Findings | \`${count}\` |`);
    md.push(`| Max severity | \`${maxSev}\` |`);
    md.push(`| Native exit | \`${nativeCode}\` |`);
    md.push('');
    md.push('_Projected score is an estimate from trustabl\'s own formula (listed fixes resolved, nothing new). Not a re-scan._');
    if (enrichResult.enrichedJsonFile) {
      md.push('');
      md.push('### AI enrichment');
      md.push('');
      md.push(`Findings were enriched with AI-generated explanations and suggested fixes — see \`${enrichResult.enrichedJsonFile}\` in the published artifact.`);
    }
    const summaryFile = path.join(tl.getVariable('Agent.TempDirectory') || os.tmpdir(), 'trustabl-summary.md');
    fs.writeFileSync(summaryFile, md.join('\n'));
    tl.uploadSummary(summaryFile);

    // ---- publish artifacts ----
    if (publishArtifact) {
      if (fs.existsSync(jsonFile)) {
        tl.command('artifact.upload', { artifactname: artifactName, containerfolder: artifactName }, path.resolve(jsonFile));
      }
      if (fs.existsSync(sarifFile)) {
        tl.command('artifact.upload', { artifactname: artifactName, containerfolder: artifactName }, path.resolve(sarifFile));
      }
      if (enrichResult.enrichedJsonFile && fs.existsSync(enrichResult.enrichedJsonFile)) {
        tl.command('artifact.upload', { artifactname: artifactName, containerfolder: artifactName }, path.resolve(enrichResult.enrichedJsonFile));
      }
    }

    // ---- gates ----
    let fail = false;
    const reasons: string[] = [];
    if (nativeCode === 2) { fail = true; reasons.push('scanner error (exit 2)'); }
    if (nativeCode === 1) { fail = true; reasons.push('trustabl gated (medium+ or --strict)'); }
    if (rst > 0 && risk >= rst) { fail = true; reasons.push(`risk ${risk} >= threshold ${rst}`); }
    if (st !== 'none' && count > 0 && sevRank(maxSev) >= sevRank(st)) {
      fail = true; reasons.push(`max severity ${maxSev} >= threshold ${st}`);
    }

    if (fail) {
      tl.setResult(tl.TaskResult.Failed, `Failed due to: ${reasons.join('; ')}`);
    } else {
      tl.setResult(tl.TaskResult.Succeeded, 'Successfully passed scanning');
    }
  } catch (err: any) {
    tl.setResult(tl.TaskResult.Failed, `Trustabl task error: ${err && err.message ? err.message : err}`);
  }
}

run();
