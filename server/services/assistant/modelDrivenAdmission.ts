import { isApprovedDevQaOrigin } from "../../lib/devQaProvisioningGuard";

// Only deployment configuration is evidence of DEV, never a request header.
export function isModelDrivenOperatorDevEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const dev = (value?: string) => /^(dev|development)$/i.test(value ?? "");
  return dev(env.APP_ENV) && dev(env.RAILWAY_ENVIRONMENT_NAME)
    && [env.RAILWAY_ENVIRONMENT, env.VERCEL_ENV, env.DATABASE_ENV, env.DB_ENV].every(value => value === undefined || dev(value))
    && isApprovedDevQaOrigin(env.APP_PUBLIC_WEB_ORIGIN);
}

export function canCreateModelDrivenConversation(permissions?: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AI_MODEL_DRIVEN_OPERATOR_ENABLED === "true" && isModelDrivenOperatorDevEnabled(env)
    && permissions?.includes("assistant.internal_staff") === true;
}
