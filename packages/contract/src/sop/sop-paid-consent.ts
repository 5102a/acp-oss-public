import {z} from 'zod';
export const SopPaidConsent=z.object({schema:z.literal('acp-sop-paid-consent-v1'),projects:z.array(z.object({
 project_id:z.string().min(1),status:z.enum(['pending','authorized']),quote_sha256:z.string().regex(/^[a-f0-9]{64}$/),
 allowed_categories:z.array(z.enum(['model','execution'])),authorization_id:z.string().min(1).nullable(),expires_at:z.string().datetime().nullable().optional(),
 provider_rate_verified:z.boolean(),rh_coin_ceiling:z.number().positive().nullable(),model_usd_ceiling:z.number().positive().nullable(),
}).strict())}).strict().superRefine((v,c)=>{if(new Set(v.projects.map(p=>p.project_id)).size!==v.projects.length)c.addIssue({code:'custom',message:'duplicate project'});});
export type SopPaidConsent=z.infer<typeof SopPaidConsent>;
