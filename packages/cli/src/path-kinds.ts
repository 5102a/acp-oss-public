/**
 * What every host-path argument of the CLI is (docs/plans/mcp-capability-boundary-plan-20261107.md, section 3 item 2): one central table, keyed by command and flag, so the
 * command specs of the domain groups stay untouched. command-spec.ts copies each entry onto its FlagSpec (only added fields, visible in `acp help` and the catalog), and
 * path-policy.ts enforces the MCP-surface rules from the same entries. A path-like flag that is not in the table fails packages/cli/tests/path-kinds.test.ts.
 *
 *   out_file / out_dir      the command writes there                      MCP: only inside the caller's sandbox
 *   in_file / in_dir        the command reads data from there             MCP: the sandbox, the platform workspace, or ACP_MCP_ALLOWED_ROOTS (trust=data);
 *                                                                         trust=authority: only where the platform itself writes (root), never the sandbox
 *   work_root               a run / job / data folder the command works in MCP: inside the platform workspace (or its declared root)
 *   exe                     an executable the command starts              MCP: refused (the default is used)
 *   forbidden               a host setting no MCP caller may choose       MCP: refused
 *   rel_under_job_root      a path the command resolves under its own job root (never absolute)
 *   not_a_path              matched the path heuristic but is not a path (a title, a slug, an id)
 */
export type PathKind = 'out_file' | 'out_dir' | 'in_file' | 'in_dir' | 'work_root' | 'exe' | 'forbidden' | 'rel_under_job_root' | 'not_a_path';
export const PATH_KINDS: readonly PathKind[] = ['out_file', 'out_dir', 'in_file', 'in_dir', 'work_root', 'exe', 'forbidden', 'rel_under_job_root', 'not_a_path'];

/** data: ordinary content; authority: a record of someone's decision or the platform's own receipt (rights declaration, delegation, agent selection, aspect record, policy, service receipt). */
export type PathTrust = 'data' | 'authority';
/** What the file holds, when the command reads or writes one. */
export type PathContent = 'json' | 'text' | 'media' | 'any';
/** The platform folder an authority input or a work root must be inside, when it is not the general workspace. */
export type PathRoot = 'workspace' | 'releases' | 'service_receipts';

export interface PathMeta {
  path_kind: PathKind;
  trust?: PathTrust;
  content?: PathContent;
  max_bytes?: number;
  root?: PathRoot;
}

// Shared entries of the tables below (read-only, so one object may serve many commands).
const WORK_ROOT: PathMeta = { path_kind: 'work_root' };
/** The platform releases folder: a --releases-dir style root must be the folder the platform itself uses. */
const RELEASES_ROOT: PathMeta = { path_kind: 'work_root', root: 'releases' };
const IN_JSON: PathMeta = { path_kind: 'in_file', trust: 'data', content: 'json' };
const IN_TEXT: PathMeta = { path_kind: 'in_file', trust: 'data', content: 'text' };
const IN_MEDIA: PathMeta = { path_kind: 'in_file', trust: 'data', content: 'media' };
const IN_ANY: PathMeta = { path_kind: 'in_file', trust: 'data', content: 'any' };
const IN_DIR: PathMeta = { path_kind: 'in_dir', trust: 'data' };
/** A record of someone's decision (rights declaration, cover provenance, delegation, agent selection, aspect record, policy, human ruling): only where the platform keeps it. */
const AUTH_JSON: PathMeta = { path_kind: 'in_file', trust: 'authority', content: 'json' };
const SERVICE_RECEIPT: PathMeta = { path_kind: 'in_file', trust: 'authority', content: 'json', root: 'service_receipts' };
const OUT_JSON: PathMeta = { path_kind: 'out_file', content: 'json' };
const OUT_ANY: PathMeta = { path_kind: 'out_file', content: 'any' };
const OUT_DIR: PathMeta = { path_kind: 'out_dir' };
const EXE: PathMeta = { path_kind: 'exe' };
const FORBIDDEN: PathMeta = { path_kind: 'forbidden' };
const REL: PathMeta = { path_kind: 'rel_under_job_root' };
const NOT_A_PATH: PathMeta = { path_kind: 'not_a_path' };
/** production-media / h3 commands: --job-root is the folder every relative path and output is confined to. */
const JOB: Readonly<Record<string, PathMeta>> = { 'job-root': WORK_ROOT };
const JOB_OUT: Readonly<Record<string, PathMeta>> = { 'job-root': WORK_ROOT, out: REL };
const RUN_ROOT: Readonly<Record<string, PathMeta>> = { 'run-root': WORK_ROOT };
const RUN_DIR: Readonly<Record<string, PathMeta>> = { 'run-dir': WORK_ROOT };
const RELEASES: Readonly<Record<string, PathMeta>> = { 'releases-dir': RELEASES_ROOT };
/** --slug names one folder under the releases folder; every music-eval release handler checks it against the slug pattern (letters, digits, _ and -), so it is not a path. */
const RELEASES_SLUG: Readonly<Record<string, PathMeta>> = { 'releases-dir': RELEASES_ROOT, slug: NOT_A_PATH };
/** The two reviewers' agent ids of the song design (A,B): names that appear in file names inside the run folder, never a path of their own. */
const AGENTS: Readonly<Record<string, PathMeta>> = { agents: NOT_A_PATH };
const CREATIVE: Readonly<Record<string, PathMeta>> = { 'run-root': WORK_ROOT, 'creative-dir': WORK_ROOT };

/** command -> flag name (canonical, without --) -> its kind. Every path-like string flag of every command is here, false positives as not_a_path. */
export const FLAG_PATH_KINDS: Readonly<Record<string, Readonly<Record<string, PathMeta>>>> = {
  // ---- the five entries that are identical on the parallel branch (kept first, in this order, so the merge is trivial)
  'service start': { python: { path_kind: 'exe' }, dir: { path_kind: 'forbidden' }, 'receipt-dir': { path_kind: 'forbidden' } },
  'service stop': { receipt: { path_kind: 'in_file', trust: 'authority', content: 'json', root: 'service_receipts' } },
  'media-review rubric': { out: { path_kind: 'out_file', content: 'json' } },
  'media-review get': { out: { path_kind: 'out_file', content: 'json' } },
  'mv plan': { 'run-root': { path_kind: 'work_root' }, 'plan-file': { path_kind: 'in_file', trust: 'data', content: 'json' } },

  // ---- service: a launch receipt is the platform's own proof of which process it started, so it is authority; --dir (the ComfyUI install) is a host setting
  'service inspect': { receipt: SERVICE_RECEIPT, dir: FORBIDDEN },

  // ---- media-review: --out writes the report on the caller's machine
  'media-review run': { out: OUT_JSON },
  'media-review compare': { out: OUT_JSON },

  // ---- files that travel between the caller's machine and the Runtime (HTTP only commands: the path is on the caller's side)
  'materials download': { out: OUT_ANY },
  'materials-v2 upload': { file: { path_kind: 'in_file', trust: 'data', content: 'media', max_bytes: 2 * 1024 ** 3 }, 'upload-id': NOT_A_PATH },
  'uploads append': { file: { path_kind: 'in_file', trust: 'data', content: 'media', max_bytes: 8 * 1024 ** 2 } },
  'songs package': { out: OUT_ANY },
  'music-library export': { out: OUT_JSON },
  // a batch journal is created by submit and updated by resume (read, then rewritten): out_file keeps it inside the caller's own sandbox; get only reads it
  'batch submit': { 'state-file': OUT_JSON },
  'batch resume': { 'state-file': OUT_JSON },
  'batch get': { 'state-file': IN_JSON },

  // ---- asset-forge: the catalog is a data file; the receipt dir keeps the intents and results of a resumable registration (the same dir must be reused), so it is a work root, not an output
  'asset-forge scan': { out: OUT_JSON },
  'asset-forge import': { out: OUT_JSON },
  'asset-forge annotate': { catalog: IN_JSON, out: OUT_JSON },
  'asset-forge select': { catalog: IN_JSON, out: OUT_JSON },
  'asset-forge verify': { catalog: IN_JSON },
  'asset-forge extract': { catalog: IN_JSON, out: OUT_DIR },
  'asset-forge contact': { manifest: IN_JSON, out: OUT_DIR, python: EXE },
  'asset-forge plan': { out: OUT_JSON },
  'asset-forge register': { catalog: IN_JSON, 'receipt-dir': WORK_ROOT, out: OUT_JSON },

  // ---- production-media and h3: --job-root confines the relative paths of the request and --out (a not yet existing relative folder)
  'production-media validate-reference': JOB,
  'production-media prepare-audio': JOB_OUT,
  'production-media validate-audio': JOB,
  'production-media export-package': JOB_OUT,
  'production-media verify-package': JOB,
  'production-media probe': JOB,
  'production-media verify-frames': JOB,
  'production-media motion-preprocess': JOB,
  'production-media motion-finalize-audio': JOB,
  'production-media mv-excerpt-render': JOB_OUT,
  'production-media promo-render': JOB_OUT,
  'production-media frames': JOB,
  'production-media contact': JOB,
  'h3 preflight': JOB,

  // ---- music-eval: --data-dir is the Runtime data folder (a work root: the default is used when it is absent)
  'music-eval doctor': { 'data-dir': WORK_ROOT },
  'music-eval title-check': { 'title-file': IN_TEXT, 'data-dir': WORK_ROOT, out: OUT_JSON, 'run-root': WORK_ROOT },
  'music-eval lyrics-diction': { lyrics: IN_TEXT, style: IN_TEXT },
  // release-prepare: the user's own declarations and the delegation records are authority; the cover is data; db and materials store are host settings
  'music-eval release-prepare': {
    out: OUT_DIR, 'releases-dir': RELEASES_ROOT, slug: NOT_A_PATH, 'finish-run': WORK_ROOT, cover: IN_MEDIA, 'cover-provenance': AUTH_JSON, 'rights-statement': AUTH_JSON,
    'agent-selection': AUTH_JSON, delegation: AUTH_JSON, 'db-path': FORBIDDEN, 'materials-root': FORBIDDEN,
  },
  // --resolve is the user's own ruling on unverified lyric timings; the --slug of the ruling mode is joined under the releases folder without a pattern check (rel_under_job_root keeps it a plain folder name)
  'music-eval lyrics-align': { resolve: AUTH_JSON, 'finish-run': WORK_ROOT, 'releases-dir': RELEASES_ROOT, slug: REL },
  // cover-candidates converts a.*-d.* inside --dir and writes cover-candidates.json beside them, so --dir is a work root; the provenance is the cover's origin record
  'music-eval cover-candidates': { dir: WORK_ROOT, provenance: AUTH_JSON },
  'music-eval revision-init': { 'from-finish': WORK_ROOT, out: OUT_DIR },
  // revision-seal reads the dossier and rewrites it in place with the real sha: out_file keeps both inside the caller's sandbox
  'music-eval revision-seal': { dossier: OUT_JSON },
  'music-eval finalize': { 'from-finish': WORK_ROOT },
  'music-eval dimensions-freeze': { dossier: IN_JSON, out: OUT_JSON, 'init-out': OUT_JSON, 'run-root': WORK_ROOT },
  // the evaluation batch folder of the --run-dir commands
  'music-eval rubric-init': RUN_DIR, 'music-eval qc': RUN_DIR, 'music-eval pack': RUN_DIR, 'music-eval listen': RUN_DIR, 'music-eval reconcile': RUN_DIR,
  'music-eval audit': RUN_DIR, 'music-eval compare': RUN_DIR, 'music-eval report': RUN_DIR, 'music-eval rubric-doc': RUN_DIR, 'music-eval quality-report': RUN_DIR,
  'music-eval human-plan': RUN_DIR, 'music-eval human-record': RUN_DIR, 'music-eval development': RUN_DIR, 'music-eval dimensions-audit': RUN_DIR,
  'music-eval target-audit': RUN_DIR, 'music-eval stem-audit': RUN_DIR, 'music-eval prescreen': RUN_DIR,
  // release folders: --releases-dir must be the platform releases folder
  'music-eval release-status': RELEASES_SLUG, 'music-eval release-verify-kit': RELEASES_SLUG, 'music-eval release-resolve': RELEASES_SLUG, 'music-eval release-normalize': RELEASES_SLUG,
  'music-eval release-evidence': RELEASES_SLUG, 'music-eval release-audit-lyric-timing': RELEASES_SLUG, 'music-eval release-receipt-record': RELEASES_SLUG,
  'music-eval release-publication-record': RELEASES_SLUG, 'music-eval release-agreement-record': RELEASES_SLUG, 'music-eval release-agreement-end': RELEASES_SLUG,
  'music-eval release-handoff-close': RELEASES_SLUG, 'music-eval release-reconcile-evidence': RELEASES, 'music-eval release-qualification-report': RELEASES,
  'music-eval release-guard': RELEASES_SLUG, 'music-eval release-run': RELEASES_SLUG, 'music-eval release-close': RELEASES_SLUG, 'music-eval release-readback': RELEASES_SLUG,
  'music-eval cover-provenance': { 'releases-dir': RELEASES_ROOT, slug: NOT_A_PATH, 'covers-dir': WORK_ROOT, 'runs-dir': WORK_ROOT },

  // ---- music-create: ideas, titles, design documents and notes are data; the policy file is authority (it fixes what a song may be released as)
  'music-create init': {
    'idea-file': IN_TEXT, 'title-file': IN_TEXT, 'design-doc': IN_TEXT, 'design-evidence': IN_DIR, 'runs-dir': WORK_ROOT,
    // a platform report written by title-check --platforms: data (the next command re-checks the title against it)
    'collision-file': IN_JSON, policy: AUTH_JSON,
  },
  'music-create brief-sha': { dossier: IN_JSON, ...CREATIVE },
  'music-create prompt': { ...CREATIVE, ...AGENTS, note: IN_TEXT, templates: IN_DIR },
  'music-create omp': CREATIVE,
  'music-create author': CREATIVE,
  'music-create dossier': CREATIVE,
  'music-create review-status': { ...CREATIVE, ...AGENTS },
  'music-create consensus': { ...CREATIVE, ...AGENTS },
  'music-create freeze': CREATIVE,
  'music-create preflight': CREATIVE,
  'music-create review-check': { ...CREATIVE, file: IN_JSON },
  'music-create revise-init': { 'run-root': WORK_ROOT, 'runs-dir': WORK_ROOT },
  'music-workspace auto': { 'work-dir': WORK_ROOT },

  // ---- mv: every command works inside one run folder; the aspect record is the user's own decision
  'mv doctor': { 'data-dir': WORK_ROOT },
  // --slug of source-lock (and of auto, which hands it on) is joined under the releases folder without a pattern check: rel_under_job_root keeps it a plain folder name; attach checks the pattern itself
  'mv source-lock': { ...RUN_ROOT, 'aspect-record': AUTH_JSON, 'data-dir': WORK_ROOT, slug: REL },
  'mv window': { ...RUN_ROOT, 'data-dir': WORK_ROOT },
  'mv prepare': RUN_ROOT,
  'mv confirm': RUN_ROOT,
  'mv resume': { ...RUN_ROOT, 'data-dir': WORK_ROOT },
  'mv status': { ...RUN_ROOT, 'data-dir': WORK_ROOT },
  // --native-input-file is the body of a media-review reconcile call; its gateway_log is confined by the Runtime to its own data folder
  'mv reconcile': { ...RUN_ROOT, 'identities-file': IN_JSON, 'native-input-file': IN_JSON },
  'mv fetch': RUN_ROOT,
  'mv syncnet': RUN_ROOT,
  'mv review': RUN_ROOT,
  'mv rework': { ...RUN_ROOT, 'prompt-file': IN_TEXT, 'keyframe-file': IN_MEDIA },
  'mv subtitles': { ...RUN_ROOT, style: IN_JSON },
  'mv assemble': RUN_ROOT,
  'mv qc': RUN_ROOT,
  'mv propose': RUN_ROOT,
  'mv confirmation': RUN_ROOT,
  'mv approve': RUN_ROOT,
  'mv attach': { ...RUN_ROOT, 'releases-dir': RELEASES_ROOT, slug: NOT_A_PATH },
  'mv sample': RUN_ROOT,
  'mv final': RUN_ROOT,
  'mv apply-reject': RUN_ROOT,
  'mv clips': RUN_ROOT,
  'mv drafts': RUN_ROOT,
  'mv singer': { file: IN_JSON },
  'mv subtitle-style': { file: IN_JSON },
  'mv auto': { ...RUN_ROOT, 'aspect-record': AUTH_JSON, 'plan-file': IN_JSON, 'releases-dir': RELEASES_ROOT, style: IN_JSON, slug: REL },
};

/** command -> positional name (as in its spec) -> its kind, for the positional arguments that are host paths. */
export const POSITIONAL_PATH_KINDS: Readonly<Record<string, Readonly<Record<string, PathMeta>>>> = {
  // the launch receipt of `service start`, same rules as `service stop --receipt`
  'service inspect': { 'receipt.json': SERVICE_RECEIPT },
};

/**
 * command -> field of its JSON request body -> its kind. A field is a dot path from the body root; `[]` stands for every element of an array
 * (for example `shots[].prompt_file`). Commands without an input_schema list the top-level keys they read.
 */
export const BODY_PATH_FIELDS: Readonly<Record<string, Readonly<Record<string, PathMeta>>>> = {
  // ---- service: the launcher reads the same keys from the body as from the flags (`receipt-dir` with a hyphen, as the handler does)
  'service start': { dir: FORBIDDEN, python: EXE, 'receipt-dir': FORBIDDEN },
  'service inspect': { receipt: SERVICE_RECEIPT, dir: FORBIDDEN },
  'service stop': { receipt: SERVICE_RECEIPT },
  'service configure-syncnet': { data_root: WORK_ROOT },
  'sop profile-register': { data_root: WORK_ROOT },

  // ---- media-review: data_root only has to name the target Runtime's own data folder (it never opens a caller-chosen database); the source folder of an authorization is a database location
  'media-review configure': { data_root: WORK_ROOT, source_data_root: FORBIDDEN },
  'media-review reconcile-lock': { data_root: WORK_ROOT },
  'media-review reconcile-completed-image': { data_root: WORK_ROOT },
  // the gateway log is the evidence that closes an unknown paid call as failed: a platform record, not caller data
  'media-review reconcile-gateway-lost': { data_root: WORK_ROOT, gateway_log: { path_kind: 'in_file', trust: 'authority', content: 'text' } },

  // ---- asset-forge: a dataset is data; metadata_file is resolved inside dataset_root
  'asset-forge scan': { dataset_root: IN_DIR, metadata_file: REL, manual_labels_file: IN_TEXT, review_state_file: IN_JSON },
  'asset-forge import': { 'assets[].path': IN_MEDIA },
  'asset-forge plan': { 'catalogs[]': IN_JSON },

  // ---- resources: the ComfyUI install is a host setting; the receipt folder is where the tool writes its snapshot
  'resources fetch-h3-control': { comfy_root: FORBIDDEN, receipt_dir: OUT_DIR },
  'resources inspect-h3-cloud': { receipt_dir: OUT_DIR },
  'resources inspect-owned-h3-cloud': { receipt_dir: OUT_DIR },
  'h3-motion-sop create': { job_root: WORK_ROOT },

  // ---- production-media: every path of the request is relative to --job-root
  'production-media validate-reference': { 'source.asset.reference': REL, 'source.observations[].reference': REL },
  'production-media prepare-audio': { 'source.path': REL },
  'production-media validate-audio': { 'source.path': REL, 'master.path': REL, 'segments[].path': REL },
  'production-media export-package': {
    'audio_bundle.path': REL, 'segments[].references[].path': REL, 'segments[].prompt.path': REL, 'segments[].snapshots[].path': REL, 'segments[].outputs[].path': REL,
  },
  'production-media probe': { source: REL },
  'production-media verify-frames': { output: REL },
  'production-media frames': { source: REL, output: REL },
  'production-media contact': { source: REL, output: REL },
  'production-media motion-preprocess': { source: REL, audio_source: REL, output: REL },
  'production-media motion-finalize-audio': { source: REL, audio: REL, output: REL },
  // validate-mv is a pure computation on the plan: the prompt path is only recorded, never opened
  'production-media validate-mv': { 'shots[].h3_prompt.path': NOT_A_PATH },
  'production-media mv-excerpt-render': { 'audio.path': REL, 'segments[].source.path': REL, 'subtitles.path': REL, fonts_dir: REL, 'fonts[].file': REL },
  'production-media promo-render': { 'image.path': REL, 'audio.path': REL, 'subtitles.path': REL, fonts_dir: REL, 'fonts[].file': REL },
  'h3 preflight': { contract: REL },

  // ---- ops (SOP operator scripts; they also read secrets, so the secret file is a host setting)
  'ops sop-operator': { data_root: WORK_ROOT, secret_file: FORBIDDEN, input_file: IN_JSON, output_file: OUT_JSON },
  'ops sop-stage': { data_root: WORK_ROOT, evidence_root: OUT_DIR, secret_file: FORBIDDEN, cloud_plan_file: IN_JSON },
  'ops sop-video-plan': { run_file: IN_JSON, data_root: WORK_ROOT, out: OUT_JSON, evidence_root: OUT_DIR, workflow_catalog_file: IN_JSON },

  // ---- distribution: reserved publisher option naming a video file on the Runtime host (nothing reads it yet)
  'distribution start': { 'options.video_file_path': IN_MEDIA },

  // ---- songs and music-eval records: evidence references are relative to the release folder
  'songs release-history': { 'sources[].path': REL },
  'music-eval release-receipt-record': { 'evidence.file.path': REL },
  'music-eval release-publication-record': { 'evidence.path': REL },
  'music-eval release-agreement-record': { 'evidence[].path': REL },
  'music-eval release-agreement-end': { 'evidence.path': REL },
  'music-eval release-reconcile-evidence': { evidence_dir: IN_DIR },
  'music-eval release-qualification-report': { evidence_dir: IN_DIR },
  'music-eval release-preflight': { releases_dir: RELEASES_ROOT, db_path: FORBIDDEN, materials_root: FORBIDDEN },
  'music-eval release-import': { state_path: OUT_JSON, 'songs[].files[].path': IN_MEDIA },
  'music-eval release-finalize': { run_dir: WORK_ROOT, receipt_path: OUT_JSON },
  'music-eval audit': { db_path: FORBIDDEN, materials_root: FORBIDDEN },

  // ---- music-eval tools that work on files
  'music-eval doctor': { 'listening.omp_cli': EXE, 'listening.omp_agent_dir': FORBIDDEN },
  'music-eval finish': { run_dir: WORK_ROOT, review_budget_dir: WORK_ROOT, 'listening.omp_cli': EXE, 'listening.omp_agent_dir': FORBIDDEN },
  'music-eval listen': { omp_cli: EXE, omp_agent_dir: FORBIDDEN },
  'music-eval creative-preflight': { dossier_path: IN_JSON },
  'music-eval dimensions': { dossier_path: IN_JSON },
  'music-eval revision-preflight': { 'parent_plan_bundle.path': IN_ANY, 'parent_audio.path': IN_MEDIA, 'edited_abc.path': IN_TEXT, 'evaluation.run_dir': WORK_ROOT },
  'music-eval song-map': { 'plan_bundle.path': IN_ANY, 'abc.path': IN_TEXT, 'vocal_audio.path': IN_MEDIA },
  'music-eval quality-profile': { config_path: IN_JSON },
  'music-eval prepare': { output_dir: OUT_DIR, 'manifest.tracks[].path': IN_MEDIA, 'manifest.provenance[].path': IN_ANY },
  'music-eval prescreen': { 'plan_bundle.path': IN_ANY, 'abc.path': IN_TEXT, 'vocal_audio.path': IN_MEDIA },
  'music-eval separate-stems': { 'source.path': IN_MEDIA, output_dir: OUT_DIR },
  'music-eval r2t2-cpu': { 'source.path': IN_MEDIA, output_dir: OUT_DIR },
  'music-eval mix-master': {
    'original_audio.path': IN_MEDIA, 'vocal_wav.path': IN_MEDIA, 'instrumental_wav.path': IN_MEDIA, output_dir: OUT_DIR,
    'derive_mp3.mix_receipt.path': IN_JSON, 'derive_mp3.output_dir': OUT_DIR,
  },
  'music-eval production-archive': {
    output_dir: OUT_DIR, verify_archive: IN_DIR, 'mix_receipt.path': IN_JSON, 'final_master.path': IN_MEDIA,
    'versions[].score.path': IN_TEXT, 'versions[].audio.path': IN_MEDIA, 'versions[].plan_bundle.path': IN_ANY, 'versions[].native_bundle.path': IN_ANY,
    'versions[].vocal.path': IN_MEDIA, 'versions[].instrumental.path': IN_MEDIA, 'versions[].revision_evidence.path': IN_ANY, 'versions[].master.path': IN_MEDIA,
  },

  // ---- music-workspace: Runtime routes that also name the CLI-side folders they were built from
  'music-workspace lyrics-resolve': { data_root: WORK_ROOT, releases_dir: RELEASES_ROOT, resolution_path: AUTH_JSON },
  'music-workspace human-record': { data_root: WORK_ROOT, run_dir: WORK_ROOT },
  'music-workspace listen': { data_root: WORK_ROOT, run_dir: WORK_ROOT, 'input.omp_cli': EXE, 'input.omp_agent_dir': FORBIDDEN },
  'music-workspace lyrics-align': { data_root: WORK_ROOT, releases_dir: RELEASES_ROOT, 'args.finishRun': WORK_ROOT },
  'music-workspace creative-omp': { data_root: WORK_ROOT, run_root: WORK_ROOT },
  // the paths of an MV proposal are keys of the CAS map (files[]) or recorded identity: the Runtime reads materials, never a host file
  'music-workspace mv-propose': {
    source_run: WORK_ROOT, 'plan.shots[].h3_prompt.path': NOT_A_PATH, 'request.audio.path': NOT_A_PATH, 'request.segments[].source.path': NOT_A_PATH,
    'request.audio_events[].source.path': NOT_A_PATH, 'request.subtitles.ass.path': NOT_A_PATH, 'request.subtitles.fonts_dir': NOT_A_PATH,
    'request.subtitles.fonts[].file': NOT_A_PATH, 'files[].path': NOT_A_PATH,
  },
  'music-workspace mv-attach': { source_run: WORK_ROOT, expected_releases_dir: RELEASES_ROOT, 'proposal.mv.path': NOT_A_PATH, 'proposal.cover.path': NOT_A_PATH },
  'advanced-creation prepare': { 'plan.shots[].h3_prompt.path': NOT_A_PATH },
};

export const flagPathMeta = (command: string, flag: string): PathMeta | undefined => FLAG_PATH_KINDS[command]?.[flag];
export const positionalPathMeta = (command: string, name: string): PathMeta | undefined => POSITIONAL_PATH_KINDS[command]?.[name];
export const bodyPathFields = (command: string): Readonly<Record<string, PathMeta>> | undefined => BODY_PATH_FIELDS[command];
