import type { FastifyReply } from 'fastify';

const titles = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Content Too Large',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
} as const;

export type ProblemStatus = keyof typeof titles;

/**
 * RFC 9457 problem+json reply. Never include internal error details. `type` distinguishes a
 * problem the client must act on (e.g. the privacy notice gate); the default is about:blank.
 */
export function sendProblem(
  reply: FastifyReply,
  status: ProblemStatus,
  type = 'about:blank',
): FastifyReply {
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type, title: titles[status], status });
}
