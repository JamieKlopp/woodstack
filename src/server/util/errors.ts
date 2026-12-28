import type { PendingApprovalResponse } from '../../shared/types'

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

export class PendingApprovalError extends HttpError {
  constructor(public proposal: PendingApprovalResponse) {
    super(202, 'pending_approval', proposal.message)
  }
}

export const notFound = (what = 'Item') => new HttpError(404, 'not_found', `${what} not found`)
export const forbidden = (message = 'You do not have permission to do that') =>
  new HttpError(403, 'forbidden', message)
export const badRequest = (message: string) => new HttpError(400, 'bad_request', message)
export const conflict = (message: string) => new HttpError(409, 'conflict', message)
