import { z } from 'zod';

// A public retyping instruction, never a password or the submitted human response.
// Organization slugs can be 100 characters and must be retyped in full.
export const nativeHumanChallengeMaxLength = 100;
export const nativeHumanChallengeSchema = z.object({kind:z.literal('type_phrase'), phrase:z.string().min(1).max(nativeHumanChallengeMaxLength)}).strict();
export type NativeHumanChallenge = z.infer<typeof nativeHumanChallengeSchema>;
