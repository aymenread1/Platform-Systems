import type { FastifyReply } from 'fastify';

const titles = {
  404: 'Not Found',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
} as const;

/** RFC 9457 problem+json reply. Never include internal error details. */
export function sendProblem(reply: FastifyReply, status: keyof typeof titles): FastifyReply {
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: 'about:blank', title: titles[status], status });
}
