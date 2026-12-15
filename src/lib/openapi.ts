import { extendZodWithOpenApi, OpenApiGeneratorV3, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

// Adds .openapi() to Zod schemas (names and examples in the spec).
extendZodWithOpenApi(z);

/**
 * Every route registers its request and response schemas here (in its module's schemas.ts / routes.ts).
 * GET /api/v1/openapi.json serves the result; hms-web generates its typed client from it (pnpm api:gen).
 * Paths are relative to the server URL /api/v1, e.g. "/health".
 */
export const registry = new OpenAPIRegistry();

export const ProblemSchema = registry.register(
  'Problem',
  z
    .object({
      type: z.string().openapi({ example: 'urn:hms:problem:validation-failed' }),
      title: z.string().openapi({ example: 'Unprocessable Entity' }),
      status: z.number().int().openapi({ example: 422 }),
      code: z.string().openapi({ example: 'VALIDATION_FAILED', description: 'Stable UPPER_SNAKE code' }),
      detail: z.string(),
      errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
      requestId: z.string().optional(),
      lockedUntil: z
        .string()
        .openapi({ format: 'date-time', description: 'ACCOUNT_LOCKED only: when sign-in is possible again' })
        .optional(),
      candidates: z
        .array(
          z.object({
            patientId: z.string(),
            uhid: z.string(),
            fullName: z.string(),
            score: z.number().int(),
            matched: z.array(z.string()),
          }),
        )
        .openapi({ description: 'DUPLICATE_SUSPECTED only: the strong matches (score 85+)' })
        .optional(),
      survivor: z
        .object({ id: z.string(), uhid: z.string() })
        .openapi({ description: 'PATIENT_MERGED only: the record this one was merged into' })
        .optional(),
      nextFree: z
        .array(z.string())
        .openapi({ description: 'SLOT_TAKEN only: the next free slot times that day ("HH:MM")' })
        .optional(),
      appointmentId: z
        .string()
        .openapi({ description: 'APPOINTMENT_EXISTS only: the booking to check in instead' })
        .optional(),
      suggestions: z
        .array(z.object({ bedId: z.string(), code: z.string() }))
        .openapi({ description: 'BED_NOT_AVAILABLE only: free beds that fit the request (best first)' })
        .optional(),
    })
    .openapi({ description: 'RFC 7807 problem details' }),
);

/** Standard error responses to spread into registerPath({ responses }). */
export const problemResponses = (...statuses: number[]) =>
  Object.fromEntries(
    statuses.map((s) => [
      s,
      { description: 'Error', content: { 'application/problem+json': { schema: ProblemSchema } } },
    ]),
  );

export function buildOpenApiDocument() {
  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: { title: 'HMS API', version: '0.1.0', description: 'Hospital Management Software API' },
    servers: [{ url: '/api/v1' }],
  });
}
