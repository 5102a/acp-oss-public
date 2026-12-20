import { PlatformError, SaveLlmSettings } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export async function runSystemCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string,string|boolean>, baseUrl: string,
  readBody: (flags: Record<string,string|boolean>) => Record<string,unknown>, print: (value: unknown) => void, env?: NodeJS.ProcessEnv) {
    if(command==='service'&&sub==='prompt-reverse-models'){print(await api.system.getPromptReverseCatalog());return;}
    if(command==='service'&&sub==='reverse-prompt'){print(await api.system.reversePrompt(readBody(flags) as never));return;}
    if(command==='service'&&sub==='prompt-library'){print(await api.system.getPromptGeneratorCatalog());return;}
    if(command==='service'&&sub==='generate-prompts'){
      const result = await api.system.generatePrompts(readBody(flags) as never), failure = result.results.find(item => item.error)?.error;
      print({ ...result, exit_code: failure ? 2 : 0, ...(failure ? { error: failure } : {}) }); return;
    }
    if(command==='service'&&sub==='build-info'){print(await api.system.getBuildInfo());return;}
    if(command==='service'&&sub==='operations'){print(await api.system.getOperationCatalog());return;}
    if(command==='service'&&sub==='enhance-prompt'){print(await api.system.enhancePrompt(positional[0]!,readBody(flags) as never));return;}
    if(command==='service'&&sub==='save-prompt-asset'){print(await api.system.savePromptAsset(positional[0]!,positional[1]!,readBody(flags) as never));return;}
    if(command==='service'&&sub==='prompt-enhancement'){print(await api.system.getPromptEnhancement(positional[0]!,positional[1]!));return;}
    // llm-settings only reads (the contract carries has_api_key, never the key); llm-save and llm-test are human_only and refused by index.ts before this runs.
    if(command==='service'&&sub==='llm-settings'){print(await api.system.getLlmSettings());return;}
    if(command==='service'&&sub==='llm-save'){print(await api.system.saveLlmSettings(SaveLlmSettings.parse(readBody(flags))));return;}
    if(command==='service'&&sub==='llm-test'){print(await api.system.testLlm());return;}
    if(command==='service'&&sub==='configure-syncnet'){print(await api.configureSyncNet(readBody(flags) as never));return;}
    switch(command) {
      case "service": {
        const { runServiceCLI } = await import("../service-command.ts");
        // env is the environment of this call: the MCP surface marker in it makes runServiceCLI apply the MCP rules of the service group.
        const result = await runServiceCLI(sub, positional, flags, readBody(flags), env);
        // service restart carries its own exit_code: 0 restarted / dry_run, 2 drain_timeout or refused, 25 failed after the stop (outcome unknown).
        print(result);
        return;
      }
      case "profiles": {
        if (sub === "get") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "profiles get requires a profile_id", "Usage: acp profiles get <profile_id>", 400);
          print(await api.getProfile(id));
          return;
        }
        print(await api.listProfiles());
        return;
      }
      case "scheduler": {
        print(await api.getSchedulerState());
        return;
      }
    }
}
