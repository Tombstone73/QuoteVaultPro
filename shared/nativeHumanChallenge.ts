import { z } from 'zod';

// A public retyping instruction, never a password or the submitted human response.
export const nativeHumanChallengeSchema = z.object({kind:z.literal('type_phrase'), phrase:z.string().min(1).max(80)}).strict();
export type NativeHumanChallenge = z.infer<typeof nativeHumanChallengeSchema>;
