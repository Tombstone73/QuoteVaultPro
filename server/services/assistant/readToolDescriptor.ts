import { z, type ZodTypeAny } from "zod";
import type { AssistantToolAdapter, AssistantToolDefinition } from "./toolRegistry";
import type { AssistantToolName } from "@shared/assistantContracts";

export interface AssistantReadSemantics {
  classification: "read";
  /** The business handler does not mutate records; orchestration still audits. */
  sideEffects: readonly ["execution_audit"];
  coverage: "native_filtered_page" | "single_resource_snapshot" | "bounded_identity_candidates";
  pagination: "page" | "none";
  completeness: string;
}

/** Deliberately small Zod v3 projection for read-tool INPUT contracts. Unknown
 * constructs fail registration rather than silently publishing `{}`. Runtime
 * refinements and normalization remain authoritative and are explicitly marked;
 * JSON Schema cannot encode arbitrary JavaScript predicates or trimming. */
export function readInputJsonSchema(schema: ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodUnknown) return {};
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) return { anyOf: schema.options.map(readInputJsonSchema) };
  if (schema instanceof z.ZodLiteral) return { const: schema.value };
  if (schema instanceof z.ZodNull) return { type: "null" };
  if (schema instanceof z.ZodNullable) return { anyOf: [readInputJsonSchema(schema.unwrap()), { type: 'null' }] };
  if (schema instanceof z.ZodOptional) return readInputJsonSchema(schema.unwrap());
  if (schema instanceof z.ZodDefault) return { ...readInputJsonSchema(schema.removeDefault()), default: schema._def.defaultValue() };
  if (schema instanceof z.ZodEffects) {
    if (schema._def.effect.type !== "refinement") throw new Error("Read input schema transforms/preprocessors require an explicit projection.");
    return { ...readInputJsonSchema(schema.innerType()), "x-runtime-refinement": true };
  }
  if (schema instanceof z.ZodObject) {
    if (schema._def.unknownKeys !== "strict" || !(schema._def.catchall instanceof z.ZodNever)) {
      throw new Error("Read input objects must be strict.");
    }
    const shape = schema.shape as Record<string, ZodTypeAny>;
    const required = Object.entries(shape).filter(([, field]) => !field.isOptional()).map(([key]) => key);
    return { type: "object", additionalProperties: false, properties: Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, readInputJsonSchema(field)])), ...(required.length ? { required } : {}) };
  }
  if (schema instanceof z.ZodString) {
    if (schema._def.coerce) throw new Error("Coerced read input strings require an explicit projection.");
    const result: Record<string, unknown> = { type: "string" };
    const patterns: string[] = [];
    for (const check of schema._def.checks) {
      switch (check.kind) {
        case "min": result.minLength = Math.max(Number(result.minLength ?? 0), check.value); break;
        case "max": result.maxLength = Math.min(Number(result.maxLength ?? Infinity), check.value); break;
        case "regex":
          if (check.regex.flags) result["x-runtime-refinement"] = true;
          else patterns.push(check.regex.source);
          break;
        case "datetime": result.format = "date-time"; result["x-runtime-datetime"] = { offset: check.offset, local: check.local, precision: check.precision }; break;
        case "trim": result["x-runtime-normalization"] = "trim"; break;
        case "uuid": result.format = "uuid"; break;
        default: throw new Error(`Unsupported read input string check: ${check.kind}`);
      }
    }
    if (patterns.length === 1) result.pattern = patterns[0];
    if (patterns.length > 1) result.allOf = patterns.map((pattern) => ({ pattern }));
    return result;
  }
  if (schema instanceof z.ZodNumber) {
    if (schema._def.coerce) throw new Error("Coerced read input numbers require an explicit projection.");
    const result: Record<string, unknown> = { type: schema.isInt ? "integer" : "number" };
    for (const check of schema._def.checks) {
      switch (check.kind) {
        case "int": case "finite": break; // JSON numbers are finite.
        case "min": {
          const key = check.inclusive ? "minimum" : "exclusiveMinimum";
          result[key] = Math.max(Number(result[key] ?? -Infinity), check.value); break;
        }
        case "max": {
          const key = check.inclusive ? "maximum" : "exclusiveMaximum";
          result[key] = Math.min(Number(result[key] ?? Infinity), check.value); break;
        }
        case "multipleOf": result.multipleOf = check.value; break;
        default: throw new Error("Unsupported read input number check.");
      }
    }
    return result;
  }
  if (schema instanceof z.ZodEnum) return { type: "string", enum: schema.options };
  if (schema instanceof z.ZodRecord) return {
    type: "object", additionalProperties: readInputJsonSchema(schema._def.valueType),
  };
  if (schema instanceof z.ZodBoolean) {
    if (schema._def.coerce) throw new Error("Coerced read input booleans require an explicit projection.");
    return { type: "boolean" };
  }
  if (schema instanceof z.ZodArray) return {
    type: "array", items: readInputJsonSchema(schema.element),
    ...(schema._def.minLength || schema._def.exactLength ? { minItems: Math.max(schema._def.minLength?.value ?? 0, schema._def.exactLength?.value ?? 0) } : {}),
    ...(schema._def.maxLength || schema._def.exactLength ? { maxItems: Math.min(schema._def.maxLength?.value ?? Infinity, schema._def.exactLength?.value ?? Infinity) } : {}),
  };
  throw new Error(`Unsupported read input schema: ${schema._def.typeName}`);
}

type ReadDefinition<TInput extends ZodTypeAny, TResult extends ZodTypeAny> = Omit<AssistantToolDefinition<z.output<TInput>>, "version" | "readOnly" | "providerInputSchema" | "inputSchema" | "resultSchema" | "adapter"> & {
  inputSchema: TInput;
  resultSchema: TResult;
  readSemantics: AssistantReadSemantics;
  /** A real handler factory, not a service-name string or second registry. */
  createHandler: () => Promise<AssistantToolAdapter<z.output<TInput>>>;
};

export function defineAssistantReadTool<const TName extends AssistantToolName, TInput extends ZodTypeAny, TResult extends ZodTypeAny>(definition: ReadDefinition<TInput, TResult> & { name: TName }) {
  const { createHandler, ...metadata } = definition;
  return {
    ...metadata,
    version: "v1" as const,
    readOnly: true as const,
    providerInputSchema: readInputJsonSchema(definition.inputSchema),
    createAdapter(): AssistantToolAdapter<z.output<TInput>> {
      // Only handler construction is cached, never tenant data/results. Lazy
      // imports keep static catalogs independent of database initialization.
      let handler: Promise<AssistantToolAdapter<z.output<TInput>>> | undefined;
      return { async execute(input, context) {
        const parsed = definition.inputSchema.parse(input);
        handler ??= createHandler().catch((error) => { handler = undefined; throw error; });
        return (await handler).execute(parsed, context);
      } };
    },
  };
}
