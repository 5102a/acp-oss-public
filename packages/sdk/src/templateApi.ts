import {
  TemplateSchema,
  WorkflowDocSchema,
  type MaterialThumbSourceSchema,
} from "@acp/contract";

export interface TemplateFilter {
  category?: string;
  badge?: string;
  search?: string;
}

/**
 * SDK template client for managing/retrieving templates and case images.
 */
export class TemplateApiClient {
  constructor(private readonly baseUrl: string = "") {}

  /**
   * Parse template input/output safely with TemplateSchema
   */
  parseTemplate(data: unknown): TemplateSchema {
    return TemplateSchema.parse(data);
  }

  /**
   * Parse workflow document metadata safely with WorkflowDocSchema
   */
  parseWorkflowDoc(data: unknown): WorkflowDocSchema {
    return WorkflowDocSchema.parse(data);
  }
}

export function extendWithCaseImages<T extends { case_images?: unknown[] }>(
  target: T,
  caseImages: MaterialThumbSourceSchema[]
): T {
  return {
    ...target,
    case_images: caseImages,
  };
}
