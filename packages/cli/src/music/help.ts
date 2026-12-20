import { z } from 'zod';
import { MusicAudienceInput, MusicLibraryTag, MusicLibraryGenre, MusicLibrarySnapshot } from '@acp/contract/music';
import type { GeneralHelpNote } from '../general-help-types.ts';

// Display-only help of the music-library commands (and other music commands that need a derived shape). These schemas never parse or dispatch a request.
const songId = z.string().min(1).max(160).describe('歌曲 song_id，来自 music-library list 的 songs[].song_id');
const entry = MusicLibrarySnapshot.shape.songs.element;

/** Keys are complete CLI command names; schemas describe bodies, not flags. */
export const MUSIC_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  // the CLI body is {song_id, ...fields}: song_id selects the route, the rest is the contract the Runtime parses
  'music-library tag': z.object({ song_id: songId }).and(MusicLibraryTag),
  'music-library audience': z.object({ song_id: songId }).and(MusicAudienceInput),
};
export const MUSIC_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'music-library tag': entry,
  'music-library audience': z.object({ record_id: z.string(), source_kind: z.literal('user_entered'), platform_verified: z.literal(false) }).and(MusicAudienceInput),
  'music-library export': z.object({ path: z.string(), song_count: z.number().int().nonnegative() }),
  'music-library view': z.object({ url: z.string() }),
};

const noBody = { request_kind: 'none' as const };
export const MUSIC_HELP: Record<string, GeneralHelpNote> = {
  'music-library list': { ...noBody, recovery: ['只读，可随时重跑。标注冲突（revision 不符）时重新 list，取最新 revision 后再 tag。'] },
  'music-library view': { ...noBody, response_description: '返回 {url}：本地曲库页面地址（<Runtime>/music-library/view），不请求 Runtime；浏览器页面由用户自己打开。' },
  'music-library validate': {
    ...noBody,
    response_description: '通过时返回 {passed:true, song_count, audio_count, creative_count, genre_count, unclassified_count, all_songs_have_explicit_primary_genre:true, media_validation:[{song_id, title, role, material_id, sha256, seekable:true, downloadable:true}], new_model_calls:0}；有未分桶歌曲，或某个入口的状态不是 206 / ETag 与 sha256 不符 / 头不符，则命令失败（错误信封，退出码非 0），不返回 passed:false。',
    recovery: ['先 music-library list 看 unclassified_count，给未分桶的歌 music-library tag 指定 genre_id 后重跑。', '入口核验失败是 Runtime 的素材问题，不要改标注；换 Runtime 或请用户检查素材后再重跑。'],
  },
  'music-library tag': {
    request_description: 'body 是 {song_id, expected_revision, ...}：song_id 选歌；expected_revision 必须等于该歌当前 revision（music-library list 里的 revision，并发保护）；至少再给一个修改字段：genre_id（已定义的流派桶）、subgenre、tags（至多 20 个）、preference（unset|like|ok|dislike）、rated_version_id、notes。like/ok/dislike 必须同时给 rated_version_id，且等于该歌当前试听版本，无音频的歌不能登记偏好。',
    response_description: '返回更新后的这首歌的曲库条目 {song_id, title, genre_id, subgenre, tags, preference, rated_version_id, has_audio, has_master, revision(+1), …}。',
    recovery: ['revision 冲突时重新 music-library list 取最新 revision，再带上新值重试；同一请求不会重复生效。'],
  },
  'music-library audience': {
    request_description: 'body 是 {song_id, idempotency_key, platform, period, observed_at, source_note, plays?, listeners?, likes?, saves?, source_url?}：period 为 lifetime 或 YYYY-MM；observed_at 是带时区的 ISO 时间且不能在未来；plays/listeners/likes/saves 至少给一个数值（未知写 null，0 表示明确观测到 0）；idempotency_key 相同且内容相同则返回原记录，内容不同则拒绝。这首歌必须已有音频。',
    response_description: '返回 {record_id, idempotency_key, platform, period, observed_at, plays, listeners, likes, saves, source_note, source_url, source_kind:"user_entered", platform_verified:false}：这是用户自填的统计，不是平台核实的数据。',
    recovery: ['结果未知时用同一个 idempotency_key 和同样的内容重跑，不会重复登记；内容变了要换新键。'],
  },
  'music-library genre-add': { response_description: '返回新建的流派桶 {genre_id, label, description}。', recovery: ['genre_id 或 label 已存在时命令被拒绝（冲突）；music-library list 看现有流派桶后换名，或直接用已有的。'] },
  'music-library export': {
    ...noBody,
    response_description: '返回 {path, song_count}：已写出的绝对路径和曲库歌曲数。文件已存在时命令失败，不覆盖；内容与 music-library list 相同。',
    recovery: ['换一个不存在的 --out 路径重跑；已写出的文件不会被修改。'],
  },
  // ---- songs: version packages, imports, observations, the YuE2 license ---------------------------------------------------------------------------------------
  'songs package': {
    ...noBody,
    response_description: '返回 {ok:true, song_id, version_id, output, bytes, sha256, mime_type}：output 是写出的绝对路径，sha256 是整个包的摘要（导入时要用）；Runtime 上不留任何改动。',
    recovery: ['输出文件已存在时命令被拒绝：换 --out，或确认可以覆盖后加 --force。', '只读导出，可随时重跑；要把包带到另一台 Runtime，用 acp materials-v2 register 登记 zip，再 acp songs import。'],
  },
  'songs import': {
    recovery: ['同一个 idempotency_key 重试不会重复导入；结果未知时用同一个 key 重跑。', '导入后版本是历史：先 acp songs revalidate 复核，再看 acp songs import-status 的 can_select / can_finalize；选定和定稿只能由用户在页面做。'],
  },
  'songs revalidate': { ...noBody, recovery: ['只重算完整性和歌词核对，永不调用识别或模型服务，可随时重跑；结果见 revalidation_result.integrity / lyrics。'] },
  'songs observe': {
    ...noBody,
    recovery: ['先向用户说明会调用的服务（r2t2 本机识别，native_audio 调 Gemini），得到同意再加 --confirm-provider。', '同一次观察始终用同一个 --idempotency-key；退出码 24 或 25 时用 acp songs observation <import_id> --idempotency-key <key> 读回，不要换键重提。'],
  },
  'songs observation': { ...noBody, recovery: ['按 observation_id 或提交时的 idempotency_key 二选一；退出码随观察状态：completed 0、failed 2、submitting 24（稍后再读）、submission_unknown 25（只读对账，不重提）。'] },
  'songs acceptance-check': {
    ...noBody,
    response_description: '返回 {schema:"song-human-acceptance-check-v1", ok, problems:[…], song_id, version_id, candidate, audio_role, acceptance_id, reviewer, latest}：ok 为 true 当且仅当 problems 为空；problems 是中文原因（发行报告里的原话）；acceptance_id 是定稿引用的确认，reviewer 是通过时核验过的确认身份；latest 是该候选最新的一条页面确认（acceptance_id、decision、audio_role、created_at、coverage_ratio 试听覆盖率、decision_source 来源页面或对话），不管有没有通过都给，没有确认记录时为 null。',
    recovery: ['ok 为 false 时看 problems：没有确认记录、最新确认不是定稿引用的那条、最新确认是否决、角色或版本不一致，都要用户在歌曲流水线页面重新试听并认可，再在页面确认定稿；确认记录或素材被改动要从备份恢复，不能手补。', '只读，随时可重跑；Runtime 不可达时退出 6，先 acp service maintenance-status，必要时 acp service runtime-start。'],
  },
  'songs release-history': {
    request_description: 'body 是 {version_id, platforms:[{platform, state, observed_at, platform_work_id?, source_url?}], sources:[{path, sha256}], note, user_words}：version_id 是用户已确认定稿的最新版本；platform 是 douyin（汽水）、tencent、netease、bilibili；state 只能是 submitted、under_review、approved、published；observed_at 是平台读回的时间；sources 是发行目录里的读回文件（相对路径）和它们的 sha256；note 写为什么登记，user_words 原样写用户的话。',
    response_description: '返回 {state:"recorded"|"already_recorded", song_id, version_id, event_id, status:"submitted"|"published", observed_at, platforms:[…], sources:[…]}：platforms 是登记后歌曲页面显示的平台状态。',
    recovery: ['版本没有定稿时请用户先在歌曲页面试听并确认定稿；版本不是最新的说明之后又出了新版本，平台上的那一版不能盖住新版本。', '读回文件 SHA 不符就按文件当前内容重算；文件被改过先查清原因。同一份登记可以重跑，不会重复写入。'],
  },
  'songs yue2-license-submit': {
    request_description: 'body 是 {text, url, version, sha256}：text 是官方 YuE2 许可全文，url 是来源网址，version 是许可版本，sha256 是 text 的 UTF-8 SHA-256（Runtime 会重算核对）。',
    recovery: ['提交只是把条款交给 Runtime；用户在歌曲页面读完并确认一次后 YuE2 才允许使用。acp songs yue2-license 看是否已确认。'],
  },
};
