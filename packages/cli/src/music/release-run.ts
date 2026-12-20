/** `acp music-eval release-run` and `release-guard`: the agent's platform handoff (docs/product-spec.md, release part).
 *
 * Both are gated here, before any process or browser exists:
 *   1. the release package (<releases-dir>/<slug>/metadata/release_manifest.json) names the song and version (acp_binding);
 *   2. the Runtime holds the user's 「授权发行」 for exactly that song, version, slug and manifest bytes, and that version is the song's finalized one
 *      (read-only GET /songs/:id/release-authorizations and GET /songs/:id; the authorization itself is a page button and is never created here);
 *   3. a fresh preflight passes now (publish_cli verify --platform <p>, run again on every call).
 * `release-run` then runs `publish_cli run` once per platform (default: the four platforms, one after another). A runner fills the platform's form, stops BEFORE the final
 * button and leaves the page open (left_open: true; `release-close` closes it later). The result says which button on which platform is the user's.
 * publish_cli repeats the same checks itself (authorization, preflight, open handoffs); this gate only makes the refusal come early and in the agent's words.
 *
 * Exit codes: 0 every requested platform reached its stop point (the user presses the buttons); 2 refused (bad argument, failed preflight, a platform refused);
 * 6 Python could not start; 10 internal; 21 the user's 「授权发行」 is not on record (the user decides on the page); 25 a platform's outcome is unknown (look with release-status). */
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { PlatformError } from '@acp/contract';
import type { MusicApi, SongApi } from '@acp/sdk/music';
import { connectionError } from './views.ts';
import { DEFAULT_RELEASES_DIR, RELEASE_PLATFORMS, type PublishCliRunner, type ReleaseWrapOutcome, defaultPublishCliRunner, mapRun, refusal, type WrapSpec } from './release-wrap.ts';

const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export type ReleaseRunFlags = Record<string, string | boolean>;
/** The two reads of the gate: a typed subset of the SDK client. */
export interface ReleaseRunApi { music: Pick<MusicApi, 'releaseAuthorizations'>; songs: Pick<SongApi, 'get'> }
export interface ReleaseRunDeps { run?: PublishCliRunner; api: ReleaseRunApi; releases_dir?: string; now?: () => Date }

const VERIFY: WrapSpec = { cli: 'verify', target: 'slug', writes: false, timeout_ms: 600_000 };
const RUN: WrapSpec = { cli: 'run', target: 'slug', platform: true, writes: true, timeout_ms: 1_500_000 };
const GUARD: WrapSpec = { cli: 'guard', target: 'slug', platform: true, writes: false, timeout_ms: 300_000 };
const PLATFORM_NAMES: Record<string, string> = { netease: '网易云音乐', douyin: '抖音／汽水音乐', tencent: '腾讯音乐人（QQ音乐）', bilibili: '哔哩哔哩' };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Gate { slug: string; dir: string; song_id: string; version_id: string; manifest_sha256: string; authorization: Record<string, unknown> }
type Gated = { ok: true; gate: Gate } | { ok: false; outcome: ReleaseWrapOutcome };

/** The user's 「授权发行」 for this package: refused with exit 21 (the user decides on the page) when it is missing, stale or not for the finalized version. */
async function authorizationGate(slug: string, releasesDir: string, api: ReleaseRunApi, name: string): Promise<Gated> {
  const dir = join(releasesDir, slug), manifestPath = join(dir, 'metadata', 'release_manifest.json');
  if (!existsSync(manifestPath)) return { ok: false, outcome: refusal(`${name}：没有发行包 ${slug}（${manifestPath}）`, '先用 acp music-eval release-prepare 做发行包，再让用户在歌曲流水线页面点「授权发行」。') };
  let manifest: any;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^﻿/, '')); } catch { return { ok: false, outcome: refusal(`${name}：发行清单不是有效的 JSON（${manifestPath}）`, '重新运行 release-prepare。') }; }
  const binding = manifest?.acp_binding, song = binding?.song_id, version = binding?.version_id;
  if (typeof song !== 'string' || !song || typeof version !== 'string' || !version) return { ok: false, outcome: refusal(`${name}：发行清单没有 acp_binding.song_id / version_id，无法核对用户的「授权发行」`, '用 acp music-eval release-prepare 重新生成这个发行包。') };
  const manifestSha = sha256(readFileSync(manifestPath));
  let list: any[], current: any;
  try {
    list = (await api.music.releaseAuthorizations(song)).authorizations;
    current = await api.songs.get(song);
  } catch (error) {
    if (error instanceof PlatformError && error.httpStatus < 500 && error.httpStatus !== 404) throw error;
    if (error instanceof PlatformError && error.httpStatus === 404) return { ok: false, outcome: refusal(`${name}：Runtime 里没有歌曲 ${song}`, '核对发行清单的 acp_binding；歌曲要在这台 Runtime 里。') };
    throw connectionError(error, `${name}：读取用户的授权记录`);
  }
  const matching = list.filter(row => row?.version_id === version && row?.release_slug === slug && row?.manifest_sha256 === manifestSha && row?.release_run_key === `release:${slug}`);
  const wait = (message: string, fix: string): Gated => ({ ok: false, outcome: { json: { code: 'AUTHORIZATION_REQUIRED', message: `${name}：${message}`, fix, next: { actor: 'user', detail: '请在歌曲流水线页面点「授权发行」（发行包有任何改动都要重新授权）；授权后 Agent 才能提交各平台' } }, exit_code: 21 } });
  if (!matching.length) {
    const stale = list.some(row => row?.release_slug === slug);
    return wait(stale ? `用户的「授权发行」对应的不是现在这个发行包（清单字节 ${manifestSha.slice(0, 12)}… 已变，或版本不同）` : `用户还没有对发行包 ${slug} 点「授权发行」（歌曲 ${song}，版本 ${version}）`,
      stale ? '发行包授权后又改过：重新 release-preflight，再请用户在页面重新点「授权发行」。' : '先 release-prepare 和预检通过，再请用户在歌曲流水线页面点「授权发行」；Agent 不能代点。');
  }
  if (current?.finalized_version_id !== version) return wait('授权的版本已不是这首歌现在的定稿版本', '重新定稿、预检并请用户重新授权。');
  const auth = matching[0]!;
  return { ok: true, gate: { slug, dir, song_id: song, version_id: version, manifest_sha256: manifestSha, authorization: { authorization_id: auth.authorization_id, authorized_at: auth.created_at, version_id: version, release_slug: slug, manifest_sha256: manifestSha } } };
}

/** A fresh preflight for the platform: publish_cli verify, run now. */
async function freshPreflight(slug: string, platform: string, releasesDir: string, run: PublishCliRunner, name: string): Promise<{ ok: true; row: any } | { ok: false; outcome: ReleaseWrapOutcome }> {
  const result = await run(['verify', '--song', slug, '--platform', platform, '--releases-dir', releasesDir, '--json'], { timeout_ms: VERIFY.timeout_ms });
  // verify exits 2 with the full report when the package is not ready: the report is what the agent needs, so it is mapped here and not by mapRun.
  if (result.spawn_error || result.timed_out || (result.status !== 0 && result.status !== 2)) return { ok: false, outcome: mapRun('release-verify', VERIFY, result) };
  let row: any;
  try { row = JSON.parse(result.stdout); } catch { return { ok: false, outcome: mapRun('release-verify', VERIFY, { ...result, stdout: '' }) }; }
  if (row?.error) return { ok: false, outcome: mapRun('release-verify', VERIFY, result) };
  if (row?.release_ready !== true) {
    const findings = (Array.isArray(row?.findings) ? row.findings : []).slice(0, 6).map((item: any) => `${item?.code ?? ''}：${item?.message ?? ''}`.slice(0, 160));
    return { ok: false, outcome: { json: { code: 'PREFLIGHT_FAILED', message: `${name}：${PLATFORM_NAMES[platform] ?? platform} 的发行预检没有通过（release_ready 不是 true）${findings.length ? '：' + findings.join('；') : ''}`,
      fix: '按 findings 修好发行包（release-prepare / release-normalize），再 acp music-eval release-preflight 通过；发行包有改动要请用户重新授权。', preflight: row }, exit_code: 2 } };
  }
  return { ok: true, row };
}

const platformsOf = (flags: ReleaseRunFlags, name: string, guard: boolean): { platforms: string[] } | { outcome: ReleaseWrapOutcome } => {
  const platform = typeof flags.platform === 'string' ? flags.platform : undefined;
  if (guard && platform === undefined) return { outcome: refusal(`${name} 需要 --platform ${RELEASE_PLATFORMS.join('|')}`, `用法见 acp help music-eval release-guard`) };
  if (platform !== undefined && !(RELEASE_PLATFORMS as readonly string[]).includes(platform)) return { outcome: refusal(`${name}：--platform 须为 ${RELEASE_PLATFORMS.join('|')}`, '不给 --platform 就逐个提交四个平台。') };
  return { platforms: platform ? [platform] : [...RELEASE_PLATFORMS] };
};

export async function runReleaseHandoff(sub: 'release-run' | 'release-guard', flags: ReleaseRunFlags, deps: ReleaseRunDeps): Promise<ReleaseWrapOutcome> {
  const name = `acp music-eval ${sub}`, guard = sub === 'release-guard', run = deps.run ?? defaultPublishCliRunner;
  const slug = typeof flags.slug === 'string' ? flags.slug : undefined;
  if (slug === undefined) return refusal(`${name} 需要 --slug <slug>`, `用法见 acp help music-eval ${sub}`);
  if (!SLUG.test(slug)) return refusal(`--slug 只允许字母、数字、下划线和连字符（首字符为字母或数字）：${slug}`, `用法见 acp help music-eval ${sub}`);
  const chosen = platformsOf(flags, name, guard);
  if ('outcome' in chosen) return chosen.outcome;
  const releasesDir = resolve(typeof flags['releases-dir'] === 'string' ? flags['releases-dir'] : deps.releases_dir ?? DEFAULT_RELEASES_DIR);

  const gated = await authorizationGate(slug, releasesDir, deps.api, name);
  if (!gated.ok) return gated.outcome;
  const { gate } = gated;
  const results: Array<Record<string, unknown>> = [];
  let worst = 0;
  // The exit code that tells the most wins: 6 (Python missing) over 25 (unknown outcome) over 10 over 2.
  const PRIORITY = [0, 2, 10, 25, 6], note = (code: number) => { if (PRIORITY.indexOf(code) > PRIORITY.indexOf(worst)) worst = code; };

  for (const platform of chosen.platforms) {
    const label = PLATFORM_NAMES[platform] ?? platform;
    const preflight = await freshPreflight(slug, platform, releasesDir, run, name);
    if (!preflight.ok) {
      const error = preflight.outcome.json as Record<string, unknown>;
      results.push({ platform, state: 'refused', stage: 'preflight', error }); note(preflight.outcome.exit_code);
      // A preflight that could not be run (Python missing, crashed) is not about this platform: stop here instead of repeating it three more times.
      if (preflight.outcome.exit_code === 6 || preflight.outcome.exit_code === 10 || preflight.outcome.exit_code === 25) break;
      continue;
    }
    const outcome = mapRun(sub, guard ? GUARD : RUN, await run([guard ? 'guard' : 'run', '--song', slug, '--platform', platform, '--releases-dir', releasesDir, '--json'], { timeout_ms: (guard ? GUARD : RUN).timeout_ms }));
    if (outcome.exit_code !== 0) {
      const state = outcome.exit_code === 25 ? 'unknown' : 'refused';
      results.push({ platform, state, stage: guard ? 'guard' : 'run', error: outcome.json,
        ...(state === 'unknown' ? { fix: `平台 ${label} 的交接结果未知：先 acp music-eval release-status --slug ${slug} 看有没有未关闭的交接，不要重复 run` } : {}) });
      note(outcome.exit_code);
      if (outcome.exit_code === 6 || outcome.exit_code === 10) break;
      continue;
    }
    const row = outcome.json as any;
    if (guard) { results.push({ platform, state: 'guard_passed', guard: row }); continue; }
    results.push({ platform, state: 'stopped_before_final_button', status: row?.status ?? 'ready_for_user_confirm', left_open: row?.left_open === true,
      user_action: { platform: label, button: row?.user_action?.button ?? '平台页面最后的确认按钮', where: row?.user_action?.where ?? '由你本人点', who: '用户本人（Agent 不点）' },
      handoff_id: row?.handoff?.id ?? null, browser: row?.browser ?? null, run: row });
  }

  const stopped = results.filter(item => item.state === 'stopped_before_final_button');
  const buttons = stopped.map(item => `${(item.user_action as any).platform}：${(item.user_action as any).button}（${(item.user_action as any).where}）${item.left_open ? '' : '；页面没有保持打开，需要时再 release-run'}`);
  const summary = {
    schema: 'acp-release-run-v1', command: name, slug, song_id: gate.song_id, version_id: gate.version_id, authorization: gate.authorization,
    preflight: { fresh: true, platforms: results.filter(item => item.stage !== 'preflight').map(item => item.platform) },
    platforms: results, exit_code: guard ? (worst === 0 ? 0 : worst) : worst,
    ...(guard ? {} : {
      user_action: buttons.length ? `请用户在已打开的页面上自己点最后的按钮：${buttons.join('；')}` : null,
      next: stopped.length
        ? { actor: 'user', detail: `用户点完平台页面的最后按钮后，Agent 运行 acp music-eval release-readback --slug ${slug} --record 读回结果；用户不提交就关闭页面（acp music-eval release-close --slug ${slug} --platform <平台>）并 release-handoff-close 写明原因`, command: `acp music-eval release-readback --slug ${slug} --record` }
        : { actor: 'agent', detail: '没有平台走到最后一步：按各平台 error 的 fix 处理后再运行 release-run（已走到最后一步的平台不要重复 run）', command: null },
    }),
  };
  return { json: summary, exit_code: worst };
}
