export interface ResponsesStub {
  url: string
  requests: () => number
  stop: () => void
}

export function startResponsesStub(): ResponsesStub {
  let requests = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      requests += 1
      await request.text()
      return new Response(finalAnswer(), { headers: { 'content-type': 'text/event-stream' } })
    },
  })

  return { url: `http://127.0.0.1:${server.port}/v1`, requests: () => requests, stop: () => server.stop(true) }
}

function finalAnswer(): string {
  const usage = { input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0 }
  const events = [
    { type: 'response.created', response: { id: 'resp-1' } },
    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg-1', content: [{ type: 'output_text', text: 'done' }] } },
    { type: 'response.completed', response: { id: 'resp-1', usage } },
  ]

  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}
