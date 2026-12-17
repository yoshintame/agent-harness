const REQUEST_FAILED_PREFIX = /^Request failed: /
const REQUEST_DETAILS_SUFFIX = / requestType=\S+ code=\S+$/

export function rpcErrorTextOf(error: Error): string {
  return error.message.replace(REQUEST_FAILED_PREFIX, '').replace(REQUEST_DETAILS_SUFFIX, '')
}
