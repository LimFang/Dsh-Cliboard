import { createStateServer } from './server.mjs'

const { env } = process
const port = Number(env.DSH_RESEARCH_PORT ?? '8098')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DSH_RESEARCH_PORT')

const server = createStateServer({
  database: env.DSH_RESEARCH_DATABASE ?? './research.sqlite',
  operatorToken: env.DSH_RESEARCH_OPERATOR_TOKEN,
  workerTokens: JSON.parse(env.DSH_RESEARCH_WORKER_TOKENS || '{}'),
  artifactStores: JSON.parse(env.DSH_RESEARCH_ARTIFACT_STORES ?? '{}'),
})

server.listen(port, env.DSH_RESEARCH_BIND ?? '127.0.0.1', () => {
  console.log(`Research state API listening on ${JSON.stringify(server.address())}`)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close())
