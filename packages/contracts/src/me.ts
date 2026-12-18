import { z } from 'zod';

/** Response of `GET /v1/me`: the authenticated user, and nothing else. */
export const meResponseSchema = z
  .object({
    userId: z.string().min(1),
  })
  .meta({
    id: 'MeResponse',
    description: 'The authenticated user. `userId` is the opaque user id of the session.',
    example: { userId: 'Yk3vQ8XyJ0aD2bR7cL5mN9pW' },
  });

export type MeResponse = z.infer<typeof meResponseSchema>;
