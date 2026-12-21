import path from 'node:path'
import { createLocalBookCounselor, LOCAL_BOOKS_LENS } from './counselorBooks.mjs'
import { createPsykChatRuntime } from './runtimeHttp.mjs'

const port = Number(process.env.PORT ?? 8787)
const dbPath = process.env.APP_DB_PATH
  ? path.resolve(process.cwd(), process.env.APP_DB_PATH)
  : path.resolve(process.cwd(), 'data', 'psikchat.sqlite')

// No library is enabled without a trusted bootstrap with approved sources.
const booksRoot = process.env.PSYKCHAT_COUNSELOR_BOOKS_ROOT
const bookCounselor = booksRoot
  ? { consultCounselor: createLocalBookCounselor({ root: booksRoot, indexDirectory: process.env.PSYKCHAT_COUNSELOR_INDEX_DIR }), weeklyCounselorLens: LOCAL_BOOKS_LENS }
  : {}
const { server, runtimeDb } = await createPsykChatRuntime({ dbPath, ...bookCounselor })

server.listen(port, () => {
  console.log(`API pronta em http://localhost:${port}`)
})

function shutdown() {
  server.close(() => {
    runtimeDb.close()
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
