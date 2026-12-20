/** Explanations are data only. Examples are displayed and validated offline,
 * never dispatched by help. Named and derived Zod schemas describe real shapes. */
export interface GeneralHelpNote {
  request_kind?: 'none' | 'json';
  request_description?: string;
  response_description?: string;
  request_required?: boolean;
  examples?: Array<{ description: string; args: string[]; input?: unknown }>;
  recovery?: string[];
}
