import { writeFileSync } from 'node:fs';
import { PlatformError, formatMediaInfoLine, SetMaterialAssetsInput, SetLibraryDeletedInput, CreateMaterialPackInput, CreateAssetGenerationInput, AssetAppearanceGuideInput, CandidatePreferenceInput, GenerateAssetCandidatesInput, CreateSingerImageConfirmationInput, SelectAssetImageVersionInput, StyleResolveInput, StyleDraftInput, SaveStyleStackInput, SetStylePresetExampleInput } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { Emit } from '../result-protocol.ts';
import { refineActionOf, startImageRefine } from './refine.ts';

export async function runAssetsCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string, string | boolean>, baseUrl: string,
  readBody: (flags: Record<string, string | boolean>) => Record<string, unknown>, print: Emit) {
    switch(command){
      case 'asset-generation': {
        const id = positional[0];
        if (sub !== 'create' && !id) throw new PlatformError('VALIDATION_FAILED', '缺少资产ID', '先用 material-library catalog 或 asset-generation create 获取ID。', 400);
        if (sub === 'create') print(await api.assets.createAssetGeneration(CreateAssetGenerationInput.parse(readBody(flags))));
        else if(sub==='image-versions')print(await api.assets.getAssetImageVersions(id!));
        else if(sub==='select-image-version')print(await api.assets.selectAssetImageVersion(id!,SelectAssetImageVersionInput.parse(readBody(flags))));
        else if (sub === 'get') print(await api.assets.getAssetGeneration(id!));
        else if (sub === 'guide') print(await api.assets.guideAssetAppearance(id!, AssetAppearanceGuideInput.parse(readBody(flags))));
        else if (sub === 'preference-guide') print(await api.assets.inferAssetPreferences(id!, CandidatePreferenceInput.parse(readBody(flags))));
        else if (sub === 'generate') print(await api.assets.generateAssetCandidates(id!, GenerateAssetCandidatesInput.parse(readBody(flags))));
        else if (sub === 'confirm-image') print(await api.assets.confirmAssetImage(id!, CreateSingerImageConfirmationInput.parse(readBody(flags))));
        else if (sub === 'delete') print(await api.assets.deleteAssetGeneration(id!));
        else if (sub === 'restore') print(await api.assets.restoreAssetGeneration(id!));
        else if (sub === 'voice-auditions') print(await api.assets.listVoiceAuditions(id!));
        else if (sub === 'voice-audition') {
          // The default key is the next audition of this asset: running the same command again while one is on its way is refused (409), never paid twice.
          const key = typeof flags['idempotency-key'] === 'string' ? flags['idempotency-key'] : `voice-audition:${id}:${(await api.assets.listVoiceAuditions(id!)).auditions.length + 1}`;
          print(await api.assets.startVoiceAudition(id!, { idempotency_key: key }));
        }
        else throw new PlatformError('VALIDATION_FAILED', '未知资产生成命令', '使用 create、get、guide、preference-guide、generate、confirm-image、voice-auditions、voice-audition、delete、restore。', 400);
        return;
      }
      case 'style-preset': {
        const text = (name: string) => typeof flags[name] === 'string' ? flags[name] as string : undefined;
        if (sub === 'list') print(await api.assets.listStylePresets({ ...(text('category') ? { category: text('category') as never } : {}), ...(text('dimension') ? { dimension: text('dimension')! } : {}), ...(flags['include-disabled'] === true ? { include_disabled: 'true' as const } : {}), ...(text('source') ? { source: text('source') as never } : {}) }));
        else if (sub === 'get') {
          if (!positional[0]) throw new PlatformError('VALIDATION_FAILED', '缺少预设ID', '先用 acp style-preset list 查看 preset_id。', 400);
          print(await api.assets.getStylePreset(positional[0], flags['revision'] !== undefined ? { revision: Number(flags['revision']) } : {}));
        }
        else if (sub === 'resolve') print(await api.assets.resolveStylePresets(StyleResolveInput.parse(readBody(flags))));
        else if (sub === 'create') {
          // The agent may hand over the definition itself; the CLI is an agent surface, so a preset it creates is tagged `agent` unless the input says it is a saved AI draft.
          const body = readBody(flags), wrapped = body['definition'] === undefined && body['format'] !== undefined ? { definition: body } : body;
          print(await api.assets.createStylePreset({ source: 'agent', ...wrapped, ...(flags['dry-run'] === true ? { validate_only: true } : {}) } as never));
        }
        else if (sub === 'update') {
          if (!positional[0]) throw new PlatformError('VALIDATION_FAILED', '缺少预设ID', '先用 acp style-preset list --source manual 查看自己的预设。', 400);
          const body = readBody(flags), wrapped = body['definition'] === undefined && body['format'] !== undefined ? { definition: body } : body;
          print(await api.assets.updateStylePreset(positional[0], { ...(flags['base-revision'] !== undefined ? { base_revision: Number(flags['base-revision']) } : {}), ...wrapped, ...(flags['dry-run'] === true ? { validate_only: true } : {}) } as never));
        }
        else if (sub === 'copy') {
          if (!positional[0]) throw new PlatformError('VALIDATION_FAILED', '缺少预设ID', '先用 acp style-preset list 查看 preset_id。', 400);
          print(await api.assets.copyStylePreset(positional[0], { ...(text('name') ? { name: text('name')! } : {}), ...(text('idempotency-key') ? { idempotency_key: text('idempotency-key')! } : {}) }));
        }
        else if (['disable', 'enable', 'archive', 'restore', 'history'].includes(sub ?? '')) {
          if (!positional[0]) throw new PlatformError('VALIDATION_FAILED', '缺少预设ID', '先用 acp style-preset list --include-disabled 查看 preset_id。', 400);
          const id = positional[0];
          if (sub === 'disable') print(await api.assets.disableStylePreset(id));
          else if (sub === 'enable') print(await api.assets.enableStylePreset(id));
          else if (sub === 'archive') print(await api.assets.archiveStylePreset(id));
          else if (sub === 'restore') print(await api.assets.restoreStylePreset(id));
          else print(await api.assets.listStylePresetHistory(id));
        }
        else if (sub === 'draft') print(await api.assets.draftStylePresets(StyleDraftInput.parse(readBody(flags))));
        else if (sub === 'stack-list') print(await api.assets.listStyleStacks(text('category') ? { category: text('category') as never } : {}));
        else if (sub === 'stack-save') print(await api.assets.saveStyleStack(SaveStyleStackInput.parse(readBody(flags))));
        else if (sub === 'examples') print(await api.assets.listStylePresetExamples({ ...(text('category') ? { category: text('category') as never } : {}), ...(text('preset') ? { preset_id: text('preset')! } : {}) }));
        else if (sub === 'set-example') {
          if (!positional[0]) throw new PlatformError('VALIDATION_FAILED', '缺少预设ID', '先用 acp style-preset list 查看 preset_id。', 400);
          print(await api.assets.setStylePresetExample(positional[0], SetStylePresetExampleInput.parse(readBody(flags))));
        }
        else if (sub === 'stack-delete') {
          if (!positional[0]) throw new PlatformError('VALIDATION_FAILED', '缺少组合ID', '先用 acp style-preset stack-list 查看 stack_id。', 400);
          print(await api.assets.deleteStyleStack(positional[0]));
        }
        else throw new PlatformError('VALIDATION_FAILED', '未知风格预设命令', '使用 list、get、resolve、create、update、copy、disable、enable、archive、restore、history、draft、stack-list、stack-save、stack-delete、examples、set-example。', 400);
        return;
      }
      case 'material-library': {
        const input = flags['input-file'] ? readBody(flags) : {};
        if (sub === 'catalog') print(await api.assets.listAssetCatalog(input));
        else if (sub === 'list') print(await api.assets.listMaterialLibrary(input));
        else if (sub === 'packs') print(await api.assets.listMaterialPacks(input));
        else if (sub === 'gallery') print(await api.assets.materialGallery(input));
        else if (sub === 'select-assets') print(await api.assets.setMaterialAssets(SetMaterialAssetsInput.parse(input)));
        else if (sub === 'create-pack') print(await api.assets.createMaterialPack(CreateMaterialPackInput.parse(input)));
        else if (sub === 'trash') print(await api.assets.setLibraryDeleted(SetLibraryDeletedInput.parse(input)));
        else throw new PlatformError('VALIDATION_FAILED', '未知素材库命令', '使用 catalog、list、packs、gallery、select-assets、create-pack 或 trash。', 400);
        return;
      }
      case "asset-forge": {
        const { runAssetForgeCLI } = await import('../asset-forge.ts');
        if (positional.length) throw new PlatformError('VALIDATION_FAILED', 'asset-forge 不接受位置参数', '使用 --input-file、--catalog 和输出路径。', 422);
        const result = await runAssetForgeCLI(sub, ["verify", "contact"].includes(sub ?? "") ? {} : readBody(flags), flags, api, baseUrl);
        print(result, (result as { status?: string }).status === "insufficient_compatible_combinations" ? { exitCode: 2 } : {});
        return;
      }
      case "materials": {
        if (sub === "get") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "materials get requires a material_id", "Usage: acp materials get <material_id>", 400);
          print(await api.getMaterial(id));
          return;
        }
        if (sub === "download") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "materials download requires a material_id", "Usage: acp materials download <material_id> --out <file>", 400);
          const { kind, bytes } = await api.downloadMaterial(id);
          const out = typeof flags["out"] === "string" ? flags["out"] : undefined;
          if (!out) throw new PlatformError("VALIDATION_FAILED", "--out <file> is required for download", "Provide --out to write the artifact.", 400);
          writeFileSync(out, bytes);
          print({ material_id: id, kind, bytes: bytes.length, path: out });
          return;
        }
        print(await api.listMaterials());
        return;
      }
      case "materials-v2": {
        if (sub === "register") {
          print(await api.registerMaterial(readBody(flags) as any));
          return;
        }
        if (sub === "get") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "materials-v2 get requires a material_id", "Usage: acp materials-v2 get <material_id>", 400);
          print(await api.getMaterialV2(id));
          return;
        }
        if (sub === "lineage") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "materials-v2 lineage requires a material_id", "Usage: acp materials-v2 lineage <material_id>", 400);
          print(await api.getLineage(id));
          return;
        }
        if (sub === "copy") { print(await api.copyMaterialToProject(positional[0]!, String(flags["project-id"]))); return; }
        if (sub === "timeline-preview") { print(await api.getTimelineMediaPreview(positional[0]!)); return; }
        if (sub === "media-info") {
          if (!positional.length) throw new PlatformError("VALIDATION_FAILED", "materials-v2 media-info requires at least one material_id", "Usage: acp materials-v2 media-info <material_id...>", 400);
          const batch = await api.getMaterialMediaInfo(positional);
          print({ items: batch.items.map(item => ({ ...item, summary: formatMediaInfoLine(item, { withSite: true }) })) });
          return;
        }
        if (sub === "refine-options") {
          if (!positional[0]) throw new PlatformError("VALIDATION_FAILED", "materials-v2 refine-options requires a material_id", "Usage: acp materials-v2 refine-options <material_id>", 400);
          print(await api.getImageRefine(positional[0]));
          return;
        }
        if (sub === "refine") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "materials-v2 refine requires a material_id", "Usage: acp materials-v2 refine <material_id> --action upscale|regenerate-2k", 400);
          const { flag, action } = refineActionOf(flags.action);
          // The default key follows the image and the action, so running the same command again returns the same refinement instead of paying twice.
          const key = typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"] : `refine:${action}:${id}`;
          const confirm = typeof flags.confirm === "string" ? flags.confirm : undefined;
          const rerun = `acp materials-v2 refine ${JSON.stringify(id)} --action ${flag} --idempotency-key ${JSON.stringify(key)} --base-url ${JSON.stringify(baseUrl)}`;
          print(await startImageRefine(api, id, { action, idempotency_key: key }, { confirm, rerun }));
          return;
        }
        const projectId = typeof flags["project-id"] === "string" ? flags["project-id"] : undefined;
        const typeId = typeof flags["type-id"] === "string" ? flags["type-id"] : undefined;
        print(await api.listMaterialsV2(projectId, typeId, {
          ...(typeof flags.scope === 'string' ? { scope: flags.scope as 'public' } : {}),
          ...(flags.limit !== undefined ? { limit: Number(flags.limit) } : {}),
          ...(typeof flags['before-created-at'] === 'string' ? { before_created_at: flags['before-created-at'] } : {}),
          ...(typeof flags['before-id'] === 'string' ? { before_id: flags['before-id'] } : {}),
        }));
        return;
      }
      case "bindings": {
        const projectId = positional[0];
        if (!projectId) throw new PlatformError("VALIDATION_FAILED", "bindings requires a project_id", "Usage: acp bindings list <project_id> | bindings create <project_id> --material-id id --role r --label l", 400);
        if (sub === "create") {
          const materialId = typeof flags["material-id"] === "string" ? flags["material-id"] : "";
          const role = typeof flags["role"] === "string" ? flags["role"] : "reference_image";
          const label = typeof flags["label"] === "string" ? flags["label"] : role;
          print(await api.bindMaterial(projectId, materialId, role as never, label));
          return;
        }
        print(await api.listBindings(projectId));
        return;
      }
    }
}
