import { PromptReverseCatalog, ReversePromptInput, ReversedPrompt } from '@acp/contract/system/prompt-reverse';
import { PromptGeneratorCatalog, GeneratePromptsInput, GeneratedPrompts } from '@acp/contract/system/prompt-generator';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createPromptsApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema']) {
  return {
    getPromptReverseCatalog(): Promise<PromptReverseCatalog> {
      return requestSchema(PromptReverseCatalog, 'GET', '/prompt-reverse/catalog');
    },
    reversePrompt(input: ReversePromptInput): Promise<ReversedPrompt> {
      return requestSchema(ReversedPrompt, 'POST', '/prompt-reverse/generate', ReversePromptInput.parse(input));
    },
    getPromptGeneratorCatalog(): Promise<PromptGeneratorCatalog> {
      return requestSchema(PromptGeneratorCatalog, 'GET', '/prompt-generator/catalog');
    },
    generatePrompts(input: GeneratePromptsInput): Promise<GeneratedPrompts> {
      return requestSchema(GeneratedPrompts, 'POST', '/prompt-generator/generate', GeneratePromptsInput.parse(input));
    },
  };
}
